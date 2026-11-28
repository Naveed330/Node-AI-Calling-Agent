const WebSocket = require("ws");
const wrtc = require("wrtc");
const { SYSTEM_INSTRUCTION, DEFAULT_GREETING } = require("./agent-instructions");
const { createLiveConfig } = require("./live-config");

const ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const FRAME_SAMPLES = 480;
const INPUT_SAMPLE_RATE = 16000;
const MAX_PLAYBACK_SAMPLES = 48000 * 30;
const MAX_SEND_BUFFER = 1024 * 1024;
const CLOSE_TIMEOUT = 5000;
const VOICE_RMS_THRESHOLD = 350;
const VAD_FRAME_SAMPLES = 160;
const VAD_FRAME_BYTES = VAD_FRAME_SAMPLES * 2;
const INTERRUPTION_WINDOW_FRAMES = 6;
const INTERRUPTION_MIN_VOICE_FRAMES = 3;
const INTERRUPTION_PREROLL_FRAMES = 4;

async function createVoiceDetector() {
  const { default: createVad, VADMode, VADEvent } = await import("@ozymandiasthegreat/vad");
  const Vad = await createVad();
  const vad = new Vad(VADMode.VERY_AGGRESSIVE, INPUT_SAMPLE_RATE);
  return {
    processFrame(samples) {
      const result = vad.processFrame(samples);
      if (result === VADEvent.ERROR) throw new Error("Voice detection failed.");
      return result === VADEvent.VOICE;
    },
    destroy() { vad.destroy(); },
  };
}

class GeminiAudio {
  constructor({ apiKey, model, prompt, greeting, onError, socketFactory, vadFactory = createVoiceDetector, rtc = wrtc }) {
    if (!apiKey) throw new Error("Missing environment variable: GEMINI_API_KEY");

    this.apiKey = apiKey;
    this.model = model;
    this.prompt = prompt;
    this.greeting = greeting;
    this.onError = onError;
    this.socketFactory = socketFactory || ((url) => new WebSocket(url));
    this.vadFactory = vadFactory;
    this.rtc = rtc;
    this.source = new rtc.nonstandard.RTCAudioSource();
    this.track = this.source.createTrack();
    this.stream = new rtc.MediaStream();
    this.stream.addTrack(this.track);
    this.queue = [];
    this.queuedSamples = 0;
    this.sinks = new Set();
    this.ready = false;
    this.started = false;
    this.closed = false;
    this.socketClosing = false;
    this.socketErrorCode = null;
    this.vadInput = Buffer.alloc(0);
    this.voiceWindow = [];
    this.preRoll = [];
    this.wasAgentSpeaking = false;
    this.modelGenerating = false;
    this.discardInterruptedOutput = false;
  }

  async connect() {
    let detector;
    try {
      detector = await this.vadFactory();
    } catch (error) {
      this.close();
      throw new Error(`Voice detection initialization failed: ${error.message}`);
    }
    if (this.closed) {
      detector.destroy();
      throw new Error("Gemini Live connection closed.");
    }
    this.detector = detector;

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      };
      this.failConnect = finish;
      const timeout = setTimeout(() => {
        this.fail("Gemini Live connection timed out.");
      }, 15000);

