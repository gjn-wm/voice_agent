import {
  DEFAULT_SYSTEM_INSTRUCTION,
  PRESET_VOICES,
  type ThinkingLevel,
  type TransportMode,
} from "../shared/config.js";
import type { AudioCacheStats } from "./bufferedAudioPlayer.js";
import { VoiceAgentClient, type ChatMessage } from "./voiceAgentClient.js";

const apiKeyBadge = document.getElementById("api-key-badge") as HTMLSpanElement;
const connectionStatus = document.getElementById("connection-status") as HTMLSpanElement;
const voiceOrb = document.getElementById("voice-orb") as HTMLDivElement;
const turnState = document.getElementById("turn-state") as HTMLParagraphElement;
const micMeter = document.getElementById("mic-meter") as HTMLProgressElement;
const agentMeter = document.getElementById("agent-meter") as HTMLProgressElement;
const cacheRow = document.getElementById("cache-row") as HTMLDivElement;
const cacheMeter = document.getElementById("cache-meter") as HTMLProgressElement;
const cacheStatus = document.getElementById("cache-status") as HTMLParagraphElement;
const connectBtn = document.getElementById("connect-btn") as HTMLButtonElement;
const muteBtn = document.getElementById("mute-btn") as HTMLButtonElement;
const clearBtn = document.getElementById("clear-btn") as HTMLButtonElement;
const transportSelect = document.getElementById("transport-select") as HTMLSelectElement;
const bufferSelect = document.getElementById("buffer-select") as HTMLSelectElement;
const voiceSelect = document.getElementById("voice-select") as HTMLSelectElement;
const languageInput = document.getElementById("language-input") as HTMLInputElement;
const thinkingSelect = document.getElementById("thinking-select") as HTMLSelectElement;
const personaInput = document.getElementById("persona-input") as HTMLTextAreaElement;
const sessionMeta = document.getElementById("session-meta") as HTMLDListElement;
const metaId = document.getElementById("meta-id") as HTMLElement;
const metaTokens = document.getElementById("meta-tokens") as HTMLElement;
const alertBanner = document.getElementById("alert-banner") as HTMLDivElement;
const warningBanner = document.getElementById("warning-banner") as HTMLDivElement;
const transcriptList = document.getElementById("transcript-list") as HTMLOListElement;
const textForm = document.getElementById("text-form") as HTMLFormElement;
const textInput = document.getElementById("text-input") as HTMLTextAreaElement;
const sendBtn = document.getElementById("send-btn") as HTMLButtonElement;
const remoteAudio = document.getElementById("remote-audio") as HTMLAudioElement;

for (const voice of PRESET_VOICES) {
  const opt = document.createElement("option");
  opt.value = voice.id;
  opt.textContent = voice.label;
  voiceSelect.append(opt);
}
personaInput.value = DEFAULT_SYSTEM_INSTRUCTION;

function showError(message: string | null): void {
  if (!message) {
    alertBanner.hidden = true;
    alertBanner.textContent = "";
    return;
  }
  alertBanner.hidden = false;
  alertBanner.textContent = message;
}

function showWarning(message: string | null): void {
  if (!message) {
    warningBanner.hidden = true;
    warningBanner.textContent = "";
    return;
  }
  warningBanner.hidden = false;
  warningBanner.textContent = message;
}

function syncCacheControlState(sessionActive: boolean): void {
  const isWebRtc = transportSelect.value === "webrtc";
  transportSelect.disabled = sessionActive;
  bufferSelect.disabled = sessionActive || isWebRtc;
  voiceSelect.disabled = sessionActive;
  languageInput.disabled = sessionActive;
  thinkingSelect.disabled = sessionActive;
  personaInput.disabled = sessionActive;

  cacheRow.hidden = isWebRtc;
  if (isWebRtc) {
    cacheStatus.textContent = "Live WebRTC mode (0s client audio cache)";
  } else if (!sessionActive) {
    const secs = (Number(bufferSelect.value) / 1000).toFixed(1);
    cacheStatus.textContent = `Audio cache: waiting (${secs}s store before play)`;
    cacheMeter.value = 0;
  }
}

