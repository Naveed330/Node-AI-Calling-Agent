require("dotenv").config();

const express = require("express");
const cors = require("cors");
const JsSIP = require("jssip");
const WebSocket = require("ws");
const wrtc = require("wrtc");
const https = require("https");
const crypto = require("crypto");
const GeminiAudio = require("./gemini-audio");
const parseCallOptions = require("./call-options");
// ==========================================
// WEBRTC GLOBAL CONFIGURATION
// ==========================================

Object.assign(globalThis, {
  RTCPeerConnection: wrtc.RTCPeerConnection,
  RTCSessionDescription: wrtc.RTCSessionDescription,
  RTCIceCandidate: wrtc.RTCIceCandidate,
  MediaStream: wrtc.MediaStream,
});

if (!globalThis.window) {
  globalThis.window = globalThis;
}

if (!globalThis.navigator) {
  globalThis.navigator = {};
}

// ==========================================
// ENVIRONMENT
// ==========================================

const PORT = Number(process.env.PORT || 5000);

const SIP_SERVER = process.env.SIP_SERVER;
const SIP_WS_URL = process.env.SIP_WS_URL;
const EXTENSION = process.env.SIP_EXTENSION;
const PASSWORD = process.env.SIP_PASSWORD;

const TEST_NUMBER = process.env.TEST_NUMBER || "0566622218";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.8-live";

const REGISTER_EXPIRES = Number(
  process.env.SIP_REGISTER_EXPIRES || 300
);

const CONNECTION_TIMEOUT = Number(
  process.env.SIP_CONNECTION_TIMEOUT || 15000
);

const REGISTRATION_TIMEOUT = Number(
  process.env.SIP_REGISTRATION_TIMEOUT || 45000
);

const TLS_REJECT_UNAUTHORIZED =
  process.env.SIP_TLS_REJECT_UNAUTHORIZED !== "false";
const TLS_ALLOW_LEGACY_DH =
  process.env.SIP_TLS_ALLOW_LEGACY_DH !== "false";

for (const [key, value] of Object.entries({
  SIP_SERVER,
  SIP_WS_URL,
  SIP_EXTENSION: EXTENSION,
  SIP_PASSWORD: PASSWORD,
})) {
  if (!value) {
    throw new Error(`Missing environment variable: ${key}`);
  }
}

if (!["ws:", "wss:"].includes(new URL(SIP_WS_URL).protocol)) {
  throw new Error("SIP_WS_URL must start with ws:// or wss://");
}

// ==========================================
// EXPRESS
// ==========================================

const app = express();

app.use(cors());
app.use(express.json());

// ==========================================
// APPLICATION STATE
// ==========================================

let ua = null;
let activeCall = null;

let websocketConnected = false;
let sipRegistered = false;

let callStatus = "Disconnected";

let registrationError = null;
let registrationResponseCode = null;

let lastDisconnect = null;
let startedAt = null;

let connectPromise = null;

let activeAudio = null;
let callPending = false;
let aiStatus = "Idle";
let aiError = null;

let isShuttingDown = false;

// ==========================================
// CUSTOM JSSIP NODE WEBSOCKET ADAPTER
// ==========================================

class CustomSIPSocket {
  constructor(url) {
    this.url = url;
    const parsedUrl = new URL(url);
    this.via_transport =
      parsedUrl.protocol === "wss:" ? "WSS" : "WS";
    this.sip_uri =
      `sip:${parsedUrl.hostname}` +
      (parsedUrl.port ? `:${parsedUrl.port}` : "") +
      ";transport=ws";

    this.ws = null;

    this.onconnect = null;
    this.ondisconnect = null;
    this.ondata = null;

    this.connecting = false;
    this.intentionalClose = false;
    this.connected = false;
    this.allowLegacyDh = TLS_ALLOW_LEGACY_DH;
    this.rejectUnauthorized = TLS_REJECT_UNAUTHORIZED;

    this.lastError = null;
  }

