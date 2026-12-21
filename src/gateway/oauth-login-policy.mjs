/** Pure gateway OAuth login error classification and granted-scope resolution.
 * Keeps wire-level lowercase RFC codes in native-wire/oauth-loopback.mjs intact
 * while emitting canonical uppercase gateway error codes and bounded upstream status.
 */

export const FLEXIBLE_API_SCOPE = "https://www.googleapis.com/auth/flexible-api";
const MAX_SCOPE_STRING_BYTES = 16384;
const MAX_SCOPE_COUNT = 128;
const SCOPE_TOKEN_RE = /^[\x21-\x7e]{1,512}$/;

const OAUTH_TOKEN_ERROR_MAP = Object.freeze({
  access_denied: Object.freeze({ code: "OAUTH_ACCESS_DENIED", status: 502 }),
  invalid_grant: Object.freeze({ code: "OAUTH_INVALID_GRANT", status: 502 }),
  invalid_client: Object.freeze({ code: "OAUTH_INVALID_CLIENT", status: 502 }),
  unauthorized_client: Object.freeze({ code: "OAUTH_UNAUTHORIZED_CLIENT", status: 502 }),
  invalid_scope: Object.freeze({ code: "OAUTH_INVALID_SCOPE", status: 502 }),
  OAUTH_REJECTED: Object.freeze({ code: "OAUTH_REJECTED", status: 502 }),
  OAUTH_TIMEOUT: Object.freeze({ code: "OAUTH_TIMEOUT", status: 504 }),
  OAUTH_PROXY_ERROR: Object.freeze({ code: "OAUTH_PROXY_ERROR", status: 502 }),
  OAUTH_NETWORK_ERROR: Object.freeze({ code: "OAUTH_NETWORK_ERROR", status: 502 }),
  OAUTH_INVALID_RESPONSE: Object.freeze({ code: "OAUTH_INVALID_RESPONSE", status: 502 }),
  LOGIN_TIMEOUT: Object.freeze({ code: "OAUTH_EXPIRED", status: 409 }),
  LOGIN_DECLINED: Object.freeze({ code: "LOGIN_DECLINED", status: 400 }),
});

const FLOW_FAILURE_STATUS_MAP = Object.freeze({
  LOGIN_DECLINED: 400,
  OAUTH_EXPIRED: 409,
  OAUTH_FLOW_EXPIRED: 409,
  OAUTH_ACCOUNT_MISMATCH: 409,
  ACCOUNT_LIMIT: 409,
  ACCOUNT_BUSY: 409,
  ACCOUNT_NOT_FOUND: 404,
  STATE_SAVE_FAILED: 500,
  OAUTH_TIMEOUT: 504,
  TOS_TIMEOUT: 504,
  TOS_CANCELLED: 499,
});

export function boundedUpstreamHttpStatus(value) {
  return Number.isSafeInteger(value) && value >= 100 && value <= 599 ? value : null;
}

export function classifyOAuthTokenError(error) {
  const code = typeof error?.code === "string" ? error.code : null;
  const mapped = code && Object.hasOwn(OAUTH_TOKEN_ERROR_MAP, code) ? OAUTH_TOKEN_ERROR_MAP[code] : null;
  if (!mapped) return null;
  return {
    code: mapped.code,
    status: mapped.status,
    upstreamHttpStatus: boundedUpstreamHttpStatus(error?.upstreamHttpStatus),
  };
}

export function oauthFlowFailureHttpStatus(code) {
  if (typeof code === "string" && Object.hasOwn(FLOW_FAILURE_STATUS_MAP, code)) {
    return FLOW_FAILURE_STATUS_MAP[code];
  }
  return 502;
}

/** Three-state granted-scope normalization at login:
 * - undefined: unknown/unexpanded grant (omitted, invalid, or bare flexible-api) -> legacy profile scopes.
 * - string[] (non-empty): validated intersection of profileScopes and concrete granted scopes.
 * - []: concrete scopes were returned with zero overlap against profileScopes (known incompatible grant).
 */
export function deriveStoredGrantedScopes(rawScope, profileScopes) {
  if (typeof rawScope !== "string" || !Array.isArray(profileScopes) || profileScopes.length === 0) {
    return undefined;
  }
  const trimmed = rawScope.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > MAX_SCOPE_STRING_BYTES) {
    return undefined;
  }
  const seen = new Set();
  const parsed = [];
  for (const token of trimmed.split(/\s+/)) {
    if (!SCOPE_TOKEN_RE.test(token)) return undefined;
    if (seen.has(token)) continue;
    seen.add(token);
    parsed.push(token);
    if (parsed.length > MAX_SCOPE_COUNT) return undefined;
  }
  if (parsed.length === 0) return undefined;
  if (parsed.length === 1 && parsed[0] === FLEXIBLE_API_SCOPE) return undefined;
  return profileScopes.filter((scope) => seen.has(scope));
}

export function resolveRefreshScopes(account, profileScopes) {
  if (!Array.isArray(account?.grantedScopes)) {
    return { scopes: profileScopes, incompatible: false };
  }
  if (account.grantedScopes.length === 0) {
    return { scopes: [], incompatible: true };
  }
  const grantedSet = new Set();
  for (const scope of account.grantedScopes) {
    if (typeof scope === "string" && SCOPE_TOKEN_RE.test(scope)) {
      grantedSet.add(scope);
      if (grantedSet.size > MAX_SCOPE_COUNT) break;
    }
  }
  const effective = profileScopes.filter((scope) => grantedSet.has(scope));
  if (effective.length === 0) {
    return { scopes: [], incompatible: true };
  }
  return { scopes: effective, incompatible: false };
}
