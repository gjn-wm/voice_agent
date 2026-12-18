import {
  GoogleGenAI,
  InteractionWebRTCTransport,
  type InteractionWebRTCConnection,
  type InteractionWebSocketConnection,
} from "@google/genai";
import type {
  CreateSessionRequest,
  CreateSessionResponse,
  ThinkingLevel,
  TransportMode,
} from "../shared/config.js";
import {
  BufferedAudioPlayer,
  type AudioCacheStats,
} from "./bufferedAudioPlayer.js";
import { MicPcmCapture } from "./micPcmCapture.js";

export type ConnectionPhase =
  | "offline"
  | "connecting"
  | "connected"
  | "reconnecting";

export interface ChatMessage {
  id: string;
  role: "user" | "model";
  inputMode: "voice" | "text";
  finalText: string;
  interimText: string;
  finished: boolean;
  interrupted?: boolean;
  timestamp: Date;
}

export interface UsageStats {
  inputTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface SessionInfo {
  interactionId: string;
  model: string;
  voice: string;
  language: string;
  thinkingLevel: ThinkingLevel;
  transport: TransportMode;
  bufferDelayMs: number;
  micAvailable: boolean;
  reconnectCount: number;
}

export interface AgentCallbacks {
  onPhaseChange: (phase: ConnectionPhase, detail: string) => void;
  onStatusChange: (status: string) => void;
  onMessagesChange: (messages: readonly ChatMessage[]) => void;
  onSessionInfo: (info: SessionInfo | null) => void;
  onUsageChange: (usage: UsageStats) => void;
  onAudioLevels: (levels: { input: number; output: number }) => void;
  onAudioCacheStats: (stats: AudioCacheStats) => void;
  onWarning: (message: string | null) => void;
  onError: (message: string) => void;
}

interface UsagePayload {
  total_input_tokens?: number;
  input_tokens?: number;
  total_cached_tokens?: number;
  cached_tokens?: number;
  total_output_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
}

interface LiveWireEvent {
  event_type?: string;
  transcript_id?: string;
  source?: string;
  transcription_type?: string;
  text?: string;
  delta?: { text?: string };
  mime_type?: string;
  data?: string;
  status?: string;
  usage?: UsagePayload;
  error?: { code?: string; message?: string };
  message?: string;
}

type LiveSession = InteractionWebRTCConnection | InteractionWebSocketConnection;

function appendTranscriptSegment(existing: string, incoming: string): string {
  if (!existing) return incoming.trimStart();
  if (!incoming) return existing;
  const needsSpace =
    !/\s$/.test(existing) &&
    !/^\s/.test(incoming) &&
    !/^[,.;:!?'"\])]/.test(incoming);
  return needsSpace ? `${existing} ${incoming}` : `${existing}${incoming}`;
}

function computeRmsLevel(
  analyser: AnalyserNode,
  buffer: Uint8Array<ArrayBuffer>,
): number {
  analyser.getByteTimeDomainData(buffer);
  let sumSq = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    const centered = (buffer[i] - 128) / 128;
    sumSq += centered * centered;
  }
  return Math.min(1, Math.sqrt(sumSq / buffer.length) * 3.2);
}

export class VoiceAgentClient {
  private readonly callbacks: AgentCallbacks;
  private readonly bufferedPlayer: BufferedAudioPlayer;

  private clientAi: GoogleGenAI | null = null;
  private session: LiveSession | null = null;
  private webrtcTransport: InteractionWebRTCTransport | null = null;
  private micCapture: MicPcmCapture | null = null;
  private mediaStream: MediaStream | null = null;
  private audioElement: HTMLAudioElement | null = null;

  private audioContext: AudioContext | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private remoteAnalyser: AnalyserNode | null = null;
  private remoteStreamBound: MediaStream | null = null;
  private meterRafId: number | null = null;

  private interactionId = "";
  private activeTransport: TransportMode = "websocket";
  private sessionInfo: SessionInfo | null = null;
  private isMuted = false;
  private isClosing = false;
  private usage: UsageStats = {};

  private messages: ChatMessage[] = [];
  private activeStreams = new Map<string, string>();
  private nextId = 1;

