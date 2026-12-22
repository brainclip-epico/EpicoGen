// server.ts
import "dotenv/config";
import express from "express";
import cors from "cors";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI } from "@google/genai";
import { initializeApp, getApps, getApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
var __filename = fileURLToPath(import.meta.url);
var __dirname = path.dirname(__filename);
var PORT = Number(process.env.PORT || 3e3);
var isProduction = process.env.NODE_ENV === "production";
var firebaseProjectId = "";
try {
  const cfgPath = path.resolve(__dirname, "firebase-applet-config.json");
  if (fs.existsSync(cfgPath)) {
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
    if (raw.projectId && raw.projectId !== "remixed-project-id") {
      firebaseProjectId = raw.projectId;
    }
  }
} catch (err) {
  console.warn("Could not read firebase-applet-config.json:", err);
}
var adminApp = firebaseProjectId ? getApps().length ? getApp() : initializeApp({ projectId: firebaseProjectId }) : null;
var FREE_TIER_TEXT_MODELS = /* @__PURE__ */ new Set(["gemini-helium", "gemini-3.5-flash-lite"]);
var requestedTextModel = (process.env.GEMINI_TEXT_MODEL || "gemini-helium").trim();
var TEXT_MODEL = FREE_TIER_TEXT_MODELS.has(requestedTextModel) ? requestedTextModel : "gemini-helium";
var FREE_IMAGE_GEN_REASON = "No Gemini API image-generation model has a free tier (gemini-3.1-flash-lite-image, gemini-nano-banana-3, and gemini-3-pro-image all require a paid billing account). Under EPICOGEN's strict \u20B90 budget mode, paid image-generation calls are disabled.";
function getGeminiClient() {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) return null;
  return new GoogleGenAI({
    apiKey: key,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } }
  });
}
var requestBuckets = /* @__PURE__ */ new Map();
function checkRateLimit(key, maxRequests, windowMs) {
  const now = Date.now();
  const timestamps = (requestBuckets.get(key) ?? []).filter((ts) => now - ts < windowMs);
  if (timestamps.length >= maxRequests) {
    requestBuckets.set(key, timestamps);
    return false;
  }
  timestamps.push(now);
  requestBuckets.set(key, timestamps);
  return true;
}
function normalizeOrigin(value) {
  try {
    return new URL(value).origin.toLowerCase();
  } catch {
    return null;
  }
}
function getRequestHosts(req) {
  const hosts = [];
  const forwardedHost = req.headers["x-forwarded-host"];
  if (typeof forwardedHost === "string") {
    for (const h of forwardedHost.split(",")) {
      const trimmed = h.trim().toLowerCase();
      if (trimmed) hosts.push(trimmed);
    }
  } else if (Array.isArray(forwardedHost)) {
    for (const entry of forwardedHost) {
      for (const h of entry.split(",")) {
        const trimmed = h.trim().toLowerCase();
        if (trimmed) hosts.push(trimmed);
      }
    }
  }
  const hostHeader = req.headers.host;
  if (typeof hostHeader === "string" && hostHeader.trim()) {
    hosts.push(hostHeader.trim().toLowerCase());
  }
  return hosts;
}
var ALLOWED_ORIGINS = new Set(
  [...(process.env.ALLOWED_ORIGINS || "").split(","), process.env.APP_URL || ""].map((o) => normalizeOrigin(o.trim())).filter((o) => Boolean(o))
);
function isOriginAllowed(origin, req) {
  if (!origin) return true;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  try {
    const originHost = new URL(normalized).host.toLowerCase();
    if (getRequestHosts(req).includes(originHost)) return true;
  } catch {
    return false;
  }
  if (ALLOWED_ORIGINS.size === 0) return true;
  return ALLOWED_ORIGINS.has(normalized);
}
var app = express();
app.set("trust proxy", 1);
app.use("/api", (req, res, next) => {
  cors({
    origin: (origin, callback) => {
      if (isOriginAllowed(origin, req)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"]
  })(req, res, next);
});
app.use(express.json({ limit: "28mb" }));
async function verifyFirebaseUser(req, res, next) {
  const authHeader = req.headers.authorization || "";
  if (!authHeader.startsWith("Bearer ")) {
    res.status(401).json({
      error: "Authentication required. Please sign in to use EPICOGEN AI tools.",
      code: "AUTH_REQUIRED"
    });
    return;
  }
  const token = authHeader.slice("Bearer ".length).trim();
  if (!token || !adminApp) {
    res.status(401).json({
      error: "Authentication verification is unavailable. Check Firebase configuration.",
      code: "AUTH_INVALID"
    });
    return;
  }
  try {
    const decoded = await getAuth(adminApp).verifyIdToken(token);
    req.userId = decoded.uid;
    req.userEmail = decoded.email;
    next();
  } catch {
    res.status(401).json({
      error: "Your session expired or could not be verified. Please sign in again.",
      code: "AUTH_INVALID_TOKEN"
    });
  }
}
var ALLOWED_IMAGE_TYPES = /* @__PURE__ */ new Set(["image/png", "image/jpeg", "image/webp"]);
var MAX_SINGLE_BASE64_LEN = Math.ceil(5 * 1024 * 1024 * 1.4);
function validateReferences(raw) {
  if (raw === void 0 || raw === null) return { ok: true, refs: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, error: "Character references must be an array." };
  }
  if (raw.length > 4) {
    return { ok: false, error: "You can upload up to 4 character reference images per request." };
  }
  const refs = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      return { ok: false, error: "Invalid reference image entry." };
    }
    const mimeType = String(item.mimeType || "");
    const data = String(item.data || "");
    if (!ALLOWED_IMAGE_TYPES.has(mimeType)) {
      return { ok: false, error: `Unsupported image type "${mimeType}". Use PNG, JPG, JPEG, or WEBP.` };
    }
    if (!data || data.length > MAX_SINGLE_BASE64_LEN) {
      return { ok: false, error: "Each reference image must be under 5 MB." };
    }
    refs.push({ mimeType, data });
  }
  return { ok: true, refs };
}
function mapFreeTierGeminiError(err) {
  const raw = err instanceof Error ? err.message : String(err);
  const statusHint = err?.status;
  if (statusHint === 429 || raw.includes("RESOURCE_EXHAUSTED") || raw.toLowerCase().includes("quota")) {
    return {
      status: 429,
      code: "FREE_QUOTA_EXHAUSTED",
      message: "Free-tier Gemini quota has been reached for now. No paid billing is enabled or charged. Wait for the free quota window to reset and try again."
    };
  }
  if (statusHint === 403 || raw.includes("PERMISSION_DENIED") || raw.includes("API_KEY_INVALID") || raw.includes("API key")) {
    return {
      status: 403,
      code: "API_KEY_INVALID",
      message: "The server GEMINI_API_KEY is missing permission or invalid. Confirm a free-tier Google AI Studio API key is configured in Settings > Secrets (or on your backend host)."
    };
  }
  if (statusHint === 404 || raw.includes("NOT_FOUND")) {
    return {
      status: 404,
      code: "MODEL_NOT_FOUND",
      message: `Free-tier model "${TEXT_MODEL}" is unavailable on this API key.`
    };
  }
  return {
    status: 502,
    code: "UPSTREAM_ERROR",
    message: raw || "The free-tier AI service could not complete this request right now."
  };
}
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "EPICOGEN API Proxy",
    budgetMode: "free-tier-only",
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    firebaseAuthConfigured: Boolean(adminApp),
    textModel: TEXT_MODEL,
    availableFreeTextModels: Array.from(FREE_TIER_TEXT_MODELS),
    imageGenerationEnabled: false,
    imageModel: "disabled (paid-only on Gemini API)",
    imageGenerationReason: FREE_IMAGE_GEN_REASON
  });
});
app.post("/api/analyze-character", verifyFirebaseUser, async (req, res) => {
  const uid = req.userId || "anon";
  if (!checkRateLimit(`character:${uid}`, 12, 6e4)) {
    res.status(429).json({
      error: "Free-tier protection limit reached (max 12 character analyses per minute). Wait a moment and try again.",
      code: "RATE_LIMITED"
    });
    return;
  }
  const refCheck = validateReferences(req.body?.references);
  if (!refCheck.ok || refCheck.refs.length === 0) {
    res.status(400).json({
      error: !refCheck.ok ? refCheck.error : "Upload at least 1 Minecraft character reference image to analyze.",
      code: "INVALID_REFERENCE"
    });
    return;
  }
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: "GEMINI_API_KEY is not configured on the server. Add a free-tier Google AI Studio API key in Settings > Secrets.",
      code: "GEMINI_KEY_MISSING"
    });
    return;
  }
  try {
    const inputBlocks = refCheck.refs.map((refImg) => ({
      type: "image",
      mime_type: refImg.mimeType,
      data: refImg.data
    }));
    inputBlocks.push({
      type: "text",
      text: "Inspect these uploaded Minecraft character skin/reference image(s) carefully. First check if they depict a Minecraft character, skin texture, avatar, or mob. Then write a concise plain-prose visual identity summary (under 140 words) capturing exact skin colors, hair/helmet/headgear, outfit/armor colors and patterns, accessories, facial features, and proportions so a 3D thumbnail prompt preserves the exact character identity without redesigning it. If none of the images look Minecraft-related, clearly note that in summary."
    });
    const interaction = await ai.interactions.create({
      model: TEXT_MODEL,
      system_instruction: "You are the character skin analyst for EPICOGEN, a strictly Minecraft-only thumbnail studio. Describe only concrete visual traits visible in the uploaded Minecraft reference images. Do not invent unseen items or redesign the character.",
      input: inputBlocks,
      store: false
    });
    const analysis = (interaction.output_text || "").trim().slice(0, 900);
    if (!analysis) {
      res.status(502).json({
        error: "The free-tier model returned an empty character analysis.",
        code: "EMPTY_RESPONSE"
      });
      return;
    }
    res.json({
      analysis,
      referenceCount: refCheck.refs.length,
      model: TEXT_MODEL
    });
  } catch (err) {
    const mapped = mapFreeTierGeminiError(err);
    res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
  }
});
app.post("/api/analyze-concept", verifyFirebaseUser, async (req, res) => {
  const uid = req.userId || "anon";
  if (!checkRateLimit(`analyze:${uid}`, 15, 6e4)) {
    res.status(429).json({
      error: "Free-tier protection limit reached. Wait a minute before trying again.",
      code: "RATE_LIMITED"
    });
    return;
  }
  const concept = typeof req.body?.concept === "string" ? req.body.concept.trim() : "";
  const referenceCount = Number.isFinite(req.body?.referenceCount) ? Math.max(0, Math.min(4, Math.floor(req.body.referenceCount))) : 0;
  if (concept.length < 3 || concept.length > 600) {
    res.status(400).json({
      error: "Describe your Minecraft thumbnail concept in 3 to 600 characters.",
      code: "INVALID_CONCEPT"
    });
    return;
  }
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: "GEMINI_API_KEY is not configured on the server. Add a free-tier Google AI Studio API key in Settings > Secrets to enable AI concept analysis.",
      code: "GEMINI_KEY_MISSING"
    });
    return;
  }
  try {
    const interaction = await ai.interactions.create({
      model: TEXT_MODEL,
      system_instruction: "You are the creative director for EPICOGEN, a strictly Minecraft-only YouTube thumbnail studio. First decide if the user concept is genuinely related to Minecraft (characters/skins, mobs, biomes, builds, weapons/tools, survival, hardcore, PvP, redstone, challenges, YouTube thumbnails). If NOT Minecraft-related, set isMinecraft to false and explain briefly in rejectionReason. If it IS Minecraft-related, inspect what details are already specified and ask ONLY 3 to 5 concise, high-impact creative questions for MISSING details (such as character pose/action, biome/environment, other mobs/players, camera angle, mood/lighting, thumbnail text, or background). Never ask unnecessary questions about details already provided in the concept.",
      input: `Concept: "${concept}"
Uploaded character reference images: ${referenceCount}`,
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: {
          type: "object",
          properties: {
            isMinecraft: { type: "boolean" },
            rejectionReason: { type: "string" },
            detectedTheme: { type: "string" },
            questions: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  question: { type: "string" },
                  placeholder: { type: "string" },
                  suggestions: {
                    type: "array",
                    items: { type: "string" }
                  }
                },
                required: ["id", "question", "placeholder", "suggestions"]
              }
            }
          },
          required: ["isMinecraft", "rejectionReason", "detectedTheme", "questions"]
        }
      },
      store: false
    });
    const rawText = interaction.output_text?.trim() || "{}";
    const parsed = JSON.parse(rawText);
    res.json({
      isMinecraft: Boolean(parsed.isMinecraft),
      rejectionReason: parsed.rejectionReason || "",
      detectedTheme: parsed.detectedTheme || "Minecraft Thumbnail",
      questions: Array.isArray(parsed.questions) ? parsed.questions.slice(0, 6) : [],
      model: TEXT_MODEL
    });
  } catch (err) {
    const mapped = mapFreeTierGeminiError(err);
    res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
  }
});
app.post("/api/build-prompt", verifyFirebaseUser, async (req, res) => {
  const uid = req.userId || "anon";
  if (!checkRateLimit(`prompt:${uid}`, 15, 6e4)) {
    res.status(429).json({
      error: "Free-tier protection limit reached. Wait a minute before trying again.",
      code: "RATE_LIMITED"
    });
    return;
  }
  const concept = typeof req.body?.concept === "string" ? req.body.concept.trim() : "";
  const style = typeof req.body?.style === "string" ? req.body.style.trim() : "cinematic-3d";
  const aspectRatio = typeof req.body?.aspectRatio === "string" ? req.body.aspectRatio : "16:9";
  const referenceCount = Number.isFinite(req.body?.referenceCount) ? Math.max(0, Math.min(4, Math.floor(req.body.referenceCount))) : 0;
  const answersText = typeof req.body?.answersSummary === "string" ? req.body.answersSummary.slice(0, 2e3) : "";
  const characterAnalysis = typeof req.body?.characterAnalysis === "string" ? req.body.characterAnalysis.slice(0, 900) : "";
  const includeTextPrompt = Boolean(req.body?.includeTextPrompt);
  if (concept.length < 3 || concept.length > 600) {
    res.status(400).json({ error: "Concept must be between 3 and 600 characters.", code: "INVALID_CONCEPT" });
    return;
  }
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: "GEMINI_API_KEY is not configured on the server. Add a free-tier Google AI Studio API key in Settings > Secrets.",
      code: "GEMINI_KEY_MISSING"
    });
    return;
  }
  try {
    const interaction = await ai.interactions.create({
      model: TEXT_MODEL,
      system_instruction: "You are a master Minecraft 3D thumbnail prompt engineer for EPICOGEN. Write a single cohesive, vivid, production-ready prompt for generating a cinematic 3D Minecraft YouTube thumbnail. Always enforce: recognizable Minecraft block-based geometry, crisp cubic edges, accurate skin colors/clothing preservation from uploaded references (do NOT redesign the character identity), proper proportions, natural dynamic poses, volumetric lighting, realistic shadows, atmospheric depth, and 16:9/YouTube framing. Never include unrelated non-Minecraft photography elements, never use markdown headings or quotes around the entire prompt. Return plain prose under 320 words.",
      input: `Concept: ${concept}
Style preset: ${style}
Aspect ratio: ${aspectRatio}
Character reference images uploaded: ${referenceCount}
Character reference analysis: ${characterAnalysis || "None provided"}
Include thumbnail text space/typography: ${includeTextPrompt ? "yes" : "no text at all"}
User creative answers: ${answersText || "None provided"}`,
      store: false
    });
    const compiledPrompt = (interaction.output_text || "").trim().slice(0, 3800);
    if (!compiledPrompt) {
      res.status(502).json({ error: "The free-tier model returned an empty prompt.", code: "EMPTY_RESPONSE" });
      return;
    }
    res.json({ prompt: compiledPrompt, model: TEXT_MODEL });
  } catch (err) {
    const mapped = mapFreeTierGeminiError(err);
    res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
  }
});
app.post("/api/generate-thumbnail", verifyFirebaseUser, (_req, res) => {
  res.status(503).json({
    error: FREE_IMAGE_GEN_REASON,
    code: "FREE_IMAGE_GEN_UNAVAILABLE",
    budgetMode: "free-tier-only",
    paidCallMade: false,
    model: "disabled"
  });
});
async function startServer() {
  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }
  app.listen(PORT, "0.0.0.0", () => {
    console.log(
      `EPICOGEN server running on http://localhost:${PORT} (strict free-tier mode \xB7 textModel=${TEXT_MODEL} \xB7 paidImageGen=disabled)`
    );
  });
}
startServer().catch((err) => {
  console.error("Failed to start EPICOGEN server:", err);
  process.exit(1);
});