      try {
        const url = new URL(ENDPOINT);
        url.searchParams.set("key", this.apiKey);
        this.socket = this.socketFactory(url.toString());
        this.socket.on("open", () => {
          if (this.closed) return;
          const systemPrompt =
            SYSTEM_INSTRUCTION +
            (this.prompt ? `\nAdditional instructions for this call:\n${this.prompt}` : "") +
            "\nWait until the caller first speaks. Begin your first reply with the opening greeting below. " +
            "Use the wording as written for English, or translate it into Hindi, Arabic, or Urdu to match the caller. " +
            "If the greeting does not identify you as an AI assistant, add that disclosure. " +
            "Always finish your complete reply before listening again, then answer the caller's latest question.\nOpening greeting:\n" +
            (this.greeting || DEFAULT_GREETING);
          const liveConfig = createLiveConfig({ systemPrompt });
          this.send({
            setup: {
              model: `models/${this.model}`,
              generationConfig: { responseModalities: liveConfig.responseModalities },
              realtimeInputConfig: liveConfig.realtimeInputConfig,
              systemInstruction: liveConfig.systemInstruction,
            },
          });
        });
        this.socket.on("message", (data) => {
          if (this.closed) return;
          try {
            const message = JSON.parse(data.toString());
            if (message.setupComplete) {
              this.ready = true;
              finish();
              return;
            }
            if (message.error) {
              const detail = this.sanitizeDiagnostic(message.error.message);
              this.fail(`Gemini Live returned an error${detail ? `: ${detail}` : "."}`);
              return;
            }
            const content = message.serverContent;
            if (!content) return;
            if (content.interrupted) {
              this.queue = [];
              this.queuedSamples = 0;
              this.modelGenerating = false;
              this.discardInterruptedOutput = false;
              return;
            }
            for (const part of content.modelTurn?.parts || []) {
              if (part.inlineData && !this.discardInterruptedOutput) {
                this.enqueueAudio(part.inlineData);
                if (this.queuedSamples > 0) this.modelGenerating = true;
              }
            }
            if (content.generationComplete || content.turnComplete) {
              this.modelGenerating = false;
              this.discardInterruptedOutput = false;
            }
          } catch (error) {
            this.fail(`Gemini audio response error: ${error.message}`);
          }
        });
        this.socket.on("error", (error) => {
          if (this.closed) return;
          if (typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code)) {
            this.socketErrorCode = error.code;
          }
          this.waitForSocketClose();
        });
        this.socket.on("close", (code, reason) => {
          if (this.closed) return;
          const detail = this.sanitizeDiagnostic(reason?.toString());
          const networkError = this.socketErrorCode ? `, ${this.socketErrorCode}` : "";
          this.fail(
            `Gemini Live connection closed (code ${code}${networkError})` +
            (detail ? `: ${detail}` : ".")
          );
        });
      } catch (error) {
        this.fail("Could not initialize Gemini Live connection.");
      }
    });
  }

  send(message) {
    if (this.closed || this.socketClosing) return;
    if (this.socket && (
      this.socket.readyState === WebSocket.CLOSING ||
      this.socket.readyState === WebSocket.CLOSED
    )) {
      this.waitForSocketClose();
      return;
    }
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      this.fail("Gemini Live connection is not open.");
      return;
    }
    if (this.socket.bufferedAmount > MAX_SEND_BUFFER) {
      this.fail("Gemini Live audio connection is too slow.");
      return;
    }
    try {
      this.socket.send(JSON.stringify(message), (error) => {
        if (!error || this.closed) return;
        if (this.socket.readyState !== WebSocket.OPEN) this.waitForSocketClose();
        else this.fail("Could not send audio to Gemini Live.");
      });
    } catch (error) {
      if (this.socket.readyState !== WebSocket.OPEN) this.waitForSocketClose();
      else this.fail("Could not send audio to Gemini Live.");
    }
  }

  sanitizeDiagnostic(value) {
    if (typeof value !== "string") return "";
    return value
      .split(this.apiKey).join("[redacted]")
      .split(encodeURIComponent(this.apiKey)).join("[redacted]")
      .replace(/([?&](?:key|access_token)=)[^&\s]*/gi, "$1[redacted]")
      .replace(/[\x00-\x1f\x7f]/g, " ")
      .slice(0, 300)
      .trim();
  }

  waitForSocketClose() {
    if (this.closed || this.closeTimer) return;
    this.socketClosing = true;
    this.closeTimer = setTimeout(() => {
      const networkError = this.socketErrorCode ? ` (${this.socketErrorCode})` : "";
      this.fail(`Gemini Live connection closed without a close response${networkError}.`);
    }, CLOSE_TIMEOUT);
  }

  attach(connection) {
    this.connection = connection;
    this.onTrack = ({ track }) => {
      if (this.closed || track.kind !== "audio") return;
      let sink;
      try {
        sink = new this.rtc.nonstandard.RTCAudioSink(track);
      } catch (error) {
        this.fail(`Could not receive caller audio: ${error.message}`);
        return;
      }
      this.sinks.add(sink);
      let inputRate = 0;
      let accumulatedWeight = 0;
      let accumulatedSample = 0;
      sink.ondata = (data) => {
        if (!this.started || this.closed) return;
        try {
          const { samples, sampleRate, channelCount, numberOfFrames } = data;
          if (
            !Number.isInteger(sampleRate) || sampleRate <= 0 ||
            !Number.isInteger(channelCount) || channelCount <= 0 ||
            !Number.isInteger(numberOfFrames) || numberOfFrames < 0 ||
            !(samples instanceof Int16Array) ||
            samples.length < numberOfFrames * channelCount
          ) {
            throw new Error("Invalid incoming audio frame.");
          }
          if (sampleRate !== inputRate) {
            inputRate = sampleRate;
            accumulatedWeight = 0;
            accumulatedSample = 0;
          }
          const outputFrames = Math.floor(
            (numberOfFrames * INPUT_SAMPLE_RATE + accumulatedWeight) / sampleRate
          );
          const pcm = Buffer.alloc(outputFrames * 2);
          let outputOffset = 0;
          for (let frame = 0; frame < numberOfFrames; frame++) {
            let sample = 0;
            for (let channel = 0; channel < channelCount; channel++) {
              sample += samples[frame * channelCount + channel];
            }
            sample /= channelCount;
            // Average each input sample over the output intervals it overlaps.
            let remainingWeight = INPUT_SAMPLE_RATE;
            while (remainingWeight > 0) {
              const weight = Math.min(remainingWeight, sampleRate - accumulatedWeight);
              accumulatedSample += sample * weight;
              accumulatedWeight += weight;
              remainingWeight -= weight;
              if (accumulatedWeight === sampleRate) {
                pcm.writeInt16LE(Math.round(accumulatedSample / sampleRate), outputOffset);
                outputOffset += 2;
                accumulatedWeight = 0;
                accumulatedSample = 0;
              }
            }
          }
          if (!pcm.length) return;
          this.receiveCallerAudio(pcm);
        } catch (error) {
          this.fail(`Incoming audio error: ${error.message}`);
        }
      };
    };
    connection.addEventListener("track", this.onTrack);
  }

  start() {
    if (this.closed || !this.ready) {
      throw new Error("Gemini Live is not ready.");
    }
    if (this.started) return;
    this.started = true;
    this.timer = setInterval(() => {
      const samples = new Int16Array(FRAME_SAMPLES);
      let offset = 0;
      while (offset < samples.length && this.queue.length) {
        const chunk = this.queue[0];
        const count = Math.min(chunk.length, samples.length - offset);
        samples.set(chunk.subarray(0, count), offset);
        offset += count;
        this.queuedSamples -= count;
        if (count === chunk.length) this.queue.shift();
        else this.queue[0] = chunk.subarray(count);
      }
      try {
        this.source.onData({
          samples,
          sampleRate: 48000,
          bitsPerSample: 16,
          channelCount: 1,
          numberOfFrames: FRAME_SAMPLES,
        });
      } catch (error) {
        this.fail(`Outgoing audio error: ${error.message}`);
      }
    }, 10);
  }

  receiveCallerAudio(pcm) {
    this.vadInput = Buffer.concat([this.vadInput, pcm]);
    while (this.vadInput.length >= VAD_FRAME_BYTES && !this.closed) {
      const frame = this.vadInput.subarray(0, VAD_FRAME_BYTES);
      this.vadInput = this.vadInput.subarray(VAD_FRAME_BYTES);
      this.processCallerFrame(frame);
    }
  }

  processCallerFrame(frame) {
    const samples = new Int16Array(VAD_FRAME_SAMPLES);
    let sumOfSquares = 0;
    for (let index = 0; index < samples.length; index++) {
      const sample = frame.readInt16LE(index * 2);
      samples[index] = sample;
      sumOfSquares += sample * sample;
    }
    const isVoice = this.detector.processFrame(samples) &&
      Math.sqrt(sumOfSquares / samples.length) >= VOICE_RMS_THRESHOLD;
    const agentSpeaking = this.queuedSamples > 0 || this.modelGenerating;
    if (agentSpeaking && !this.wasAgentSpeaking) {
      this.voiceWindow = [];
      this.preRoll = [];
      this.discardInterruptedOutput = false;
    }
    this.wasAgentSpeaking = agentSpeaking;
    this.voiceWindow.push(isVoice);
    if (this.voiceWindow.length > INTERRUPTION_WINDOW_FRAMES) this.voiceWindow.shift();

    if (!agentSpeaking) {
      this.discardInterruptedOutput = false;
      this.preRoll = [];
      this.sendCallerFrame(frame);
      return;
    }

    if (this.discardInterruptedOutput) {
      this.sendCallerFrame(frame);
      return;
    }

    this.preRoll.push(frame);
    if (this.preRoll.length > INTERRUPTION_PREROLL_FRAMES) this.preRoll.shift();

    const voicedFrames = this.voiceWindow.reduce((count, voiced) => count + (voiced ? 1 : 0), 0);
    if (voicedFrames >= INTERRUPTION_MIN_VOICE_FRAMES) {
      this.interruptAgentPlayback();
      for (const buffered of this.preRoll) this.sendCallerFrame(buffered);
      this.preRoll = [];
      return;
    }

    this.sendCallerFrame(Buffer.alloc(VAD_FRAME_BYTES));
  }

  interruptAgentPlayback() {
    this.queue = [];
    this.queuedSamples = 0;
    this.modelGenerating = false;
    this.discardInterruptedOutput = true;
  }

  sendCallerFrame(pcm) {
    this.send({
      realtimeInput: {
        audio: {
          data: pcm.toString("base64"),
          mimeType: `audio/pcm;rate=${INPUT_SAMPLE_RATE}`,
        },
      },
    });
  }

  enqueueAudio({ data, mimeType }) {
    if (!this.started) return;
    if (typeof data !== "string" || !/^audio\/pcm(?:;|$)/i.test(mimeType || "")) {
      throw new Error("Unsupported Gemini audio format.");
    }
    const rate = /(?:^|;)\s*rate=(\d+)/i.exec(mimeType);
    if (rate && Number(rate[1]) !== 24000) {
      throw new Error("Unsupported Gemini audio sample rate.");
    }
    const bytes = Buffer.from(data, "base64");
    if (bytes.length % 2 !== 0) throw new Error("Invalid Gemini PCM audio.");
    const samples = new Int16Array(bytes.length);
    for (let i = 0; i < bytes.length / 2; i++) {
      const sample = bytes.readInt16LE(i * 2);
      samples[i * 2] = sample;
      samples[i * 2 + 1] = sample;
    }
    if (this.queuedSamples + samples.length > MAX_PLAYBACK_SAMPLES) {
      throw new Error("Gemini audio playback buffer exceeded its limit.");
    }
    if (samples.length) {
      this.queue.push(samples);
      this.queuedSamples += samples.length;
    }
  }

  fail(message) {
    if (this.closed) return;
    const wasReady = this.ready;
    const error = new Error(message);
    if (this.failConnect) this.failConnect(error);
    this.close();
    if (wasReady && this.onError) this.onError(error);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    if (this.failConnect) this.failConnect(new Error("Gemini Live connection closed."));
    clearInterval(this.timer);
    clearTimeout(this.closeTimer);
    if (this.connection && this.onTrack) {
      this.connection.removeEventListener("track", this.onTrack);
    }
    for (const sink of this.sinks) sink.stop();
    this.sinks.clear();
    if (this.detector) {
      this.detector.destroy();
      this.detector = null;
    }
    this.track.stop();
    this.queue = [];
    this.queuedSamples = 0;
    this.vadInput = Buffer.alloc(0);
    this.preRoll = [];
    this.voiceWindow = [];
    if (this.socket) {
      if (
        this.socket.readyState === WebSocket.CONNECTING ||
        this.socket.readyState === WebSocket.CLOSING
      ) this.socket.terminate();
      else if (this.socket.readyState === WebSocket.OPEN) this.socket.close();
    }
  }
}

module.exports = GeminiAudio;
