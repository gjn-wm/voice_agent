export type AudioCachePhase = "idle" | "buffering" | "playing";

export interface AudioCacheStats {
  phase: AudioCachePhase;
  holdElapsedMs: number;
  holdTargetMs: number;
  bufferedAudioMs: number;
  cachedBytes: number;
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function isTinyAllZeroLeadingChunk(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return true;
  if (bytes.byteLength > 4) return false;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function pcm16LeToFloat32(bytes: Uint8Array): Float32Array<ArrayBuffer> {
  const sampleCount = bytes.byteLength >> 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = new Float32Array(new ArrayBuffer(sampleCount * 4));
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = view.getInt16(i * 2, true) / 32768;
  }
  return samples;
}

function parseSampleRate(mimeType?: string): number {
  if (!mimeType) return 24000;
  const match = /rate=(\d+)/i.exec(mimeType);
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed >= 8000 && parsed <= 96000) {
      return parsed;
    }
  }
  return 24000;
}

/**
 * Buffers incoming 24 kHz 16-bit LE mono PCM audio for `bufferDelayMs` (default 2000 ms)
 * before playing seamlessly via Web Audio API, and clears immediately on barge-in.
 */
export class BufferedAudioPlayer {
  private readonly sampleRateDefault = 24000;
  private readonly onStats: (stats: AudioCacheStats) => void;

  private audioContext: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private analyserBuffer = new Uint8Array(new ArrayBuffer(256));

  private bufferDelayMs = 2000;
  private phase: AudioCachePhase = "idle";
  private streamSampleRate = this.sampleRateDefault;
  private streamEnded = true;
  private hasSeenNonZeroInTurn = false;

  private pendingChunks: Float32Array<ArrayBuffer>[] = [];
  private bufferedSamples = 0;
  private cachedBytes = 0;
  private bufferingStartedAt = 0;
  private holdTimerId: number | null = null;
  private statsTimerId: number | null = null;

  private nextPlayTime = 0;
  private activeSources = new Set<AudioBufferSourceNode>();

  constructor(options: {
    bufferDelayMs?: number;
    onStats: (stats: AudioCacheStats) => void;
  }) {
    this.bufferDelayMs = Math.max(0, options.bufferDelayMs ?? 2000);
    this.onStats = options.onStats;
  }

  setBufferDelayMs(ms: number): void {
    this.bufferDelayMs = Math.max(0, ms);
  }

  ensureContext(): AudioContext {
    if (!this.audioContext) {
      this.audioContext = new AudioContext();
      this.gainNode = this.audioContext.createGain();
      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 256;
      this.gainNode.connect(this.analyser);
      this.analyser.connect(this.audioContext.destination);
    }
    if (this.audioContext.state === "suspended") {
      void this.audioContext.resume();
    }
    return this.audioContext;
  }

  getOutputLevel(): number {
    if (!this.analyser || this.phase !== "playing") {
      return 0;
    }
    this.analyser.getByteTimeDomainData(this.analyserBuffer);
    let sumSq = 0;
    for (let i = 0; i < this.analyserBuffer.length; i += 1) {
      const centered = (this.analyserBuffer[i] - 128) / 128;
      sumSq += centered * centered;
    }
    return Math.min(1, Math.sqrt(sumSq / this.analyserBuffer.length) * 3.2);
  }

  handleStreamStart(mimeType?: string): void {
    this.streamSampleRate = parseSampleRate(mimeType);
    this.streamEnded = false;
    this.hasSeenNonZeroInTurn = false;
    if (this.phase === "idle") {
      this.beginBufferingPhase();
    }
  }

  enqueueBase64Chunk(base64Data: string): void {
    const bytes = decodeBase64(base64Data);
    if (!this.hasSeenNonZeroInTurn && isTinyAllZeroLeadingChunk(bytes)) {
      return;
    }
    if (bytes.byteLength < 2) {
      return;
    }
    this.hasSeenNonZeroInTurn = true;
    const samples = pcm16LeToFloat32(bytes);
    if (samples.length === 0) return;

    this.cachedBytes += bytes.byteLength;
    this.bufferedSamples += samples.length;

    if (this.phase === "idle") {
      this.streamEnded = false;
      this.beginBufferingPhase();
    }

    if (this.phase === "buffering") {
      this.pendingChunks.push(samples);
      this.emitStats();
      return;
    }

    // Already in "playing": schedule seamlessly after buffered queue.
    this.pendingChunks.push(samples);
    this.drainPendingToAudio();
    this.emitStats();
  }

  handleStreamStop(): void {
    this.streamEnded = true;
    this.maybeReturnToIdle();
  }

