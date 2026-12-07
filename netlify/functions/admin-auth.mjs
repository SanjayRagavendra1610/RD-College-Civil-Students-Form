import {
  checkAdminCredentials,
  checkRateLimit,
  createAdminSession,
  getRequestOrigin,
  isAllowedOrigin,
  optionsResponse,
  parseJsonBody,
  response,
} from "./_shared/admin-auth.mjs";

const LOGIN_LIMIT = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

export async function handler(event) {
  const origin = getRequestOrigin(event);
  if (event.httpMethod === "OPTIONS") return optionsResponse(event, "POST", "Content-Type");
  if (event.httpMethod !== "POST") return response(405, { success: false, error: "Method not allowed." }, origin);
  if (!isAllowedOrigin(event)) return response(403, { success: false, error: "Origin not allowed." });

  const rate = checkRateLimit(event, "admin-auth", LOGIN_LIMIT, LOGIN_WINDOW_MS);
  if (!rate.allowed) {
    return response(
      429,
      { success: false, error: "Too many sign-in attempts. Please wait and try again." },
      origin,
      { "Retry-After": String(rate.retryAfterSeconds) },
    );
  }

  if (!process.env.ADMIN_ACCESS_KEY) {
    return response(503, { success: false, error: "Admin sign-in is not configured yet." }, origin);
  }

  const parsed = parseJsonBody(event, 4096);
  if (!parsed.ok) {
    return response(parsed.status, { success: false, error: parsed.error }, origin);
  }

  try {
    const payload = parsed.data;
    if (!checkAdminCredentials(payload.email, payload.password)) {
      return response(401, { success: false, error: "Invalid admin email or access key." }, origin);
    }
    const token = createAdminSession(String(payload.email).trim().toLowerCase());
    return response(200, { success: true, token }, origin);
  } catch (error) {
    console.error("admin-auth failed:", error?.message || error);
    return response(500, { success: false, error: "Could not sign in to the admin portal." }, origin);
  }
}
