const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const GeminiAudio = require("../gemini-audio");
const parseCallOptions = require("../call-options");

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.sent = [];
  }

  send(message, callback) {
    this.sent.push(JSON.parse(message));
    if (callback) callback();
  }

  open() {
    this.readyState = 1;
    this.emit("open");
  }

  message(message) {
    this.emit("message", Buffer.from(JSON.stringify(message)));
  }

  close() {
    this.readyState = 3;
    this.emit("close", 1000);
  }

  terminate() {
    this.readyState = 3;
    this.emit("close", 1006);
  }
}

class FakeSource {
  constructor() {
    this.frames = [];
  }
  createTrack() {
    return { stop() { this.stopped = true; } };
  }
  onData(frame) {
    this.frames.push(frame);
  }
}

class FakeSink {
  constructor(track) {
    track.sink = this;
  }
  stop() {
    this.stopped = true;
  }
}

const rtc = {
  nonstandard: { RTCAudioSource: FakeSource, RTCAudioSink: FakeSink },
  MediaStream: class {
    addTrack(track) { this.track = track; }
  },
};

function createAudio(onError = () => {}, options = {}) {
  const socket = new FakeSocket();
  const audio = new GeminiAudio({
    apiKey: "test-key",
    model: "test-model",
    onError,
    vadFactory: async () => ({
      processFrame: (samples) => samples.some((sample) => Math.abs(sample) >= 350),
      destroy() {},
    }),
    ...options,
    rtc,
    socketFactory: () => socket,
  });
  return { audio, socket };
}

async function connect(audio, socket) {
  const connecting = audio.connect();
  await Promise.resolve();
  socket.open();
  socket.message({ setupComplete: {} });
  await connecting;
}

function attachCaller(audio) {
  const connection = new EventTarget();
  audio.attach(connection);
  const track = { kind: "audio" };
  const event = new Event("track");
  event.track = track;
  connection.dispatchEvent(event);
  return track;
}

function callerFrame(track, sample = 1000) {
  track.sink.ondata({
    samples: new Int16Array(160).fill(sample),
    sampleRate: 16000,
    channelCount: 1,
    numberOfFrames: 160,
  });
}

test("validates optional call instructions and greeting", () => {
  assert.deepEqual(parseCallOptions({}), {});
  assert.deepEqual(parseCallOptions({ prompt: "  Help callers  ", greeting: "  Hello I am Calling From Jovera Group " }), {
    prompt: "Help callers",
    greeting: "Hello",
  });
  assert.deepEqual(parseCallOptions({ prompt: " ", greeting: "" }), {});
  assert.throws(() => parseCallOptions({ prompt: 123 }), /prompt must be a string/);
  assert.throws(() => parseCallOptions({ greeting: null }), /greeting must be a string/);
  assert.throws(() => parseCallOptions({ prompt: "a".repeat(4001) }), /4000/);
  assert.throws(() => parseCallOptions({ greeting: "a".repeat(501) }), /500/);
  assert.equal(parseCallOptions({ prompt: "a".repeat(4000) }).prompt.length, 4000);
  assert.equal(parseCallOptions({ greeting: "a".repeat(500) }).greeting.length, 500);
});

test("sends custom instructions and greeting in the Gemini setup", async () => {
  const { audio, socket } = createAudio(() => {}, {
    prompt: "Answer questions about appointments.",
    greeting: "Hello, welcome!",
  });
  await connect(audio, socket);
  const setup = socket.sent[0].setup;
  assert.equal(setup.model, "models/test-model");
  assert.deepEqual(setup.generationConfig.responseModalities, ["AUDIO"]);
  assert.match(setup.systemInstruction.parts[0].text, /Answer questions about appointments/);
  assert.match(setup.systemInstruction.parts[0].text, /Hello, welcome!/);
  assert.match(setup.systemInstruction.parts[0].text, /AI assistant/);
  assert.equal(setup.realtimeInputConfig.activityHandling, "START_OF_ACTIVITY_INTERRUPTS");
  assert.equal(setup.realtimeInputConfig.turnCoverage, "TURN_INCLUDES_ONLY_ACTIVITY");
  assert.equal(setup.realtimeInputConfig.automaticActivityDetection.disabled, false);
  assert.equal(setup.realtimeInputConfig.automaticActivityDetection.startOfSpeechSensitivity, "START_SENSITIVITY_HIGH");
  assert.equal(setup.realtimeInputConfig.automaticActivityDetection.endOfSpeechSensitivity, "END_SENSITIVITY_LOW");
  assert.equal(setup.realtimeInputConfig.automaticActivityDetection.prefixPaddingMs, 40);
  assert.equal(setup.realtimeInputConfig.automaticActivityDetection.silenceDurationMs, 600);
  audio.close();
});