  constructor(callbacks: AgentCallbacks) {
    this.callbacks = callbacks;
    this.bufferedPlayer = new BufferedAudioPlayer({
      bufferDelayMs: 2000,
      onStats: (stats) => this.callbacks.onAudioCacheStats(stats),
    });
  }

  get connected(): boolean {
    return this.session !== null && !this.isClosing;
  }

  get muted(): boolean {
    return this.isMuted;
  }

  get micAvailable(): boolean {
    return Boolean(this.sessionInfo?.micAvailable);
  }

  async connect(
    options: CreateSessionRequest & {
      audioElement: HTMLAudioElement;
      bufferDelayMs?: number;
      startMuted?: boolean;
    },
  ): Promise<void> {
    if (this.session) {
      await this.disconnect();
    }

    const transport: TransportMode =
      options.transport === "webrtc" ? "webrtc" : "websocket";
    const bufferDelayMs =
      transport === "websocket"
        ? Math.max(0, options.bufferDelayMs ?? 2000)
        : 0;

    this.activeTransport = transport;
    this.bufferedPlayer.setBufferDelayMs(bufferDelayMs);
    if (transport === "websocket") {
      // Unlock Web Audio playback within the user click/submit gesture.
      this.bufferedPlayer.ensureContext();
    }

    this.isClosing = false;
    this.isMuted = Boolean(options.startMuted);
    this.usage = {};
    this.audioElement = options.audioElement;
    this.callbacks.onWarning(null);
    this.callbacks.onUsageChange(this.usage);
    this.callbacks.onPhaseChange("connecting", "Creating live interaction...");

    const response = await fetch("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        voice: options.voice,
        language: options.language,
        thinkingLevel: options.thinkingLevel,
        systemInstruction: options.systemInstruction,
        transport,
      } satisfies CreateSessionRequest),
    });

    const data = (await response.json()) as Partial<CreateSessionResponse> & {
      error?: string;
    };
    if (!response.ok || !data.interactionId || !data.authToken) {
      const msg =
        data.error || `Session endpoint returned HTTP ${response.status}.`;
      this.callbacks.onPhaseChange("offline", "Failed to start session");
      throw new Error(msg);
    }

    this.interactionId = data.interactionId;
    this.callbacks.onPhaseChange("connecting", "Requesting microphone...");

    let micAvailable = false;
    try {
      if (navigator.mediaDevices?.getUserMedia) {
        this.mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
        micAvailable = this.mediaStream.getAudioTracks().length > 0;
      }
    } catch (error) {
      this.mediaStream = null;
      const reason = error instanceof Error ? error.message : String(error);
      this.callbacks.onWarning(
        `Microphone unavailable (${reason}). Connected in listen + text-input mode.`,
      );
    }

    if (!micAvailable && !navigator.mediaDevices?.getUserMedia) {
      this.callbacks.onWarning(
        "Browser microphone API is unavailable in this context. Connected in listen + text-input mode.",
      );
    }

    this.sessionInfo = {
      interactionId: data.interactionId,
      model: data.model ?? "gemini-live-1",
      voice: data.voice ?? "Fola",
      language: data.language ?? "en-US",
      thinkingLevel: data.thinkingLevel ?? "minimal",
      transport,
      bufferDelayMs,
      micAvailable,
      reconnectCount: 0,
    };
    this.callbacks.onSessionInfo(this.sessionInfo);

    this.callbacks.onPhaseChange(
      "connecting",
      transport === "websocket"
        ? "Connecting WebSocket (PCM cache mode)..."
        : "Connecting WebRTC stream...",
    );

    this.clientAi = new GoogleGenAI({
      apiKey: data.authToken,
      apiVersion: "v1beta",
    });

    try {
      await this.establishTransportLeg();
      if (transport === "websocket" && this.mediaStream && micAvailable) {
        this.micCapture = new MicPcmCapture();
        await this.micCapture.start(
          this.mediaStream,
          (pcmB64) => {
            if (!this.session || this.isClosing || this.isMuted) return;
            void this.session
              .send({
                event_type: "input.audio.append",
                data: pcmB64,
              })
              .catch(() => {});
          },
          this.isMuted,
        );
      }
    } catch (error) {
      this.releaseMediaAndAudio();
      this.sessionInfo = null;
      this.callbacks.onSessionInfo(null);
      this.callbacks.onPhaseChange("offline", "Connection failed");
      throw error;
    }

    this.startAudioMetering();
    const readyLabel =
      transport === "websocket"
        ? bufferDelayMs > 0
          ? `Ready (${(bufferDelayMs / 1000).toFixed(1)}s audio cache)`
          : "Ready (WebSocket PCM)"
        : micAvailable
          ? "Live WebRTC voice & text ready"
          : "Connected (text input + WebRTC voice output)";
    this.callbacks.onPhaseChange("connected", readyLabel);
    this.callbacks.onStatusChange("idle");

    void this.runReceiveLoop();
  }

  setMuted(muted: boolean): boolean {
    this.isMuted = muted;
    if (this.activeTransport === "webrtc" && this.webrtcTransport) {
      this.webrtcTransport.setAudioEnabled(!muted);
    } else if (this.activeTransport === "websocket") {
      this.micCapture?.setPaused(muted);
      if (muted && this.session && !this.isClosing) {
        void this.session
          .send({ event_type: "input.audio.stop" })
          .catch(() => {});
      }
    }
    return this.isMuted;
  }

  async sendText(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (!this.session || this.isClosing) {
      throw new Error("Start a live session before sending a message.");
    }

    await this.session.send(trimmed);

    this.messages.push({
      id: `msg-${this.nextId++}`,
      role: "user",
      inputMode: "text",
      finalText: trimmed,
      interimText: "",
      finished: true,
      timestamp: new Date(),
    });
    this.callbacks.onMessagesChange([...this.messages]);
  }

  clearMessages(): void {
    this.messages = [];
    this.activeStreams.clear();
    this.callbacks.onMessagesChange([]);
  }

  async disconnect(): Promise<void> {
    if (this.isClosing) return;
    this.isClosing = true;

    const currentSession = this.session;
    this.session = null;
    this.webrtcTransport = null;

    try {
      if (currentSession) {
        await currentSession.complete();
      }
    } catch {
      // Ignore transport errors when tearing down.
    } finally {
      this.releaseMediaAndAudio();
      this.activeStreams.clear();
      this.sessionInfo = null;
      this.callbacks.onSessionInfo(null);
      this.callbacks.onAudioLevels({ input: 0, output: 0 });
      this.callbacks.onStatusChange("disconnected");
      this.callbacks.onPhaseChange("offline", "Disconnected");
    }
  }

  private async establishTransportLeg(): Promise<void> {
    if (!this.clientAi) {
      throw new Error("Missing client for Live session.");
    }

    if (this.activeTransport === "websocket") {
      this.webrtcTransport = null;
      this.session = await this.clientAi.interactions.connect(
        this.interactionId,
        { transport: "websocket", api_version: "v1beta" },
        { timeout_ms: 30_000 },
      );
      return;
    }

    if (!this.audioElement) {
      throw new Error("Missing audio output element for WebRTC.");
    }

    const transport = new InteractionWebRTCTransport({
      mediaStream: this.mediaStream,
      audioElement: this.audioElement,
    });

    const session = await this.clientAi.interactions.connect(
      this.interactionId,
      { transport, api_version: "v1beta" },
      { timeout_ms: 30_000 },
    );

    if (this.isMuted && this.mediaStream) {
      session.transport.setAudioEnabled(false);
    }

    this.webrtcTransport = transport;
    this.session = session;
  }

  private async runReceiveLoop(): Promise<void> {
    while (!this.isClosing && this.session) {
      const currentSession = this.session;
      let shouldReconnect = false;
      let terminalReached = false;

      try {
        for await (const rawEvent of currentSession.receive()) {
          if (this.isClosing) break;
          const event = rawEvent as unknown as LiveWireEvent;
          const outcome = this.handleWireEvent(event);
          if (outcome === "reconnect") {
            shouldReconnect = true;
            break;
          }
          if (outcome === "terminal") {
            terminalReached = true;
            break;
          }
        }
      } catch (error) {
        if (this.isClosing) break;
        const message = error instanceof Error ? error.message : String(error);
        this.callbacks.onError(message);
        break;
      }

      if (this.isClosing || terminalReached) {
        break;
      }

      if (shouldReconnect) {
        this.callbacks.onPhaseChange("reconnecting", "Reconnecting stream...");
        try {
          currentSession.detach();
          this.session = null;
          await this.establishTransportLeg();
          if (this.sessionInfo) {
            this.sessionInfo = {
              ...this.sessionInfo,
              reconnectCount: this.sessionInfo.reconnectCount + 1,
            };
            this.callbacks.onSessionInfo(this.sessionInfo);
          }
          this.callbacks.onPhaseChange("connected", "Reconnected");
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.callbacks.onError(`Reconnect failed: ${message}`);
          break;
        }
      } else {
        break;
      }
    }

    if (!this.isClosing && this.session) {
      await this.disconnect();
    }
  }

  private updateUsage(u?: UsagePayload): void {
    if (!u) return;
    this.usage = {
      inputTokens:
        u.total_input_tokens ?? u.input_tokens ?? this.usage.inputTokens,
      cachedTokens:
        u.total_cached_tokens ?? u.cached_tokens ?? this.usage.cachedTokens,
      outputTokens:
        u.total_output_tokens ?? u.output_tokens ?? this.usage.outputTokens,
      totalTokens: u.total_tokens ?? this.usage.totalTokens,
    };
    this.callbacks.onUsageChange({ ...this.usage });
  }

  private handleWireEvent(
    event: LiveWireEvent,
  ): "continue" | "reconnect" | "terminal" {
    switch (event.event_type) {
      case "output.audio.start": {
        if (this.activeTransport === "websocket") {
          this.bufferedPlayer.handleStreamStart(event.mime_type);
        }
        return "continue";
      }

      case "output.audio.append": {
        if (this.activeTransport === "websocket" && event.data) {
          this.bufferedPlayer.enqueueBase64Chunk(event.data);
        }
        return "continue";
      }

      case "output.audio.stop": {
        if (this.activeTransport === "websocket") {
          this.bufferedPlayer.handleStreamStop();
        }
        return "continue";
      }

      case "output.transcript.start": {
        const source = event.source === "user" ? "user" : "model";
        const transcriptId = event.transcript_id || `${source}-${this.nextId}`;
        if (!this.activeStreams.has(transcriptId)) {
          const id = `msg-${this.nextId++}`;
          this.activeStreams.set(transcriptId, id);
          this.messages.push({
            id,
            role: source,
            inputMode: "voice",
            finalText: "",
            interimText: "",
            finished: false,
            timestamp: new Date(),
          });
          this.callbacks.onMessagesChange([...this.messages]);
        }
        return "continue";
      }

      case "output.transcript.delta": {
        const text =
          typeof event.text === "string"
            ? event.text
            : typeof event.delta?.text === "string"
              ? event.delta.text
              : "";
        if (!text) return "continue";

        const source = event.source === "user" ? "user" : "model";
        const transcriptId = event.transcript_id || `stream-${source}`;

        let msgId = this.activeStreams.get(transcriptId);
        let msg = msgId
          ? this.messages.find((item) => item.id === msgId)
          : undefined;

        if (!msg) {
          msgId = `msg-${this.nextId++}`;
          this.activeStreams.set(transcriptId, msgId);
          msg = {
            id: msgId,
            role: source,
            inputMode: "voice",
            finalText: "",
            interimText: "",
            finished: false,
            timestamp: new Date(),
          };
          this.messages.push(msg);
        }

        if (event.transcription_type === "interim") {
          msg.interimText = text.trim();
        } else {
          msg.interimText = "";
          msg.finalText = appendTranscriptSegment(msg.finalText, text);
        }
        this.callbacks.onMessagesChange([...this.messages]);
        return "continue";
      }

      case "output.transcript.stop": {
        const transcriptId = event.transcript_id;
        if (!transcriptId) return "continue";
        const msgId = this.activeStreams.get(transcriptId);
        if (msgId) {
          const idx = this.messages.findIndex((item) => item.id === msgId);
          if (idx !== -1) {
            const msg = this.messages[idx];
            if (!msg.finalText.trim() && !msg.interimText.trim()) {
              this.messages.splice(idx, 1);
            } else {
              msg.interimText = "";
              msg.finished = true;
            }
            this.callbacks.onMessagesChange([...this.messages]);
          }
          this.activeStreams.delete(transcriptId);
        }
        return "continue";
      }

      case "output.interrupted": {
        if (this.activeTransport === "websocket") {
          this.bufferedPlayer.interrupt();
        }
        let changed = false;
        for (const msg of this.messages) {
          if (msg.role === "model" && !msg.finished) {
            msg.interimText = "";
            msg.finished = true;
            msg.interrupted = true;
            changed = true;
          }
        }
        if (changed) {
          this.callbacks.onMessagesChange([...this.messages]);
        }
        return "continue";
      }

      case "interaction.status_update": {
        if (event.status) {
          this.callbacks.onStatusChange(event.status);
          if (event.status === "idle" && this.activeTransport === "websocket") {
            this.bufferedPlayer.handleStreamStop();
          }
        }
        this.updateUsage(event.usage);
        return "continue";
      }

      case "usage_update": {
        this.updateUsage(event.usage);
        return "continue";
      }

      case "interaction.requires_reconnection":
        return "reconnect";

      case "interaction.completed":
      case "interaction.cancelled":
        this.updateUsage(event.usage);
        return "terminal";

      case "error": {
        const message =
          event.error?.message ||
          event.message ||
          "Gemini Live server reported an error.";
        this.callbacks.onError(message);
        return "continue";
      }

      default:
        return "continue";
    }
  }

  private startAudioMetering(): void {
    const AudioCtx = window.AudioContext;
    if (!AudioCtx) return;

    if (this.activeTransport === "webrtc") {
      try {
        this.audioContext = new AudioCtx();
        if (this.audioContext.state === "suspended") {
          void this.audioContext.resume();
        }

        if (this.mediaStream && this.mediaStream.getAudioTracks().length > 0) {
          const micSource = this.audioContext.createMediaStreamSource(
            this.mediaStream,
          );
          this.micAnalyser = this.audioContext.createAnalyser();
          this.micAnalyser.fftSize = 256;
          micSource.connect(this.micAnalyser);
        }
      } catch {
        // Non-critical if Web Audio metering fails.
      }
    }

    const micBuffer = new Uint8Array(new ArrayBuffer(256));
    const remoteBuffer = new Uint8Array(new ArrayBuffer(256));

    const tick = () => {
      if (this.isClosing) return;

      if (this.activeTransport === "websocket") {
        const input = this.micCapture ? this.micCapture.getInputLevel() : 0;
        const output = this.bufferedPlayer.getOutputLevel();
        this.callbacks.onAudioLevels({ input, output });
        this.meterRafId = window.requestAnimationFrame(tick);
        return;
      }

      const remoteStream = this.webrtcTransport?.remoteMediaStream;
      if (
        this.audioContext &&
        remoteStream &&
        remoteStream !== this.remoteStreamBound &&
        remoteStream.getAudioTracks().length > 0
      ) {
        this.remoteStreamBound = remoteStream;
        const remoteSource =
          this.audioContext.createMediaStreamSource(remoteStream);
        this.remoteAnalyser = this.audioContext.createAnalyser();
        this.remoteAnalyser.fftSize = 256;
        remoteSource.connect(this.remoteAnalyser);
      }

      const input =
        this.micAnalyser && !this.isMuted
          ? computeRmsLevel(this.micAnalyser, micBuffer)
          : 0;
      const output = this.remoteAnalyser
        ? computeRmsLevel(this.remoteAnalyser, remoteBuffer)
        : 0;

      this.callbacks.onAudioLevels({ input, output });
      this.meterRafId = window.requestAnimationFrame(tick);
    };

    this.meterRafId = window.requestAnimationFrame(tick);
  }

  private releaseMediaAndAudio(): void {
    if (this.meterRafId !== null) {
      window.cancelAnimationFrame(this.meterRafId);
      this.meterRafId = null;
    }

    if (this.micCapture) {
      this.micCapture.stop();
      this.micCapture = null;
    }
    this.bufferedPlayer.interrupt();

    this.micAnalyser = null;
    this.remoteAnalyser = null;
    this.remoteStreamBound = null;

    if (this.audioContext) {
      void this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }

    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        track.stop();
      }
      this.mediaStream = null;
    }

    if (this.audioElement) {
      this.audioElement.srcObject = null;
    }
  }
}
