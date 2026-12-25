// GetUserStatusResponse.user_subscription_tier (wire field 21) uses the native UserSubscriptionTier enum.
// Requires RequestMetadata.clientCapabilities (field 6.2) with CapabilityType.ENABLE_USER_SUBSCRIPTION_TIER (529).
// GetUsageInfo.user_tier (field 2) is unreliable on upstream (reports TIER1 even for Free accounts).
import { parse, lengthDelimited } from '../../native-wire/protobuf.mjs';
import { buildRequestMetadata } from '../../native-wire/robin-current.mjs';
import { fault } from './oauth-client-defaults.mjs';
export const SUBSCRIPTION_FIELDS = Object.freeze({ nativeTier: 21, isForced: 29, nativePromo: 33 });
// GetUserStatusResponse.UserSubscriptionPromo. Missing/zero is not proof of full price.
const PROMOS = Object.freeze({ 1: 'student', 2: 'jio' });
export const SUBSCRIPTION_CAPABILITY_USER_TIER = 529;
const TIERS = Object.freeze({ 1: 'free', 2: 'pro', 3: 'ultra', 4: 'plus', 5: 'ultra_neon' });
// Confirmed Free and Plus accounts are excluded from Neon and Carbon by default;
// Pro and Ultra accounts are eligible (actual entitlement is still verified upstream per account).
export const NEON_EXCLUDED_TIERS = Object.freeze(['free', 'plus']);
export const CARBON_EXCLUDED_TIERS = Object.freeze(['free', 'plus']);
// Confirmed Free accounts never route the published gemini-helium ID (advertised as 256k with
// caller thinking level 2): Free accounts use gemini-auto. Plus/Pro/Ultra/unknown tiers keep gemini-helium.
export const HELIUM_EXCLUDED_TIERS = Object.freeze(['free']);
// Tier routing defaults, not pixel guarantees. Promotions are evaluated separately.
export const STANDARD_IMAGE_TIERS = Object.freeze(['free', 'plus']);
export const HIGH_RES_IMAGE_TIERS = Object.freeze(['pro', 'ultra', 'ultra_neon']);
const NEON_EXCLUDED_TIER_SET = new Set(NEON_EXCLUDED_TIERS);
const CARBON_EXCLUDED_TIER_SET = new Set(CARBON_EXCLUDED_TIERS);
const HELIUM_EXCLUDED_TIER_SET = new Set(HELIUM_EXCLUDED_TIERS);
const STANDARD_IMAGE_TIER_SET = new Set(STANDARD_IMAGE_TIERS);
const HIGH_RES_IMAGE_TIER_SET = new Set(HIGH_RES_IMAGE_TIERS);
export const isNeonExcludedTier = (tier) => typeof tier === 'string' && NEON_EXCLUDED_TIER_SET.has(tier);
export const isCarbonExcludedTier = (tier) => typeof tier === 'string' && CARBON_EXCLUDED_TIER_SET.has(tier);
export const isHeliumExcludedTier = (tier) => typeof tier === 'string' && HELIUM_EXCLUDED_TIER_SET.has(tier);
export const isStandardImageTier = (tier) => typeof tier === 'string' && STANDARD_IMAGE_TIER_SET.has(tier);
export const isHighResImageTier = (tier) => typeof tier === 'string' && HIGH_RES_IMAGE_TIER_SET.has(tier);
export const isModelExcludedForTier = (model, tier) =>
  (model === 'gemini-helium' && isHeliumExcludedTier(tier)) ||
  (model === 'gemini-neon' && isNeonExcludedTier(tier)) ||
  (model === 'gemini-carbon' && isCarbonExcludedTier(tier));
