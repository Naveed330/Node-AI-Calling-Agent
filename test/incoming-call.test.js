const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

process.env.SIP_SERVER = "example.invalid";
process.env.SIP_WS_URL = "wss://example.invalid";
process.env.SIP_EXTENSION = "100";
process.env.SIP_PASSWORD = "test-password";
process.env.GEMINI_API_KEY = "test-key";

class FakeAudio {
  static instances = [];
  static autoConnect = false;

  constructor(options) {
    if (!options.apiKey) throw new Error("Missing environment variable: GEMINI_API_KEY");
    this.options = options;
    this.stream = {};
    this.closed = false;
    this.starts = 0;
    FakeAudio.instances.push(this);
  }

  connect() {
    if (FakeAudio.autoConnect) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.resolveConnect = resolve;
      this.rejectConnect = reject;
    });
  }

  attach(connection) { this.connection = connection; }
  start() { this.starts++; }
  fail(message) { this.options.onError(new Error(message)); }
  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.rejectConnect) this.rejectConnect(new Error("Connection closed"));
  }
}

class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.id = "test-call";
    this.ended = false;
    this.connection = {};
  }
  isEnded() { return this.ended; }
  answer(options) {
    this.answerOptions = options;
    this.emit("peerconnection", { peerconnection: this.connection });
  }
  terminate(options) {
    this.termination = options;
    this.ended = true;
    this.emit("failed", { cause: "Terminated" });
  }
  cancel() {
    this.ended = true;
    this.emit("failed", { cause: "Canceled" });
  }
}

class FakeUA extends EventEmitter {
  start() {
    this.emit("connected");
    this.emit("registered", {});
  }
  isConnected() { return true; }
  isRegistered() { return true; }
  call(target, options) {
    const session = new FakeSession();
    this.outgoing = session;
    this.emit("newRTCSession", { originator: "local", session });
    options.eventHandlers.peerconnection({ peerconnection: session.connection });
    return session;
  }
}

const audioPath = require.resolve("../gemini-audio");
require.cache[audioPath] = {
  id: audioPath,
  filename: audioPath,
  loaded: true,
  exports: FakeAudio,
};
const JsSIP = require("jssip");
JsSIP.UA = FakeUA;
const { app, initializeSIP } = require("../server");
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("handles incoming calls and preserves outgoing calls", async (t) => {
  const ua = initializeSIP();
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const status = async () => (await fetch(`${base}/api/sip/status`)).json();

  const incoming = new FakeSession();
  ua.emit("newRTCSession", { originator: "remote", session: incoming });
  const audio = FakeAudio.instances.at(-1);
  assert.equal((await status()).aiStatus, "Connecting");
  assert.equal(incoming.answerOptions, undefined);
  assert.equal(audio.starts, 0);

  const busy = new FakeSession();
  ua.emit("newRTCSession", { originator: "remote", session: busy });
  assert.equal(busy.termination.status_code, 486);
  assert.equal((await status()).activeCall, true);

  audio.resolveConnect();
  await tick();
  assert.equal(incoming.answerOptions.mediaStream, audio.stream);
  assert.equal(audio.connection, incoming.connection);
  assert.equal(audio.starts, 0);
  incoming.emit("accepted", {});
  incoming.emit("confirmed", {});
  assert.equal(audio.starts, 1);
  assert.equal((await status()).aiStatus, "Active");
  audio.fail("Simulated Gemini failure");
  assert.equal(incoming.ended, true);
  assert.equal(audio.closed, true);
  assert.equal((await status()).aiError, "Simulated Gemini failure");

  const canceled = new FakeSession();
  ua.emit("newRTCSession", { originator: "remote", session: canceled });
  const canceledAudio = FakeAudio.instances.at(-1);
  canceled.cancel();
  const replacement = new FakeSession();
  ua.emit("newRTCSession", { originator: "remote", session: replacement });
  const replacementAudio = FakeAudio.instances.at(-1);
  canceledAudio.resolveConnect();
  await tick();
  assert.equal(canceled.answerOptions, undefined);
  assert.equal(canceledAudio.closed, true);
  assert.equal((await status()).activeCall, true);
  assert.equal(replacementAudio.closed, false);
  replacementAudio.resolveConnect();
  await tick();
  assert.equal(replacement.answerOptions.mediaStream, replacementAudio.stream);
  replacement.terminate();
  assert.equal((await status()).activeCall, false);

  const unavailable = new FakeSession();
  ua.emit("newRTCSession", { originator: "remote", session: unavailable });
  const unavailableAudio = FakeAudio.instances.at(-1);
  unavailableAudio.rejectConnect(new Error("Gemini unavailable"));
  await tick();
  assert.equal(unavailable.termination.status_code, 503);
  assert.equal(unavailable.answerOptions, undefined);
  assert.equal((await status()).aiError, "Gemini unavailable");

  const failedAnswer = new FakeSession();
  failedAnswer.answer = () => { throw new Error("Cannot answer"); };
  ua.emit("newRTCSession", { originator: "remote", session: failedAnswer });
  const failedAnswerAudio = FakeAudio.instances.at(-1);
  failedAnswerAudio.resolveConnect();
  await tick();
  assert.equal(failedAnswer.termination.status_code, 503);
  assert.equal(failedAnswerAudio.closed, true);
  assert.equal((await status()).aiError, "Cannot answer");

  delete process.env.GEMINI_API_KEY;
  const missingKey = new FakeSession();
  ua.emit("newRTCSession", { originator: "remote", session: missingKey });
  assert.equal(missingKey.termination.status_code, 503);
  assert.match((await status()).aiError, /GEMINI_API_KEY/);
  process.env.GEMINI_API_KEY = "test-key";

  FakeAudio.autoConnect = true;
  const response = await fetch(`${base}/api/sip/test-call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ phone: "555", greeting: "Hello" }),
  });
  assert.equal(response.status, 202);
  const outgoingAudio = FakeAudio.instances.at(-1);
  assert.equal(outgoingAudio.options.greeting, "Hello");
  assert.equal(outgoingAudio.connection, ua.outgoing.connection);
  const busyDuringOutgoing = new FakeSession();
  ua.emit("newRTCSession", { originator: "remote", session: busyDuringOutgoing });
  assert.equal(busyDuringOutgoing.termination.status_code, 486);
  ua.outgoing.emit("confirmed", {});
  assert.equal(outgoingAudio.starts, 1);
  ua.outgoing.terminate();
  assert.equal(outgoingAudio.closed, true);
});