function formatStatusLabel(status: string): string {
  switch (status) {
    case "in_progress":
      return "Agent speaking / thinking…";
    case "idle":
      return "Listening (talk or type)";
    case "requires_action":
      return "Processing action…";
    case "completed":
      return "Session completed";
    case "failed":
      return "Session failed";
    case "cancelled":
      return "Session cancelled";
    case "disconnected":
      return "Ready to connect";
    default:
      return status;
  }
}

function renderAudioCacheStats(stats: AudioCacheStats): void {
  if (transportSelect.value === "webrtc") return;

  const targetSec = (stats.holdTargetMs / 1000).toFixed(1);
  const elapsedSec = (stats.holdElapsedMs / 1000).toFixed(1);
  const kb = (stats.cachedBytes / 1024).toFixed(1);

  if (stats.phase === "buffering") {
    const ratio =
      stats.holdTargetMs > 0
        ? Math.min(1, stats.holdElapsedMs / stats.holdTargetMs)
        : 1;
    cacheMeter.value = ratio;
    cacheStatus.textContent = `Storing audio: ${elapsedSec}s / ${targetSec}s (${kb} KB cached)`;
  } else if (stats.phase === "playing") {
    const queuedSec = (stats.bufferedAudioMs / 1000).toFixed(1);
    cacheMeter.value = 1;
    cacheStatus.textContent = `Playing cached audio (${queuedSec}s queued, ${kb} KB)`;
  } else {
    cacheMeter.value = 0;
    cacheStatus.textContent = `Audio cache: ready (${targetSec}s store before play)`;
  }
}

function renderMessages(messages: readonly ChatMessage[]): void {
  transcriptList.replaceChildren();

  if (messages.length === 0) {
    const empty = document.createElement("li");
    empty.className = "empty-state";
    const strong = document.createElement("strong");
    strong.textContent = "Start Voice Session";
    empty.append(
      document.createTextNode("Click "),
      strong,
      document.createTextNode(
        " to talk by microphone, or type a message below — incoming voice audio is cached for 2 seconds before playing.",
      ),
    );
    transcriptList.append(empty);
    return;
  }

  for (const msg of messages) {
    const item = document.createElement("li");
    item.className = `msg ${msg.role === "user" ? "msg-user" : "msg-model"}`;

    const meta = document.createElement("div");
    meta.className = "msg-meta";
    const speaker = msg.role === "user" ? "You" : "Agent";
    const channel =
      msg.role === "user"
        ? msg.inputMode === "text"
          ? "Typed"
          : "Voice"
        : "Voice";
    meta.textContent = `${speaker} · ${channel}`;
    if (msg.interrupted) {
      meta.textContent += " · Interrupted";
    }

    const body = document.createElement("p");
    body.className = "msg-body";
    if (msg.finalText) {
      body.append(document.createTextNode(msg.finalText));
    }
    if (msg.interimText) {
      if (msg.finalText) {
        body.append(document.createTextNode(" "));
      }
      const interim = document.createElement("span");
      interim.className = "msg-interim";
      interim.textContent = msg.interimText;
      body.append(interim);
    }

    item.append(meta, body);
    transcriptList.append(item);
  }

  transcriptList.scrollTop = transcriptList.scrollHeight;
}

