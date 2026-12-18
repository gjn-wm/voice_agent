import { GoogleGenAI } from "@google/genai";
import {
  DEFAULT_SYSTEM_INSTRUCTION,
  LIVE_MODEL_ID,
  THINKING_LEVELS,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type ThinkingLevel,
  type TransportMode,
} from "../shared/config.js";

export class MissingApiKeyError extends Error {
  constructor() {
    super(
      "GEMINI_API_KEY is missing or empty. Add it to your .env file and restart the server.",
    );
    this.name = "MissingApiKeyError";
  }
}

export function hasConfiguredApiKey(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

function normalizeThinkingLevel(requested?: string): ThinkingLevel {
  if (requested && (THINKING_LEVELS as readonly string[]).includes(requested)) {
    return requested as ThinkingLevel;
  }
  return "minimal";
}

function normalizeTransport(requested?: string): TransportMode {
  return requested === "webrtc" ? "webrtc" : "websocket";
}

export async function createLiveSession(
  params: CreateSessionRequest = {},
): Promise<CreateSessionResponse> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new MissingApiKeyError();
  }

  const voice = params.voice?.trim() || "Fola";
  const language = params.language?.trim() || "en-US";
  const thinkingLevel = normalizeThinkingLevel(params.thinkingLevel);
  const transport = normalizeTransport(params.transport);
  const systemInstruction =
    params.systemInstruction?.trim() || DEFAULT_SYSTEM_INSTRUCTION;

  // Live Interactions API requires v1beta on both the client and method calls.
  const serverAi = new GoogleGenAI({
    apiKey,
    apiVersion: "v1beta",
  });

  // gemini-live-1 requires store: false and speech_config as a one-element array.
  const interaction = await serverAi.interactions.create({
    model: LIVE_MODEL_ID,
    store: false,
    system_instruction: systemInstruction,
    generation_config: {
      thinking_level: thinkingLevel,
      speech_config: [{ voice, language }],
      ...(transport === "websocket"
        ? {
            audio_config: {
              input_stream: "audio/pcm;rate=16000",
              vad_mode: "auto",
            },
          }
        : {}),
    },
    api_version: "v1beta",
  });

  if (!interaction.id) {
    throw new Error("Live interaction creation did not return an interaction ID.");
  }

  const token = await serverAi.interactions.authTokens.create(interaction.id, {
    api_version: "v1beta",
  });

  if (!token.auth_token) {
    throw new Error("Failed to mint an interaction-scoped ephemeral auth token.");
  }

  return {
    interactionId: interaction.id,
    authToken: token.auth_token,
    expiresAt: token.expires_at,
    model: LIVE_MODEL_ID,
    voice,
    language,
    thinkingLevel,
    transport,
  };
}