test("uses the Jovera greeting and caller's language in session instructions", async () => {
  const { audio, socket } = createAudio();
  await connect(audio, socket);
  const instruction = socket.sent[0].setup.systemInstruction.parts[0].text;
  assert.match(instruction, /Jovera Group/);
  for (const category of ["personal loans", "business loans", "real estate loans", "mortgage loans"]) {
    assert.ok(instruction.includes(category));
  }
  assert.match(instruction, /Do not invent interest rates/);
  assert.match(instruction, /English, Hindi, Arabic, or Urdu/);
  assert.match(instruction, /translate it into Hindi, Arabic, or Urdu/);
  assert.match(instruction, /Wait until the caller first speaks/);
  assert.match(instruction, /AI assistant calling from Jovera Group/);
  assert.match(instruction, /recent loan inquiry/);
  assert.match(instruction, /personal loans, business loans, real estate financing, and mortgage solutions/);
  assert.match(instruction, /which type of financing you're currently interested in/);
  audio.close();
});

test("streams the caller's first speech without generating a separate greeting prompt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { audio, socket } = createAudio();
  await connect(audio, socket);
  const track = attachCaller(audio);
  audio.start();
  callerFrame(track, 1000);
  const input = socket.sent.at(-1).realtimeInput.audio;
  assert.equal(input.mimeType, "audio/pcm;rate=16000");
  assert.equal(Buffer.from(input.data, "base64").readInt16LE(0), 1000);
  t.mock.timers.tick(1000);
  assert.equal(socket.sent.filter((message) => message.realtimeInput?.text).length, 0);
  audio.close();
});

test("caller speech interrupts the agent reply and forwards caller audio", async () => {
  const { audio, socket } = createAudio();
  try {
    await connect(audio, socket);
    const track = attachCaller(audio);
    audio.start();
    const part = {
      inlineData: {
        mimeType: "audio/pcm;rate=24000",
        data: Buffer.alloc(2400, 1).toString("base64"),
      },
    };
    socket.message({ serverContent: { modelTurn: { parts: [part] } } });
    for (let i = 0; i < 8; i++) callerFrame(track, 1000);
    assert.equal(audio.queuedSamples, 0);
    const sent = socket.sent.filter((message) => message.realtimeInput?.audio);
    const decoded = sent.map((message) => Buffer.from(message.realtimeInput.audio.data, "base64").readInt16LE(0));
    assert.ok(decoded.some((sample) => sample === 0));
    assert.ok(decoded.some((sample) => sample === 1000));
  } finally {
    audio.close();
  }
});

test("forwards caller audio again once the agent has finished speaking", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { audio, socket } = createAudio();
  await connect(audio, socket);
  const track = attachCaller(audio);
  audio.start();
  const part = { inlineData: { mimeType: "audio/pcm;rate=24000", data: "KgA=" } };
  socket.message({ serverContent: { modelTurn: { parts: [part] }, turnComplete: true } });
  callerFrame(track, 1000);
  t.mock.timers.tick(10);
  callerFrame(track, 1005);
  const sent = socket.sent.filter((message) => message.realtimeInput?.audio);
  assert.deepEqual(sent.map((message) =>
    Buffer.from(message.realtimeInput.audio.data, "base64").readInt16LE(0)
  ), [0, 1005]);
  audio.close();
});

test("drops Gemini chunks while interrupted until the server completes the turn", async () => {
  const { audio, socket } = createAudio();
  try {
    await connect(audio, socket);
    const track = attachCaller(audio);
    audio.start();

    socket.message({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "KgA=" } }] },
      },
    });
    for (let i = 0; i < 3; i++) callerFrame(track, 1000);
    assert.equal(audio.discardInterruptedOutput, true);
    assert.equal(audio.queuedSamples, 0);

    socket.message({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "KgA=" } }] },
      },
    });
    assert.equal(audio.queuedSamples, 0);

    socket.message({ serverContent: { turnComplete: true } });
    assert.equal(audio.discardInterruptedOutput, false);

    socket.message({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "KgA=" } }] },
      },
    });
    assert.ok(audio.queuedSamples > 0);
  } finally {
    audio.close();
  }
});