  interrupt(): void {
    this.clearTimers();
    this.pendingChunks = [];
    this.bufferedSamples = 0;
    this.cachedBytes = 0;
    this.streamEnded = true;
    this.hasSeenNonZeroInTurn = false;
    this.nextPlayTime = 0;

    for (const source of this.activeSources) {
      try {
        source.onended = null;
        source.stop();
        source.disconnect();
      } catch {
        // Ignore already-stopped source nodes.
      }
    }
    this.activeSources.clear();
    this.phase = "idle";
    this.emitStats();
  }

  dispose(): void {
    this.interrupt();
    if (this.audioContext) {
      void this.audioContext.close().catch(() => {});
      this.audioContext = null;
      this.gainNode = null;
      this.analyser = null;
    }
  }

  private beginBufferingPhase(): void {
    this.clearTimers();
    this.phase = "buffering";
    this.bufferingStartedAt = performance.now();
    this.cachedBytes = 0;
    this.bufferedSamples = 0;
    this.pendingChunks = [];

    if (this.bufferDelayMs <= 0) {
      this.startPlaybackPhase();
      return;
    }

    this.holdTimerId = window.setTimeout(() => {
      this.holdTimerId = null;
      this.startPlaybackPhase();
    }, this.bufferDelayMs);

    this.statsTimerId = window.setInterval(() => {
      this.emitStats();
    }, 80);

    this.emitStats();
  }

  private startPlaybackPhase(): void {
    this.clearTimers();
    if (this.phase !== "buffering") return;

    if (this.pendingChunks.length === 0 && this.streamEnded) {
      this.phase = "idle";
      this.emitStats();
      return;
    }

    this.phase = "playing";
    const ctx = this.ensureContext();
    this.nextPlayTime = ctx.currentTime + 0.02;
    this.drainPendingToAudio();
    if ((this.phase as AudioCachePhase) === "playing") {
      this.statsTimerId = window.setInterval(() => {
        this.emitStats();
      }, 100);
    }
    this.emitStats();
  }

  private drainPendingToAudio(): void {
    if (this.pendingChunks.length === 0) return;

    const ctx = this.ensureContext();
    if (!this.gainNode) return;

    // Combine all queued chunks into one contiguous AudioBuffer to prevent boundary clicks.
    let totalSamples = 0;
    for (const chunk of this.pendingChunks) {
      totalSamples += chunk.length;
    }
    if (totalSamples === 0) return;

    const audioBuffer = ctx.createBuffer(1, totalSamples, this.streamSampleRate);
    const channelData = audioBuffer.getChannelData(0);
    let offset = 0;
    for (const chunk of this.pendingChunks) {
      channelData.set(chunk, offset);
      offset += chunk.length;
    }
    this.pendingChunks = [];
    this.bufferedSamples = 0;

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.gainNode);

    const startAt = Math.max(ctx.currentTime + 0.015, this.nextPlayTime);
    this.nextPlayTime = startAt + audioBuffer.duration;

    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
      source.disconnect();
      this.maybeReturnToIdle();
    };
    source.start(startAt);
  }

  private maybeReturnToIdle(): void {
    if (
      this.phase === "playing" &&
      this.streamEnded &&
      this.pendingChunks.length === 0 &&
      this.activeSources.size === 0
    ) {
      this.clearTimers();
      this.phase = "idle";
      this.cachedBytes = 0;
      this.nextPlayTime = 0;
      this.emitStats();
    }
  }

  private clearTimers(): void {
    if (this.holdTimerId !== null) {
      window.clearTimeout(this.holdTimerId);
      this.holdTimerId = null;
    }
    if (this.statsTimerId !== null) {
      window.clearInterval(this.statsTimerId);
      this.statsTimerId = null;
    }
  }

  private emitStats(): void {
    const holdElapsedMs =
      this.phase === "buffering"
        ? Math.min(this.bufferDelayMs, performance.now() - this.bufferingStartedAt)
        : this.phase === "playing"
          ? this.bufferDelayMs
          : 0;
    const queuedSamplesMs = (this.bufferedSamples / this.streamSampleRate) * 1000;
    const scheduledAheadMs =
      this.phase === "playing" && this.audioContext && this.nextPlayTime > 0
        ? Math.max(0, (this.nextPlayTime - this.audioContext.currentTime) * 1000)
        : 0;

    this.onStats({
      phase: this.phase,
      holdElapsedMs,
      holdTargetMs: this.bufferDelayMs,
      bufferedAudioMs: queuedSamplesMs + scheduledAheadMs,
      cachedBytes: this.cachedBytes,
    });
  }
}