  connect() {
    if (this.connecting || this.connected) {
      return;
    }

    this.intentionalClose = false;
    this.connecting = true;
    this.lastError = null;

    console.log("\n==================================");
    console.log("OPENING UCM WEBSOCKET");
    console.log("==================================");

    console.log("URL:", this.url);

    try {
      const socketOptions = {
        handshakeTimeout: CONNECTION_TIMEOUT,
        rejectUnauthorized: this.rejectUnauthorized,
        perMessageDeflate: false,
        followRedirects: false,
        maxPayload: 2 * 1024 * 1024,
      };

      if (new URL(this.url).protocol === "wss:") {
        socketOptions.agent = new https.Agent({
          rejectUnauthorized: this.rejectUnauthorized,
          keepAlive: true,
          ...(this.allowLegacyDh
            ? {
              ciphers: "DEFAULT@SECLEVEL=0",
              secureOptions:
                crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT,
            }
            : {}),
        });
      }

      this.ws = new WebSocket(
        this.url,
        "sip",
        socketOptions
      );

      this.ws.on("open", () => {
        this.connecting = false;
        this.connected = true;

        console.log("UCM WebSocket OPEN.");
        console.log("Protocol:", this.ws.protocol);

        if (this.ws.protocol !== "sip") {
          console.warn(
            "Warning: Server did not negotiate SIP subprotocol."
          );
        }

        if (typeof this.onconnect === "function") {
          this.onconnect();
        }
      });

      this.ws.on("message", (data, isBinary) => {
        if (!this.connected) return;

        try {
          const message = isBinary
            ? data
            : data.toString("utf8");

          if (typeof this.ondata === "function") {
            this.ondata(message);
          }
        } catch (error) {
          console.error(
            "SIP message processing error:",
            error.message
          );
        }
      });

      this.ws.on("unexpected-response", (request, response) => {
        const error = new Error(
          `WebSocket handshake rejected: HTTP ${response.statusCode} ${response.statusMessage}`
        );

        this.lastError = error.message;

        console.error(error.message);
      });

      this.ws.on("error", (error) => {
        this.lastError = error.message;

        console.error("WebSocket error:", error.message);

        if (
          error.message &&
          error.message.includes("dh key too small") &&
          !this.allowLegacyDh
        ) {
          this.allowLegacyDh = true;
          console.warn(
            "Legacy DH fallback enabled for next reconnect attempt."
          );
        }

        if (
          error.message &&
          (error.message.includes(
            "unable to verify the first certificate"
          ) ||
            error.message.includes("self-signed certificate")) &&
          this.rejectUnauthorized
        ) {
          this.rejectUnauthorized = false;
          console.warn(
            "TLS certificate verification disabled for next reconnect attempt."
          );
        }
      });

      this.ws.on("close", (code, reason) => {
        const wasConnected = this.connected;

        this.connected = false;
        this.connecting = false;

        const reasonText = reason
          ? reason.toString()
          : "No close reason";

        console.error("\n==================================");
        console.error("UCM WEBSOCKET CLOSED");
        console.error("==================================");

        console.error("Code:", code);
        console.error("Reason:", reasonText);
        console.error("Error:", this.lastError || false);

        if (!this.intentionalClose) {
          lastDisconnect = {
            code,
            reason: reasonText,
            error: this.lastError,
            time: new Date().toISOString(),
          };

          if (typeof this.ondisconnect === "function") {
            this.ondisconnect(
              Boolean(this.lastError) || code === 1006,
              code,
              this.lastError || reasonText
            );
          }
        }

        if (wasConnected || !this.intentionalClose) {
          console.log(
            "JsSIP will manage transport recovery."
          );
        }
      });

    } catch (error) {
      this.connecting = false;
      this.connected = false;

      this.lastError = error.message;

      console.error(
        "WebSocket initialization failed:",
        error.message
      );

      if (typeof this.ondisconnect === "function") {
        this.ondisconnect(true, 0, error.message);
      }
    }
  }

  disconnect() {
    this.intentionalClose = true;

    if (!this.ws) {
      this.connected = false;
      this.connecting = false;
      return;
    }

    try {
      if (
        this.ws.readyState === WebSocket.OPEN ||
        this.ws.readyState === WebSocket.CONNECTING
      ) {
        this.ws.close(1000, "JsSIP disconnect");
      }
    } catch (error) {
      console.error(
        "WebSocket disconnect error:",
        error.message
      );
    }

    this.connected = false;
    this.connecting = false;
  }