test("cleans up a detector initialized after the call has closed", async () => {
  let resolveDetector;
  let destroyed = false;
  const { audio } = createAudio(() => {}, {
    vadFactory: () => new Promise((resolve) => { resolveDetector = resolve; }),
  });
  const connecting = audio.connect();
  audio.close();
  resolveDetector({ destroy() { destroyed = true; } });
  await assert.rejects(connecting, /connection closed/);
  assert.equal(destroyed, true);
});

test("reports voice detector initialization errors", async () => {
  const { audio } = createAudio(() => {}, {
    vadFactory: async () => { throw new Error("detector unavailable"); },
  });
  await assert.rejects(audio.connect(), /Voice detection initialization failed: detector unavailable/);
  assert.equal(audio.track.stopped, true);
});

test("sends caller audio and plays Gemini audio, clearing interrupted speech", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { audio, socket } = createAudio();
  await connect(audio, socket);
  assert.equal(socket.sent[0].setup.model, "models/test-model");
  assert.deepEqual(socket.sent[0].setup.generationConfig.responseModalities, ["AUDIO"]);

  const remoteTrack = attachCaller(audio);
  audio.start();

  remoteTrack.sink.ondata({
    samples: Int16Array.from(Array(160).fill([100, 300, -400, 0, 200, 200]).flat()),
    sampleRate: 48000,
    channelCount: 2,
    numberOfFrames: 480,
  });
  const input = socket.sent.at(-1).realtimeInput.audio;
  assert.equal(input.mimeType, "audio/pcm;rate=16000");
  assert.equal(Buffer.from(input.data, "base64").readInt16LE(0), 67);

  socket.message({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.from([42, 0, 214, 255]).toString("base64") } }],
      },
    },
  });
  assert.deepEqual([...audio.queue[0]], [42, 42, -42, -42]);
  t.mock.timers.tick(10);
  assert.deepEqual([...audio.source.frames[0].samples.slice(0, 4)], [42, 42, -42, -42]);

  socket.message({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "KgA=" } }],
      },
    },
  });
  socket.message({ serverContent: { interrupted: true } });
  assert.equal(audio.queuedSamples, 0);
  audio.close();
  assert.equal(remoteTrack.sink.stopped, true);
  assert.equal(audio.track.stopped, true);
  assert.equal(socket.readyState, 3);
});

test("keeps Gemini input at 16 kHz when the call sample rate changes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { audio, socket } = createAudio();
  await connect(audio, socket);
  const remoteTrack = attachCaller(audio);
  audio.start();
  const before = socket.sent.length;

  const sendFrame = (sampleRate, values) => remoteTrack.sink.ondata({
    samples: Int16Array.from(values),
    sampleRate,
    channelCount: 1,
    numberOfFrames: values.length,
  });
  sendFrame(16000, Array(160).fill(1000));
  sendFrame(8000, Array(80).fill(100));
  sendFrame(48000, Array(480).fill(600));

  const messages = socket.sent.slice(before).filter((message) => message.realtimeInput?.audio);
  assert.deepEqual(messages.map((message) => message.realtimeInput.audio.mimeType), [
    "audio/pcm;rate=16000",
    "audio/pcm;rate=16000",
    "audio/pcm;rate=16000",
  ]);
  const decoded = messages.map((message) => {
    const bytes = Buffer.from(message.realtimeInput.audio.data, "base64");
    return Array.from({ length: bytes.length / 2 }, (_, index) => bytes.readInt16LE(index * 2));
  });
  assert.deepEqual(decoded, [Array(160).fill(1000), Array(160).fill(100), Array(160).fill(600)]);
  audio.close();
});

