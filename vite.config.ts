import "dotenv/config";
import type { IncomingMessage, ServerResponse } from "node:http";
import { defineConfig, type Plugin } from "vite";
import {
  createLiveSession,
  hasConfiguredApiKey,
  MissingApiKeyError,
} from "./server/session.js";
import type { CreateSessionRequest } from "./shared/config.js";

class BadRequestError extends Error {}

function readJsonBody(req: IncomingMessage): Promise<CreateSessionRequest> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    req.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > 64 * 1024) {
        reject(new BadRequestError("Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as CreateSessionRequest);
      } catch {
        reject(new BadRequestError("Invalid JSON request body."));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}

function liveApiDevMiddleware(): Plugin {
  return {
    name: "gemini-live-api-middleware",
    configureServer(server) {
      server.middlewares.use("/api/health", (req, res, next) => {
        if (req.method !== "GET") {
          next();
          return;
        }
        sendJson(res, 200, {
          ok: true,
          hasApiKey: hasConfiguredApiKey(),
        });
      });

      server.middlewares.use("/api/session", async (req, res, next) => {
        if (req.method !== "POST") {
          next();
          return;
        }
        try {
          const body = await readJsonBody(req);
          const session = await createLiveSession(body);
          sendJson(res, 200, session);
        } catch (error) {
          const status =
            error instanceof MissingApiKeyError ||
            error instanceof BadRequestError
              ? 400
              : 500;
          const message =
            error instanceof Error ? error.message : "Failed to create session.";
          sendJson(res, status, { error: message });
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [liveApiDevMiddleware()],
  server: {
    port: Number(process.env.PORT) || 5173,
  },
});