  send(data) {
    if (
      !this.ws ||
      this.ws.readyState !== WebSocket.OPEN ||
      !this.connected
    ) {
      console.error("Cannot send SIP data: WebSocket not open.");
      return false;
    }

    try {
      this.ws.send(data);
      return true;
    } catch (error) {
      this.lastError = error.message;

      console.error("SIP send error:", error.message);

      return false;
    }
  }
}

// ==========================================
// CALL AUDIO
// ==========================================

function stopCallAudio(audio = activeAudio) {
  if (!audio) return;
  audio.close();
  if (activeAudio === audio) {
    activeAudio = null;
    if (aiStatus !== "Failed") aiStatus = "Idle";
  }
}

// ==========================================
// ERROR FORMATTER
// ==========================================

function getSipError(event) {
  const response = event?.response;

  return {
    cause: event?.cause || "Unknown SIP error",
    statusCode: response?.status_code || null,
    reasonPhrase: response?.reason_phrase || null,
  };
}

// ==========================================
// REGISTRATION WAIT
// ==========================================

function waitForRegistration(timeout = REGISTRATION_TIMEOUT) {
  if (sipRegistered && ua?.isRegistered()) {
    return Promise.resolve(true);
  }

  if (!ua) {
    return Promise.reject(
      new Error("SIP User Agent has not been initialized.")
    );
  }

  return new Promise((resolve, reject) => {
    let completed = false;

    const cleanup = () => {
      clearTimeout(timer);

      ua.removeListener("registered", onRegistered);
      ua.removeListener("registrationFailed", onFailed);
    };

    const finish = (error) => {
      if (completed) return;

      completed = true;
      cleanup();

      if (error) {
        reject(error);
      } else {
        resolve(true);
      }
    };

    const onRegistered = () => {
      finish();
    };

    const onFailed = (event) => {
      const error = getSipError(event);

      finish(
        new Error(
          `SIP registration failed: ${error.cause}` +
          (error.statusCode ? ` (SIP ${error.statusCode})` : "")
        )
      );
    };

    const timer = setTimeout(() => {
      finish(
        new Error(
          `SIP registration timeout after ${timeout / 1000} seconds. ` +
          `WebSocket connected: ${websocketConnected}`
        )
      );
    }, timeout);

    ua.on("registered", onRegistered);
    ua.on("registrationFailed", onFailed);

    // Avoid missing registration between initial check
    // and event listener installation.
    if (sipRegistered && ua?.isRegistered()) {
      finish();
    }
  });
}

// ==========================================
// INITIALIZE SIP USER AGENT
// ==========================================



