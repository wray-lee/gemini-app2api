import crypto from "node:crypto";
import { fault } from "./state.mjs";
// Per-address failure budget inside a fixed window. Reaching the budget throttles
// only that address; it never affects any other caller.
export const LOGIN_MAX_ATTEMPTS = 8;
export const LOGIN_ATTEMPT_WINDOW_MS = 60000;
// The tracking table is bounded for memory safety, but saturation must never
// become an admission decision: the least recently failed address is forgotten
// instead of refusing logins for everyone else.
export const LOGIN_MAX_TRACKED_ADDRESSES = 1024;
const equal = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};
export class Security {
  constructor(store, { now = Date.now, secureCookies = false } = {}) {
    this.store = store;
    this.now = now;
    this.secureCookies = secureCookies;
    this.adminAuthRequired = store.runtimeAdminRequired;
    this.sessions = new Map();
    this.attempts = new Map();
  }
  issueSession(address) {
    const now = this.now();
    const token = crypto.randomBytes(32).toString("base64url"),
      csrf = crypto.randomBytes(24).toString("base64url");
    this.sweep();
    if (this.sessions.size >= 256)
      this.sessions.delete(this.sessions.keys().next().value);
    this.sessions.set(token, { csrf, expiresAt: now + 8 * 3600000 });
    return { token, csrf };
  }
  /**
   * Keep eviction order on the most recent failure, not on first sight, so a
   * flood of new addresses cannot silently drop a still-live counter. The entry
   * (including its fixed window) is never modified here.
   */
  touchAttempt(address, entry) {
    this.attempts.delete(address);
    this.attempts.set(address, entry);
    // Fail open on saturation: forgetting an old address can only weaken the
    // throttle for that address, never lock an unrelated caller out.
    while (this.attempts.size > LOGIN_MAX_TRACKED_ADDRESSES)
      this.attempts.delete(this.attempts.keys().next().value);
  }
  async login(password, address) {
    const now = this.now();
    for (const [k, v] of this.attempts)
      if (v.until <= now) this.attempts.delete(k);
    const prior = this.attempts.get(address);
    if (prior && prior.count >= LOGIN_MAX_ATTEMPTS) {
      // A throttled address that keeps hammering is still the most recent failure.
      this.touchAttempt(address, prior);
      throw fault("LOGIN_RATE_LIMITED", 429);
    }
    // Reserve the attempt before the awaited password derivation: otherwise
    // concurrent guesses from one address could all pass the budget check while
    // scrypt is still in flight on the thread pool.
    const next = prior ?? { count: 0, until: now + LOGIN_ATTEMPT_WINDOW_MS };
    next.count++;
    this.touchAttempt(address, next);
    if (!(await this.store.verifyRuntimePassword(password)))
      throw fault("INVALID_ADMIN_LOGIN", 401);
    this.attempts.delete(address);
    return this.issueSession(address);
  }
  sweep() {
    for (const [key, v] of this.sessions)
      if (v.expiresAt <= this.now()) this.sessions.delete(key);
  }
  session(req) {
    this.sweep();
    const raw = req.headers.cookie ?? "";
    if (typeof raw !== "string" || raw.length > 4096) return null;
    for (const part of raw.split(";")) {
      const trimmed = part.trim();
      if (!trimmed.startsWith("gateway_admin=")) continue;
      const token = trimmed.slice(14);
      const session = this.sessions.get(token);
      if (session) return { ...session, token };
    }
    return null;
  }
  requireAdmin(req) {
    const session = this.session(req);
    if (!session) throw fault("ADMIN_LOGIN_REQUIRED", 401);
    return session;
  }
  requireMutation(req, origin) {
    this.checkOrigin(req, origin);
    const s = this.requireAdmin(req);
    if (!equal(req.headers["x-csrf-token"], s.csrf))
      throw fault("CSRF_REJECTED", 403);
    return s;
  }
  checkOrigin(req, origin) {
    const allowed = origin instanceof Set ? origin : new Set([origin]);
    if (
      typeof req.headers.origin !== "string" ||
      !allowed.has(req.headers.origin)
    )
      throw fault("ORIGIN_REJECTED", 403);
    const site = req.headers["sec-fetch-site"];
    if (site && !["same-origin", "none"].includes(site))
      throw fault("ORIGIN_REJECTED", 403);
  }
  cookie(token, { clear = false } = {}) {
    return `gateway_admin=${clear ? "" : token}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=${clear ? 0 : 8 * 3600}${this.secureCookies ? "; Secure" : ""}`;
  }
  logout(session) {
    this.sessions.delete(session.token);
  }
  apiOwner(req) {
    const auth = req.headers.authorization;
    if (typeof auth !== "string" || !auth.startsWith("Bearer "))
      throw fault("INVALID_API_KEY", 401);
    const owner = this.store.authenticate(auth.slice(7));
    if (!owner) throw fault("INVALID_API_KEY", 401);
    return owner.id;
  }
  anthropicApiOwner(req) {
    const rawX = req.headers["x-api-key"];
    const rawAuth = req.headers.authorization;
    if (rawX !== undefined && typeof rawX !== "string")
      throw fault("INVALID_API_KEY", 401);
    if (rawAuth !== undefined && typeof rawAuth !== "string")
      throw fault("INVALID_API_KEY", 401);
    const xKey = typeof rawX === "string" ? rawX.trim() : "";
    let bearerKey = "";
    if (typeof rawAuth === "string" && rawAuth.trim().length > 0) {
      if (!rawAuth.startsWith("Bearer "))
        throw fault("INVALID_API_KEY", 401);
      bearerKey = rawAuth.slice(7).trim();
      if (!bearerKey) throw fault("INVALID_API_KEY", 401);
    }
    if (xKey && bearerKey && !equal(xKey, bearerKey))
      throw fault("INVALID_API_KEY", 401);
    const candidate = xKey || bearerKey;
    if (!candidate) throw fault("INVALID_API_KEY", 401);
    const owner = this.store.authenticate(candidate);
    if (!owner) throw fault("INVALID_API_KEY", 401);
    return owner.id;
  }
  geminiApiOwner(req, url = null) {
    const rawGoog = req.headers["x-goog-api-key"];
    const rawAuth = req.headers.authorization;
    if (rawGoog !== undefined && typeof rawGoog !== "string")
      throw fault("INVALID_API_KEY", 401);
    if (rawAuth !== undefined && typeof rawAuth !== "string")
      throw fault("INVALID_API_KEY", 401);
    const googKey = typeof rawGoog === "string" ? rawGoog.trim() : "";
    let bearerKey = "";
    if (typeof rawAuth === "string" && rawAuth.trim().length > 0) {
      if (!rawAuth.startsWith("Bearer "))
        throw fault("INVALID_API_KEY", 401);
      bearerKey = rawAuth.slice(7).trim();
      if (!bearerKey) throw fault("INVALID_API_KEY", 401);
    }
    const queryKeys =
      url && typeof url.searchParams?.getAll === "function"
        ? url.searchParams.getAll("key").map((k) => k.trim()).filter(Boolean)
        : [];
    const provided = [googKey, bearerKey, ...queryKeys].filter(Boolean);
    if (provided.length === 0) throw fault("INVALID_API_KEY", 401);
    for (let i = 1; i < provided.length; i++) {
      if (!equal(provided[0], provided[i]))
        throw fault("INVALID_API_KEY", 401);
    }
    const owner = this.store.authenticate(provided[0]);
    if (!owner) throw fault("INVALID_API_KEY", 401);
    return owner.id;
  }
}
