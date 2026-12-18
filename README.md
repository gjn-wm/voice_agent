# Gemini Live Voice Agent Prototype

Human-like conversational voice & text prototype powered by **Gemini Live 1** (`gemini-live-1`) using Google's **Live Interactions API (`v1beta`)**.

## Capabilities

- **2-Second Audio Output Cache (Default — WebSocket PCM):** Buffers incoming 24 kHz 16-bit PCM voice chunks for 2.0 seconds (configurable from 0.5s to 3.0s) before playing smoothly through Web Audio API, clearing immediately on barge-in (`output.interrupted`).
- **Live Streaming Option (WebRTC):** Switch **Playback Mode** to `Live Stream 0s (WebRTC)` for instant zero-buffer RTP playback over `InteractionWebRTCTransport`.
- **Voice Input:** Microphone capture (`16 kHz` PCM via `AudioWorklet` in buffered WebSocket mode, or RTP Opus in WebRTC mode) with browser echo cancellation (`echoCancellation`), noise suppression, auto gain control, and mute/unmute toggle.
- **Text Input:** Discrete text turns sent mid-session via `session.send(text)`.
- **Implicit Context Caching Telemetry:** Displays `total_cached_tokens` alongside total tokens when reported by Gemini Live 1.
- **Ephemeral Auth:** `GEMINI_API_KEY` stays strictly in `.env` on the Node backend, which creates `store: false` live interactions and mints short-lived `auth_tokens/...` for the browser.

## Setup & Run

1. Create `.env` from `.env.example` and add your Gemini API key:

   ```bash
   cp .env.example .env
   ```

   Edit `.env` and set:

   ```env
   GEMINI_API_KEY=your_api_key_here
   ```

2. Start the development server:

   ```bash
   npm run dev
   ```

3. Open `http://localhost:5173` in Chrome or Firefox, click **Start Voice Session** (or type a message and press Enter), and converse by voice or text.

## Production Build

```bash
npm run build
npm start
```