function initializeSIP() {
  if (ua) return ua;

  console.log("\n==================================");
  console.log("INITIALIZING JSSIP NODE CLIENT");
  console.log("==================================");

  console.log("SIP Server:", SIP_SERVER);
  console.log("WebSocket URL:", SIP_WS_URL);
  console.log("Extension:", EXTENSION);
  console.log("TLS verification:", TLS_REJECT_UNAUTHORIZED);

  const socket = new CustomSIPSocket(SIP_WS_URL);

  if (!socket) {
    throw new Error("Failed to create WebSocket adapter.");
  }

  console.log("Custom WebSocket adapter created.");

  const configuration = {
    sockets: [socket],

    uri: `sip:${EXTENSION}@${SIP_SERVER}`,

    authorization_user: EXTENSION,

    password: PASSWORD,

    display_name: "Jovera AI Agent",

    register: true,

    register_expires: REGISTER_EXPIRES,

    session_timers: true,

    use_preloaded_route: false,

    connection_recovery_min_interval: 2,

    connection_recovery_max_interval: 30,

    user_agent: "Jovera-AI-Agent",
  };

  ua = new JsSIP.UA(configuration);

  ua.on("newRTCSession", (event) => {
    if (event.originator === "remote") {
      handleIncomingCall(event.session);
    }
  });

  // ----------------------------------
  // CONNECTION EVENTS
  // ----------------------------------

  ua.on("connecting", (event) => {
    console.log(
      "Connecting to UCM. Attempt:",
      event.attempts
    );

    callStatus = "Connecting";
  });

  ua.on("connected", () => {
    console.log("\nUCM WEBSOCKET CONNECTED");

    websocketConnected = true;
    lastDisconnect = null;

    callStatus = "WebSocket Connected";
  });

  ua.on("disconnected", (event) => {
    console.error("\n==================================");
    console.error("UCM WEBSOCKET DISCONNECTED");
    console.error("==================================");

    console.error("Error:", event.error);
    console.error("Code:", event.code);
    console.error("Reason:", event.reason);

    websocketConnected = false;
    sipRegistered = false;

    registrationError =
      event.reason || "WebSocket connection lost";

    lastDisconnect = {
      code: event.code || null,
      reason: event.reason || "",
      error: event.error || false,
      time: new Date().toISOString(),
    };

    callStatus = "Disconnected";
  });

  // ----------------------------------
  // REGISTRATION EVENTS
  // ----------------------------------

  ua.on("registered", (event) => {
    console.log("\n==================================");
    console.log("SIP REGISTRATION SUCCESSFUL");
    console.log("==================================");

    websocketConnected = true;
    sipRegistered = true;

    registrationError = null;
    registrationResponseCode = null;

    callStatus = "Registered";
  });

  ua.on("registrationFailed", (event) => {
    const error = getSipError(event);

    console.error("\n==================================");
    console.error("SIP REGISTRATION FAILED");
    console.error("==================================");

    console.error(error);

    sipRegistered = false;

    registrationError = error.cause;
    registrationResponseCode = error.statusCode;

    callStatus = "Registration Failed";
  });

  ua.on("unregistered", (event) => {
    console.log(
      "SIP unregistered:",
      event.cause || "Unknown reason"
    );

    sipRegistered = false;

    callStatus = websocketConnected
      ? "WebSocket Connected"
      : "Disconnected";
  });

  // ----------------------------------
  // START USER AGENT
  // ----------------------------------

  console.log("Starting JsSIP User Agent...");

  ua.start();

  startedAt = new Date().toISOString();

  return ua;
}




// ==========================================
// CONNECT / REGISTER SIP
// ==========================================

function connectSIP() {
  if (isShuttingDown) {
    return Promise.reject(
      new Error("Server is shutting down.")
    );
  }

  if (sipRegistered && ua?.isRegistered()) {
    return Promise.resolve(true);
  }

  if (connectPromise) {
    return connectPromise;
  }

  if (!ua) {
    initializeSIP();
  }

  connectPromise = waitForRegistration()
    .then(() => {
      console.log("SIP is ready for outgoing calls.");
      return true;
    })
    .finally(() => {
      connectPromise = null;
    });

  return connectPromise;
}

// ==========================================
// MAKE OUTGOING CALL
// ==========================================

function createCallAudio(options = {}) {
  let audio;
  audio = new GeminiAudio({
    apiKey: process.env.GEMINI_API_KEY,
    model: GEMINI_MODEL,
    prompt: options.prompt,
    greeting: options.greeting,
    onError: (error) => {
      if (activeAudio !== audio) return;
      aiStatus = "Failed";
      aiError = error.message;
      console.error("Gemini audio error:", error.message);
      if (activeCall && !activeCall.isEnded()) {
        try {
          activeCall.terminate();
        } catch (terminationError) {
          console.error("Call termination error:", terminationError.message);
        }
      }
      stopCallAudio(audio);
    },
  });
  return audio;
}

function registerCallEvents(session, audio) {
  session.on("progress", (event) => {
    if (activeCall !== session) return;
    callStatus = "Ringing";
    console.log("Call ringing:", event.originator);
  });

  session.on("accepted", () => {
    if (activeCall !== session) return;
    console.log("Call accepted.");
    callStatus = "Accepted";
  });

  session.on("confirmed", () => {
    if (activeCall !== session) return;
    callStatus = "Answered";
    console.log("Call answered.");
    try {
      audio.start();
      if (!audio.closed) aiStatus = "Active";
    } catch (error) {
      audio.fail(error.message);
    }
  });

  const finishCall = (status, event) => {
    if (activeCall !== session) return;
    console.log(`${status}:`, event.cause);
    callStatus = status;
    stopCallAudio(audio);
    activeCall = null;
  };
  session.on("ended", (event) => finishCall("Call Ended", event));
  session.on("failed", (event) => finishCall("Call Failed", event));
}