test("resamples continuously across frames and resets partial samples on rate changes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { audio, socket } = createAudio();
  await connect(audio, socket);
  const remoteTrack = attachCaller(audio);
  audio.start();
  const initialMessages = socket.sent.length;

  const sendFrame = (sampleRate, values) => remoteTrack.sink.ondata({
    samples: Int16Array.from(values),
    sampleRate,
    channelCount: 1,
    numberOfFrames: values.length,
  });
  sendFrame(48000, [300, 600]);
  assert.equal(socket.sent.length, initialMessages);
  sendFrame(48000, Array(478).fill(900));
  let bytes = Buffer.from(socket.sent.at(-1).realtimeInput.audio.data, "base64");
  assert.equal(bytes.readInt16LE(0), 600);

  sendFrame(48000, [300]);
  sendFrame(8000, Array(80).fill(1200));
  bytes = Buffer.from(socket.sent.at(-1).realtimeInput.audio.data, "base64");
  assert.deepEqual([bytes.readInt16LE(0), bytes.readInt16LE(2)], [1200, 1200]);

  const before = socket.sent.length;
  sendFrame(44100, Array(100).fill(500));
  sendFrame(44100, Array(341).fill(500));
  const converted = socket.sent.slice(before);
  const output = Buffer.concat(converted.map((message) => Buffer.from(message.realtimeInput.audio.data, "base64")));
  assert.equal(output.length, 160 * 2);
  assert.ok(Array.from({ length: 160 }, (_, index) => output.readInt16LE(index * 2)).every((sample) => sample === 500));
  audio.close();
});

test("reports setup errors and closes resources", async () => {
  const { audio, socket } = createAudio();
  const connecting = audio.connect();
  await Promise.resolve();
  socket.open();
  socket.emit("close", 1008);
  await assert.rejects(connecting, /code 1008/);
  assert.equal(audio.closed, true);
  assert.equal(audio.track.stopped, true);
});

test("reports an unexpected close after setup", async () => {
  let failure;
  const { audio, socket } = createAudio((error) => { failure = error; });
  await connect(audio, socket);
  socket.emit("close", 1011);
  assert.match(failure.message, /code 1011/);
  assert.equal(audio.closed, true);
});

test("waits for the server close reason when audio is sent during closing", async () => {
  let failure;
  const { audio, socket } = createAudio((error) => { failure = error; });
  await connect(audio, socket);
  audio.start();
  socket.readyState = 2;
  audio.send({ realtimeInput: { audio: { data: "AAA=" } } });
  audio.send({ realtimeInput: { audio: { data: "AAA=" } } });
  assert.equal(failure, undefined);
  socket.readyState = 3;
  socket.emit("close", 1008, Buffer.from("Model unavailable for test-key"));
  assert.match(failure.message, /code 1008.*Model unavailable for \[redacted\]/);
  assert.doesNotMatch(failure.message, /test-key/);
  assert.equal(audio.closed, true);
});

test("preserves network error code when the socket closes during setup", async () => {
  const { audio, socket } = createAudio();
  const connecting = audio.connect();
  await Promise.resolve();
  const error = new Error("transport failure");
  error.code = "ECONNRESET";
  socket.emit("error", error);
  socket.open();
  assert.equal(socket.sent.length, 0);
  socket.readyState = 3;
  socket.emit("close", 1006, Buffer.alloc(0));
  await assert.rejects(connecting, /code 1006, ECONNRESET/);
  assert.equal(audio.closed, true);
});

test("reports a Gemini error message without leaking the API key", async () => {
  const { audio, socket } = createAudio();
  const connecting = audio.connect();
  await Promise.resolve();
  socket.open();
  socket.message({ error: { message: "Invalid key: test-key" } });
  await assert.rejects(connecting, /Invalid key: \[redacted\]/);
});

test("closing during setup rejects the pending connection", async () => {
  const { audio, socket } = createAudio();
  const connecting = audio.connect();
  audio.close();
  await assert.rejects(connecting, /connection closed/);
  socket.message({ setupComplete: {} });
  assert.equal(audio.ready, false);
});

test("fails explicitly when the Gemini socket cannot keep up", async () => {
  let failure;
  const { audio, socket } = createAudio((error) => { failure = error; });
  await connect(audio, socket);
  socket.bufferedAmount = 1024 * 1024 + 1;
  audio.start();
  audio.send({ realtimeInput: { text: "test" } });
  assert.match(failure.message, /too slow/);
  assert.equal(audio.closed, true);
});

test("rejects malformed or unsupported audio rather than playing it", async () => {
  let failure;
  const { audio, socket } = createAudio((error) => { failure = error; });
  await connect(audio, socket);
  audio.start();
  socket.message({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=16000", data: "AAA=" } }] },
    },
  });
  assert.match(failure.message, /sample rate/);
  assert.equal(audio.closed, true);
});