const NAMES = Object.freeze({ 0: 'TIER_UNSPECIFIED', 1: 'BASIC_USER', 2: 'TIER1', 3: 'TIER2', 4: 'LITE_USER', 5: 'TIER_NEON' });
const CODES = new Set(['SUBSCRIPTION_CREDENTIAL_REQUIRED', 'INVALID_SUBSCRIPTION_TIMEOUT', 'INVALID_SUBSCRIPTION_METADATA',
  'SUBSCRIPTION_CANCELLED', 'SUBSCRIPTION_TIMEOUT', 'SUBSCRIPTION_STREAM_RESET', 'SUBSCRIPTION_RATE_LIMITED',
  'SUBSCRIPTION_AUTH_REJECTED', 'SUBSCRIPTION_HTTP_REJECTED', 'SUBSCRIPTION_INVALID_STATUS', 'SUBSCRIPTION_PRECONDITION_REQUIRED',
  'SUBSCRIPTION_UPSTREAM_REJECTED', 'SUBSCRIPTION_CONNECTION_FAILED', 'SUBSCRIPTION_RESPONSE_TOO_LARGE',
  'SUBSCRIPTION_INVALID_RESPONSE', 'SUBSCRIPTION_STREAM_FAILED', 'SUBSCRIPTION_STREAM_CLOSED_EARLY',
  'SUBSCRIPTION_INCOMPLETE_RESPONSE', 'SUBSCRIPTION_FETCH_FAILED', 'OAUTH_REFRESH_FAILED', 'NATIVE_PERMISSION_OR_AUTH',
  'ACCOUNT_LOGIN_REQUIRED']);
const integer = value => Number.isSafeInteger(value) && value >= 0 && value <= 0x7fffffff ? value : null;
const timestamp = value => {
  if (typeof value !== 'string' || value.length > 40) return null;
  const ms = Date.parse(value); return Number.isFinite(ms) && ms >= 0 ? new Date(ms).toISOString() : null;
};
export const subscriptionFailureCode = error => CODES.has(error?.code) ? error.code : 'SUBSCRIPTION_FETCH_FAILED';
// Read-only GetUserStatus request with RequestMetadata (field 1) advertising ENABLE_USER_SUBSCRIPTION_TIER (529).
export const buildSubscriptionRequest = (clientType = 21) => lengthDelimited(
  1,
  buildRequestMetadata({
    clientType: Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? clientType : 21,
    uiSource: 1,
    languageCode: 'en',
    interfaceLanguageCode: 'en',
    subscriptionTierCapability: true,
  }),
);
export function safeSubscription(input) {
  const value = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const official = value.source === 'official' && value.provider === 'google-robin' && value.rpc === 'GetUserStatus';
  const nativeTier = official ? integer(value.nativeTier) : null, tier = TIERS[nativeTier] ?? 'unknown';
  const isForced = official && typeof value.isForced === 'boolean' ? value.isForced : null;
  const nativePromo = official ? integer(value.nativePromo) : null;
  let status = ['unqueried', 'ok', 'missing', 'error'].includes(value.status) ? value.status : 'unqueried';
  if (status === 'ok' && (!official || tier === 'unknown')) status = 'missing';
  return { source: official ? 'official' : 'unknown', provider: official ? 'google-robin' : null, rpc: official ? 'GetUserStatus' : null, status,
    tier, nativeTier, nativeTierName: nativeTier === null ? null : NAMES[nativeTier] ?? 'UNRECOGNIZED',
    nativePromo, promo: PROMOS[nativePromo] ?? null,
    // GetUserStatus does not establish billing/cancellation ownership details.
    nativeState: null, membershipStatus: 'unknown', isForced,
    updatedAt: timestamp(value.updatedAt), lastAttemptAt: timestamp(value.lastAttemptAt),
    errorCode: status === 'error' ? subscriptionFailureCode({ code: value.errorCode }) : null };
}
function decodeBoundedVarint(payload, max = 0x7fffffffn) {
  if (!payload.length || payload.length > 10 || (payload.at(-1) & 128)) throw Error();
  let value = 0n, shift = 0n;
  for (const byte of payload) { value |= BigInt(byte & 127) << shift; shift += 7n; }
  if (value > max) throw Error();
  return Number(value);
}
export function decodeSubscription(payload) {
  try {
    if (!Buffer.isBuffer(payload) || payload.length > 512 * 1024) throw Error();
    const fields = parse(payload); if (fields.length > 10000) throw Error();
    const scalar = (number, max) => {
      const found = fields.filter(field => field.number === number);
      if (!found.length) return null;
      if (found.length !== 1 || found[0].wire !== 0) throw Error();
      return decodeBoundedVarint(found[0].payload, max);
    };
    const nativeTier = scalar(SUBSCRIPTION_FIELDS.nativeTier);
    const nativePromo = scalar(SUBSCRIPTION_FIELDS.nativePromo);
    const forced = scalar(SUBSCRIPTION_FIELDS.isForced, 1n);
    const isForced = forced === null ? null : forced === 1;
    return safeSubscription({ source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: TIERS[nativeTier] ? 'ok' : 'missing', nativeTier, nativePromo, isForced });
  } catch { throw fault('INVALID_SUBSCRIPTION_METADATA', 502); }
}
