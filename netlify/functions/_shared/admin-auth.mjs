import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const ADMIN_EMAILS = new Set(["rdccpscollege@gmail.com", "rdccpcollege@gmail.com"]);
const SESSION_SECONDS = 8 * 60 * 60;
const RATE_LIMIT_STORE = new Map();
const MAX_RATE_LIMIT_ENTRIES = 2000;

export function allowedOrigin() {
  const configured = process.env.ALLOWED_ORIGIN || process.env.URL || "http://localhost:8888";
  try {
    return new URL(configured).origin;
  } catch {
    return String(configured).replace(/\/+$/, "");
  }
}

export function getRequestOrigin(event) {
  return String(event?.headers?.origin || event?.headers?.Origin || "").trim();
}

export function allowedOrigins() {
  const origins = new Set([
    allowedOrigin(),
    "https://rdcollege-civil.netlify.app",
    "https://main--rdcollege-civil.netlify.app",
  ]);
  for (const value of [process.env.URL, process.env.DEPLOY_PRIME_URL, process.env.DEPLOY_URL]) {
    try {
      if (value) origins.add(new URL(value).origin);
    } catch {}
  }
  return origins;
}

export function isAllowedOrigin(event) {
  const origin = getRequestOrigin(event);
  return !origin || allowedOrigins().has(origin);
}

function verifiedCorsOrigin(origin) {
  if (!origin) return "";
  return allowedOrigins().has(origin) ? origin : "";
}

export function response(statusCode, body, origin = "", extraHeaders = {}) {
  const safeOrigin = verifiedCorsOrigin(origin);
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      Vary: "Origin",
      ...(safeOrigin ? { "Access-Control-Allow-Origin": safeOrigin } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  };
}

export function optionsResponse(event, methods, allowedHeaders = "Content-Type, Authorization") {
  const origin = getRequestOrigin(event);
  if (!isAllowedOrigin(event)) return response(403, { success: false, error: "Origin not allowed." });
  const safeOrigin = verifiedCorsOrigin(origin) || allowedOrigin();
  return {
    statusCode: 204,
    headers: {
      "Access-Control-Allow-Origin": safeOrigin,
      "Access-Control-Allow-Methods": `${methods}, OPTIONS`,
      "Access-Control-Allow-Headers": allowedHeaders,
      "Access-Control-Max-Age": "86400",
      "X-Content-Type-Options": "nosniff",
      Vary: "Origin",
    },
    body: "",
  };
}

export function getClientIp(event) {
  const header = event?.headers?.["x-nf-client-connection-ip"]
    || event?.headers?.["X-Nf-Client-Connection-Ip"]
    || "";
  const ip = String(header).trim();
  return ip || "local";
}

// Per-instance sliding-window limiter (pair with Netlify WAF / Edge rate limits for global enforcement).
export function checkRateLimit(event, bucket, limit, windowMs) {
  const now = Date.now();
  const windowStart = now - windowMs;
  const key = `${bucket}:${getClientIp(event)}`;

  if (RATE_LIMIT_STORE.size > MAX_RATE_LIMIT_ENTRIES) {
    for (const [entryKey, timestamps] of RATE_LIMIT_STORE.entries()) {
      const fresh = timestamps.filter((ts) => ts > windowStart);
      if (fresh.length) RATE_LIMIT_STORE.set(entryKey, fresh);
      else RATE_LIMIT_STORE.delete(entryKey);
    }
  }

  const existing = (RATE_LIMIT_STORE.get(key) || []).filter((ts) => ts > windowStart);
  if (existing.length >= limit) {
    const oldest = existing[0];
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    RATE_LIMIT_STORE.set(key, existing);
    return { allowed: false, retryAfterSeconds };
  }

  existing.push(now);
  RATE_LIMIT_STORE.set(key, existing);
  return { allowed: true, retryAfterSeconds: 0 };
}

export function parseJsonBody(event, maxBytes = 32768) {
  const rawBody = event?.body ?? "";
  if (typeof rawBody !== "string") {
    return { ok: false, status: 400, error: "Invalid request body." };
  }
  const buffer = event?.isBase64Encoded
    ? Buffer.from(rawBody, "base64")
    : Buffer.from(rawBody, "utf8");
  if (buffer.byteLength > maxBytes) {
    return { ok: false, status: 413, error: "Request body is too large." };
  }
  const text = buffer.toString("utf8").trim();
  if (!text) return { ok: true, data: {} };
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "Invalid JSON payload." };
    }
    return { ok: true, data: parsed };
  } catch {
    return { ok: false, status: 400, error: "Malformed JSON request body." };
  }
}

export function validPhone(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 30) return false;
  const digits = trimmed.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15 && /^[0-9+() .-]+$/.test(trimmed);
}

function secureEqual(actual, expected) {
  const digestA = createHash("sha256").update(String(actual)).digest();
  const digestB = createHash("sha256").update(String(expected)).digest();
  return timingSafeEqual(digestA, digestB);
}

function sessionSigningKey() {
  const baseSecret = process.env.ADMIN_SESSION_SECRET || process.env.ADMIN_ACCESS_KEY;
  if (!baseSecret) throw new Error("ADMIN_ACCESS_KEY is not configured.");
  return createHmac("sha256", baseSecret).update("rdccps-admin-session-v1").digest();
}

export function createAdminSession(email) {
  const signingKey = sessionSigningKey();
  const payload = Buffer.from(JSON.stringify({
    email,
    exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS,
  })).toString("base64url");
  const signature = createHmac("sha256", signingKey).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

export function checkAdminCredentials(email, password) {
  const key = process.env.ADMIN_ACCESS_KEY;
  if (!key || typeof email !== "string" || typeof password !== "string") return false;
  if (!password || email.length > 320 || password.length > 512) return false;
  const normalizedEmail = email.trim().toLowerCase();
  const emailMatches = ADMIN_EMAILS.has(normalizedEmail);
  const passwordMatches = secureEqual(password, key);
  return emailMatches && passwordMatches;
}

export function hasAdminSession(event) {
  const key = process.env.ADMIN_ACCESS_KEY;
  const header = event?.headers?.authorization || event?.headers?.Authorization || "";
  const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!key || !token || token.length > 2048) return false;

  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra) return false;
  const signingKey = sessionSigningKey();
  const expected = createHmac("sha256", signingKey).update(payload).digest("base64url");
  if (!secureEqual(signature, expected)) return false;

  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return ADMIN_EMAILS.has(String(claims.email || "").toLowerCase()) &&
      Number.isFinite(claims.exp) && claims.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}
