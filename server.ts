import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import {
  createLiveSession,
  hasConfiguredApiKey,
  MissingApiKeyError,
} from "./server/session.js";
import type { CreateSessionRequest } from "./shared/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, "dist");

const app = express();
app.use(express.json({ limit: "64kb" }));

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    hasApiKey: hasConfiguredApiKey(),
  });
});

app.post("/api/session", async (req, res) => {
  try {
    const body = (req.body ?? {}) as CreateSessionRequest;
    const session = await createLiveSession(body);
    res.json(session);
  } catch (error) {
    const status = error instanceof MissingApiKeyError ? 400 : 500;
    const message =
      error instanceof Error ? error.message : "Failed to create session.";
    res.status(status).json({ error: message });
  }
});

app.use(express.static(distDir));
app.get("/{*path}", (_req, res) => {
  res.sendFile(path.join(distDir, "index.html"));
});

app.use(
  (
    err: Error & { status?: number },
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    const status = typeof err.status === "number" ? err.status : 400;
    res.status(status).json({ error: err.message || "Bad request." });
  },
);

const port = Number(process.env.PORT) || 5173;
app.listen(port, () => {
  console.log(`Gemini Live voice agent listening on http://localhost:${port}`);
});
