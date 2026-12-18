export const LIVE_MODEL_ID = "gemini-live-1";

export type ThinkingLevel = "minimal" | "low" | "medium" | "high";
export type TransportMode = "websocket" | "webrtc";

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
];

export const PRESET_VOICES: readonly { id: string; label: string }[] = [
  { id: "Fola", label: "Fola (Default)" },
  { id: "Kore", label: "Kore" },
  { id: "Puck", label: "Puck" },
  { id: "Aoede", label: "Aoede" },
  { id: "Zephyr", label: "Zephyr" },
  { id: "Charon", label: "Charon" },
  { id: "Fenrir", label: "Fenrir" },
  { id: "Leda", label: "Leda" },
];

export const DEFAULT_SYSTEM_INSTRUCTION = [
  "You are a warm, natural, human-like conversational voice assistant.",
  "Speak like a real person in live dialogue: keep turns concise (1 to 3 sentences unless asked for detail), expressive, and easy to interrupt.",
  "Do not read out markdown, bullet symbols, asterisks, URLs, or code syntax unless explicitly asked.",
  "Use natural contractions and match the user's language and tone.",
].join(" ");

export interface CreateSessionRequest {
  voice?: string;
  language?: string;
  thinkingLevel?: ThinkingLevel;
  systemInstruction?: string;
  transport?: TransportMode;
}

export interface CreateSessionResponse {
  interactionId: string;
  authToken: string;
  expiresAt?: string;
  model: string;
  voice: string;
  language: string;
  thinkingLevel: ThinkingLevel;
  transport: TransportMode;
}