async function handleIncomingCall(session) {
  if (isShuttingDown || activeCall || callPending) {
    try {
      session.terminate({ status_code: isShuttingDown ? 480 : 486 });
    } catch (error) {
      console.error("Incoming call rejection error:", error.message);
    }
    return;
  }

  activeCall = session;
  callStatus = "Incoming";
  aiStatus = "Connecting";
  aiError = null;
  let audio;

  try {
    audio = createCallAudio();
    activeAudio = audio;
    registerCallEvents(session, audio);
    await audio.connect();
    if (activeCall !== session || session.isEnded() || isShuttingDown || audio.closed) {
      stopCallAudio(audio);
      return;
    }

    aiStatus = "Ready";
    session.on("peerconnection", ({ peerconnection }) => audio.attach(peerconnection));
    session.answer({
      mediaStream: audio.stream,
      mediaConstraints: { audio: true, video: false },
      pcConfig: {
        iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
        rtcpMuxPolicy: "require",
      },
      rtcOfferConstraints: { offerToReceiveAudio: true, offerToReceiveVideo: false },
    });
  } catch (error) {
    if (activeCall !== session || session.isEnded()) {
      if (audio) stopCallAudio(audio);
      return;
    }
    aiStatus = "Failed";
    aiError = error.message;
    callStatus = "Call Failed";
    console.error("Incoming call error:", error.message);
    try {
      session.terminate({ status_code: 503 });
    } catch (terminationError) {
      console.error("Incoming call termination error:", terminationError.message);
    }
    if (audio) stopCallAudio(audio);
    if (activeCall === session) activeCall = null;
  }
}

function makeTestCall(phoneInput, audio) {
  if (!ua || !ua.isConnected()) {
    throw new Error(
      "UCM WebSocket is disconnected. Connect SIP first."
    );
  }

  if (!sipRegistered || !ua.isRegistered()) {
    throw new Error(
      registrationError ||
      "SIP extension is not registered."
    );
  }

  if (activeCall) {
    throw new Error("Another call is already active.");
  }

  const phone = String(phoneInput || "").trim();

  if (!phone) {
    throw new Error("Invalid destination number.");
  }

  const target = `sip:${phone}@${SIP_SERVER}`;

  console.log("\n==================================");
  console.log("STARTING OUTGOING CALL");
  console.log("==================================");

  console.log("Destination:", target);

  callStatus = "Calling";

  try {
    const session = ua.call(target, {
      mediaStream: audio.stream,

      eventHandlers: {
        peerconnection: ({ peerconnection }) => audio.attach(peerconnection),
      },

      mediaConstraints: {
        audio: true,
        video: false,
      },

      pcConfig: {
        iceServers: [
          {
            urls: "stun:stun.l.google.com:19302",
          },
        ],
        rtcpMuxPolicy: "require",
      },

      rtcOfferConstraints: {
        offerToReceiveAudio: true,
        offerToReceiveVideo: false,
      },

      sessionTimers: true,
    });

    activeCall = session;

    registerCallEvents(session, audio);

    return session;

  } catch (error) {
    stopCallAudio(audio);

    activeCall = null;

    callStatus = "Call Failed";

    throw error;
  }
}

// ==========================================
// HEALTH API
// ==========================================

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Jovera AI Calling Server Running",
    websocketConnected,
    registered: sipRegistered,
    status: callStatus,
  });
});

// ==========================================
// SIP STATUS API
// ==========================================

app.get("/api/sip/status", (req, res) => {
  res.json({
    success: true,

    server: SIP_SERVER,

    websocket: {
      url: SIP_WS_URL,
      connected: websocketConnected,
    },

    extension: EXTENSION,

    registered: sipRegistered,

    uaConnected: ua ? ua.isConnected() : false,

    uaRegistered: ua ? ua.isRegistered() : false,

    callStatus,

    registrationError,

    registrationResponseCode,

    lastDisconnect,

    startedAt,

    activeCall: Boolean(activeCall),
    aiStatus,
    aiError,
  });
});

// ==========================================
// MANUAL SIP CONNECT API
// ==========================================

