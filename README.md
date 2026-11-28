# SIP calling server

The server accepts incoming SIP calls and places outgoing calls, connecting
callers to a Gemini Live voice assistant. Call audio is sent to Google's Gemini API.
Incoming call audio is converted to mono 16 kHz PCM before it is sent, even
when the call's audio sample rate changes.

Configure the existing SIP settings in `.env`, and add:

```dotenv
GEMINI_API_KEY=your_api_key
# Optional; use a Gemini Live audio model available to your API key.
GEMINI_MODEL=gemini-3.8-live
```

Keep the API key private. Gemini Live usage may incur charges and requires a
key with access to the selected model. Make sure callers are informed about the
AI assistant and audio processing as required by applicable rules.

Run `npm start`, then send `POST /api/sip/test-call` with a JSON body such as:

```json
{
  "phone": "123456789",
  "prompt": "Help the caller with general questions.",
  "greeting": "Hello! How can I help you today?"
}
```

`prompt` and `greeting` are optional strings, limited to 4,000 and 500
characters respectively. The assistant identifies itself as AI even when a
custom greeting is provided. If omitted, the normal assistant instructions
and greeting are used. The existing `number` field is also accepted instead
of `phone`.

By default, the assistant introduces itself as an AI calling from Jovera Group
about the caller's recent loan inquiry. The default script and session
instructions are in `agent-instructions.js`. They cover personal,
business, real estate, and mortgage loans. These are session instructions; they
do not retrain the Gemini model. Supply `greeting` for calls that are not about
an existing inquiry.
Realtime barge-in/voice interruption configuration is centralized in
`live-config.js`. It enables Gemini activity-driven interruption handling with
`START_OF_ACTIVITY_INTERRUPTS` and tuned automatic activity detection settings.

After SIP registration, incoming calls are answered automatically once Gemini
is ready. Once the call is confirmed, the assistant waits for the caller to
speak before giving the default greeting. Caller audio is streamed to Gemini
throughout the call, including during the greeting. While the assistant is
speaking, a local voice-activity detector masks unqualified audio and requires
at least 3 voiced frames within a 60 ms window before clearing queued speech
and forwarding buffered caller audio. This reduces
interruptions from brief sounds and background noise while retaining the start
of an interruption. Detection adds some delay and is not perfect: quiet speech
may be missed, and loud speech-like noise may still trigger an interruption.
The assistant is instructed to reply in the
caller's English, Hindi, Arabic, or Urdu, translating the greeting when needed.
Gemini's language detection and generated speech can vary.
If another call is active or being prepared, incoming calls are rejected as
busy; if Gemini cannot connect, the incoming call is rejected.

A successful response is `202` when the call is
initiated, not when it is answered. Once answered, Gemini introduces itself
and responds to the caller's speech. Use `GET /api/sip/status` to check
`callStatus`, `aiStatus` and `aiError`, or `POST /api/sip/hangup` to end the
call. A Gemini connection failure ends the call instead of leaving it silent.
If Gemini closes the connection, `aiError` and the server log include the
WebSocket close code and any reason returned by Gemini. Check that the selected
model is available to the API key and that the account has sufficient quota.

The HTTP endpoints have no authentication; restrict access to the server to
trusted clients. Run the focused audio bridge tests with
`node --test test\gemini-audio.test.js test\incoming-call.test.js`.