const agent = new VoiceAgentClient({
  onPhaseChange: (phase, detail) => {
    connectionStatus.className = "badge";
    if (phase === "connected") {
      connectionStatus.classList.add("badge-connected");
      connectionStatus.textContent = "Connected";
      voiceOrb.dataset.active = "true";
      connectBtn.textContent = "End Session";
      connectBtn.classList.remove("btn-primary");
      connectBtn.classList.add("btn-danger");
      connectBtn.disabled = false;
      muteBtn.disabled = !agent.micAvailable;
      syncCacheControlState(true);
    } else if (phase === "connecting" || phase === "reconnecting") {
      connectionStatus.classList.add("badge-connecting");
      connectionStatus.textContent =
        phase === "connecting" ? "Connecting…" : "Reconnecting…";
      voiceOrb.dataset.active = "false";
      connectBtn.disabled = true;
      muteBtn.disabled = true;
      syncCacheControlState(true);
      turnState.textContent = detail;
    } else {
      connectionStatus.classList.add("badge-offline");
      connectionStatus.textContent = "Offline";
      voiceOrb.dataset.active = "false";
      connectBtn.textContent = "Start Voice Session";
      connectBtn.classList.remove("btn-danger");
      connectBtn.classList.add("btn-primary");
      connectBtn.disabled = false;
      muteBtn.disabled = true;
      muteBtn.setAttribute("aria-pressed", "false");
      muteBtn.textContent = "Mute Mic";
      syncCacheControlState(false);
      turnState.textContent = detail;
    }
  },
  onStatusChange: (status) => {
    if (agent.connected) {
      turnState.textContent = formatStatusLabel(status);
    }
  },
  onMessagesChange: renderMessages,
  onSessionInfo: (info) => {
    if (!info) {
      sessionMeta.hidden = true;
      metaId.textContent = "—";
      return;
    }
    sessionMeta.hidden = false;
    metaId.textContent = info.interactionId;
  },
  onUsageChange: (usage) => {
    const total = usage.totalTokens ?? 0;
    const cached = usage.cachedTokens ?? 0;
    metaTokens.textContent = `${total.toLocaleString()} (${cached.toLocaleString()} cached)`;
  },
  onAudioLevels: ({ input, output }) => {
    micMeter.value = input;
    agentMeter.value = output;
    document.documentElement.style.setProperty("--input-level", input.toFixed(3));
    document.documentElement.style.setProperty("--output-level", output.toFixed(3));
  },
  onAudioCacheStats: renderAudioCacheStats,
  onWarning: showWarning,
  onError: (message) => showError(message),
});

transportSelect.addEventListener("change", () => syncCacheControlState(false));
bufferSelect.addEventListener("change", () => syncCacheControlState(false));
syncCacheControlState(false);

let isConnecting = false;

async function startSession(): Promise<void> {
  if (isConnecting) return;
  isConnecting = true;
  showError(null);
  try {
    await agent.connect({
      audioElement: remoteAudio,
      transport: transportSelect.value as TransportMode,
      bufferDelayMs: Number(bufferSelect.value),
      voice: voiceSelect.value,
      language: languageInput.value.trim() || "en-US",
      thinkingLevel: thinkingSelect.value as ThinkingLevel,
      systemInstruction: personaInput.value,
    });
  } finally {
    isConnecting = false;
  }
}

connectBtn.addEventListener("click", async () => {
  if (agent.connected) {
    await agent.disconnect();
    return;
  }
  try {
    await startSession();
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  }
});

muteBtn.addEventListener("click", () => {
  const nextMuted = agent.setMuted(!agent.muted);
  muteBtn.setAttribute("aria-pressed", String(nextMuted));
  muteBtn.textContent = nextMuted ? "Unmute Mic" : "Mute Mic";
});

clearBtn.addEventListener("click", () => {
  agent.clearMessages();
});

let lastCompositionEndAt: number | null = null;
textInput.addEventListener("compositionend", (event) => {
  lastCompositionEndAt = event.timeStamp;
});

textInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    if (event.isComposing) {
      return;
    }
    if (
      lastCompositionEndAt !== null &&
      Math.abs(event.timeStamp - lastCompositionEndAt) < 50
    ) {
      return;
    }
    textForm.requestSubmit();
  }
});

textForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = textInput.value.trim();
  if (!message || isConnecting) return;

  showError(null);
  sendBtn.disabled = true;

  try {
    if (!agent.connected) {
      await startSession();
    }
    await agent.sendText(message);
    textInput.value = "";
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  } finally {
    sendBtn.disabled = false;
    textInput.focus();
  }
});

async function checkServerHealth(): Promise<void> {
  try {
    const res = await fetch("/api/health");
    if (!res.ok) throw new Error("Health check failed");
    const data = (await res.json()) as { ok: boolean; hasApiKey: boolean };
    apiKeyBadge.className = "badge";
    if (data.hasApiKey) {
      apiKeyBadge.classList.add("badge-ok");
      apiKeyBadge.textContent = "API Key Ready";
    } else {
      apiKeyBadge.classList.add("badge-warn");
      apiKeyBadge.textContent = "Missing GEMINI_API_KEY in .env";
    }
  } catch {
    apiKeyBadge.className = "badge badge-err";
    apiKeyBadge.textContent = "Backend unreachable";
  }
}

void checkServerHealth();
