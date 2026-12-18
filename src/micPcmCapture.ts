const WORKLET_CODE = `
class Pcm16kCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunkSamples = 640; // 40 ms at 16 kHz
    this.out = new Int16Array(this.chunkSamples);
    this.outIndex = 0;
    this.phase = 0;
    this.prevSample = 0;
    this.hasPrev = false;
  }

  pushSample(value) {
    const clamped = Math.max(-1, Math.min(1, value));
    this.out[this.outIndex++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    if (this.outIndex === this.chunkSamples) {
      const copy = this.out.slice();
      this.port.postMessage(copy.buffer, [copy.buffer]);
      this.outIndex = 0;
    }
  }

  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch || ch.length === 0) return true;

    const step = sampleRate / 16000;
    if (Math.abs(step - 1) < 0.001) {
      for (let i = 0; i < ch.length; i += 1) {
        this.pushSample(ch[i]);
      }
      return true;
    }

    while (this.phase < ch.length - 1) {
      const idx = Math.floor(this.phase);
      const frac = this.phase - idx;
      const s0 = idx < 0 ? (this.hasPrev ? this.prevSample : ch[0]) : ch[idx];
      const s1 = ch[idx + 1];
      this.pushSample(s0 + (s1 - s0) * frac);
      this.phase += step;
    }

    this.phase -= ch.length;
    this.prevSample = ch[ch.length - 1];
    this.hasPrev = true;
    return true;
  }
}

registerProcessor("pcm-16k-capture", Pcm16kCaptureProcessor);
`;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const sliceSize = 0x8000;
  for (let i = 0; i < bytes.length; i += sliceSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + sliceSize));
  }
  return btoa(binary);
}

export class MicPcmCapture {
  private audioContext: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private analyser: AnalyserNode | null = null;
  private silentSink: GainNode | null = null;
  private analyserBuffer = new Uint8Array(new ArrayBuffer(256));
  private paused = false;

  async start(
    stream: MediaStream,
    onPcm16kBase64: (b64: string) => void,
    startPaused = false,
  ): Promise<void> {
    this.paused = startPaused;
    this.audioContext = new AudioContext();
    if (this.audioContext.state === "suspended") {
      await this.audioContext.resume();
    }

    const blobUrl = URL.createObjectURL(
      new Blob([WORKLET_CODE], { type: "application/javascript" }),
    );
    try {
      await this.audioContext.audioWorklet.addModule(blobUrl);
    } finally {
      URL.revokeObjectURL(blobUrl);
    }

    this.sourceNode = this.audioContext.createMediaStreamSource(stream);
    this.analyser = this.audioContext.createAnalyser();
    this.analyser.fftSize = 256;

    this.workletNode = new AudioWorkletNode(this.audioContext, "pcm-16k-capture");
    this.workletNode.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      if (this.paused) return;
      onPcm16kBase64(bytesToBase64(new Uint8Array(event.data)));
    };

    // Route through a zero-gain sink so Chromium continues scheduling the worklet without echoing mic locally.
    this.silentSink = this.audioContext.createGain();
    this.silentSink.gain.value = 0;

    this.sourceNode.connect(this.analyser);
    this.analyser.connect(this.workletNode);
    this.workletNode.connect(this.silentSink);
    this.silentSink.connect(this.audioContext.destination);
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  getInputLevel(): number {
    if (!this.analyser || this.paused) return 0;
    this.analyser.getByteTimeDomainData(this.analyserBuffer);
    let sumSq = 0;
    for (let i = 0; i < this.analyserBuffer.length; i += 1) {
      const centered = (this.analyserBuffer[i] - 128) / 128;
      sumSq += centered * centered;
    }
    return Math.min(1, Math.sqrt(sumSq / this.analyserBuffer.length) * 3.2);
  }

  stop(): void {
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      this.workletNode.disconnect();
      this.workletNode = null;
    }
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.analyser) {
      this.analyser.disconnect();
      this.analyser = null;
    }
    if (this.silentSink) {
      this.silentSink.disconnect();
      this.silentSink = null;
    }
    if (this.audioContext) {
      void this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
  }
}