app.post("/api/sip/connect", async (req, res) => {
  try {
    await connectSIP();

    return res.json({
      success: true,
      message: "SIP extension registered successfully.",
      websocketConnected,
      registered: sipRegistered,
      status: callStatus,
    });

  } catch (error) {
    console.error("SIP connection API error:", error.message);

    return res.status(503).json({
      success: false,
      message: error.message,
      websocketConnected,
      registered: sipRegistered,
      status: callStatus,
      registrationError,
      registrationResponseCode,
      lastDisconnect,
    });
  }
});

// ==========================================
// TEST CALL API
// ==========================================

app.post("/api/sip/test-call", async (req, res) => {
  const requestedPhone =
    req.body?.phone || req.body?.number || TEST_NUMBER;

  if (callPending || activeCall) {
    return res.status(409).json({
      success: false,
      message: "Another call is already active or being prepared.",
    });
  }
  let callOptions;
  try {
    callOptions = parseCallOptions(req.body);
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: error.message,
    });
  }
  callPending = true;
  let audio;
  try {
    if (!String(requestedPhone || "").trim()) {
      throw new Error("Invalid destination number.");
    }
    if (!process.env.GEMINI_API_KEY) {
      throw new Error("Missing environment variable: GEMINI_API_KEY");
    }
    // Ensure registration before making a call.
    if (!sipRegistered) {
      await connectSIP();
    }

    if (isShuttingDown) throw new Error("Server is shutting down.");
    aiStatus = "Connecting";
    aiError = null;
    audio = createCallAudio(callOptions);
    activeAudio = audio;
    await audio.connect();
    if (isShuttingDown || audio.closed) {
      throw new Error(aiError || "Gemini Live is unavailable.");
    }
    aiStatus = "Ready";
    const session = makeTestCall(requestedPhone, audio);

    return res.status(202).json({
      success: true,
      message: "Test call initiated successfully.",
      phone: requestedPhone,
      callId: session.id,
      status: callStatus,
    });

  } catch (error) {
    console.error("Test call API error:", error.message);
    if (audio || !process.env.GEMINI_API_KEY) {
      aiStatus = "Failed";
      aiError = error.message;
    }
    stopCallAudio(audio);

    return res.status(503).json({
      success: false,
      message: error.message,
      phone: requestedPhone,
      registered: sipRegistered,
      websocketConnected,
      status: callStatus,
      registrationError,
      aiStatus,
      aiError,
    });
  } finally {
    callPending = false;
  }
});

// ==========================================
// HANGUP API
// ==========================================

app.post("/api/sip/hangup", (req, res) => {
  if (!activeCall) {
    return res.status(400).json({
      success: false,
      message: "No active call.",
    });
  }

  try {
    activeCall.terminate();

    stopCallAudio();

    return res.json({
      success: true,
      message: "Call termination requested.",
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

// ==========================================
// SERVER START
// ==========================================

let server;

// ==========================================
// GRACEFUL SHUTDOWN
// ==========================================

function shutdown() {
  if (isShuttingDown) return;

  isShuttingDown = true;

  console.log("\nShutting down Jovera SIP server...");

  stopCallAudio();

  if (activeCall) {
    try {
      activeCall.terminate();
    } catch (error) {
      console.error("Call termination:", error.message);
    }

    activeCall = null;
  }

  if (ua) {
    try {
      ua.stop();
    } catch (error) {
      console.error("UA shutdown:", error.message);
    }

    ua = null;
  }

  websocketConnected = false;
  sipRegistered = false;

  server.close(() => {
    console.log("HTTP server closed.");
    process.exit(0);
  });

  setTimeout(() => {
    console.error("Forced shutdown.");
    process.exit(1);
  }, 5000).unref();
}

if (require.main === module) {
  server = app.listen(PORT, () => {
    console.log("\n==================================");
    console.log(`Jovera AI Server running on ${PORT}`);
    console.log("==================================");

    connectSIP()
      .then(() => {
        console.log("Jovera SIP backend is READY.");
      })
      .catch((error) => {
        console.error("Initial SIP connection failed:", error.message);
        console.log(
          "HTTP server remains available. " +
          "Use POST /api/sip/connect to retry."
        );
      });
  });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = { app, initializeSIP };
