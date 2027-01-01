// Bounded account RPCs. No generation or retries. Only explicit verified History & Memory setters write.
import { robinUnary as accountRpc, ROBIN_ORIGIN } from './native-unary.mjs';
import { lengthDelimited as message, varintField, parse } from '../../native-wire/protobuf.mjs';
import { buildRequestMetadata, NATIVE_VERSION } from '../../native-wire/robin-current.mjs';
import { buildSubscriptionRequest } from './subscription.mjs';
export const SUBSCRIPTION_ORIGIN = ROBIN_ORIGIN;
export const SUBSCRIPTION_RPC = '/assistant.mobile.robin.RobinService/GetUserStatus';
const failure = (code, status = 502) => Object.assign(new Error(code), { code, status });
export function fetchGoogleSubscription(accessToken, options) {
  const clientType = options?.clientType;
  return accountRpc(accessToken, SUBSCRIPTION_RPC, buildSubscriptionRequest(clientType), options);
}

// Robin UserPreferences:
// - field 5 (bard_activity_enabled): Gemini Apps Activity / History (read + explicit confirmed write).
// - field 78 (enable_personal_context_gemini): Gemini App Settings -> Personal Intelligence -> Memory (read + explicit confirmed write).
// - field 185 (enable_visible_watermark): Gemini App Settings -> Media Watermark (visible corner logo; read + explicit confirmed write).
const HISTORY = { field: 5, path: 'bard_activity_enabled', code: 'HISTORY' };
const MEMORY = { field: 78, path: 'enable_personal_context_gemini', code: 'MEMORY' };
const WATERMARK = { field: 185, path: 'enable_visible_watermark', code: 'WATERMARK' };
const preferenceMask = (pref) => message(1, Buffer.from(pref.path));
const preferenceMetadata = (clientType = 21) => buildRequestMetadata({
  clientType: Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? clientType : 21,
  clientVersion: NATIVE_VERSION,
  uiSource: 1,
  languageCode: 'en',
  interfaceLanguageCode: 'en',
});

async function readPreference(accessToken, pref, options) {
  const request = Buffer.concat([message(1, preferenceMask(pref)), message(2, preferenceMetadata(options?.clientType))]);
  const { payload } = await accountRpc(accessToken, '/assistant.mobile.robin.RobinService/ReadUserPreferences', request, options);
  try {
    const preferences = parse(payload).filter(f => f.number === 1);
    if (!preferences.length) return null;
    if (preferences.length !== 1 || preferences[0].wire !== 2) throw Error();
    const flags = parse(preferences[0].payload).filter(f => f.number === pref.field);
    if (!flags.length) return null; // Absence is not evidence of an explicit opt-out.
    const [flag] = flags;
    if (flags.length !== 1 || flag.wire !== 0 || flag.payload.length !== 1 || flag.payload[0] > 1) throw Error();
    return flag.payload[0] === 1;
  } catch { throw failure(`INVALID_${pref.code}_PREFERENCE`); }
}

async function writePreference(accessToken, pref, enabled, options) {
  if (typeof enabled !== 'boolean') throw failure(`INVALID_${pref.code}_SETTING`, 400);
  // Single-field write only. Never send back a fetched preferences object. Explicitly encode false as 0.
  const request = Buffer.concat([
    message(1, varintField(pref.field, Number(enabled))),
    message(2, preferenceMask(pref)),
    message(3, preferenceMetadata(options?.clientType)),
  ]);
  const { payload } = await accountRpc(accessToken, '/assistant.mobile.robin.RobinService/UpdateUserPreferences', request, options);
  // updateResult: UNKNOWN=0, SUCCESS=1, FAILURE=2. Never expose displayMessage.
  let results;
  try {
    results = parse(payload).filter(f => f.number === 1);
  } catch {
    throw failure(`${pref.code}_UPDATE_UNCONFIRMED`);
  }
  if (results.length !== 1 || results[0].wire !== 0 || !results[0].payload.equals(Buffer.from([1]))) {
    throw failure(`${pref.code}_UPDATE_UNCONFIRMED`);
  }
}

export const fetchGoogleHistory = (accessToken, options) => readPreference(accessToken, HISTORY, options);
export const updateGoogleHistory = (accessToken, enabled, options) => writePreference(accessToken, HISTORY, enabled, options);
export const fetchGoogleMemory = (accessToken, options) => readPreference(accessToken, MEMORY, options);
export const updateGoogleMemory = (accessToken, enabled, options) => writePreference(accessToken, MEMORY, enabled, options);
export const fetchGoogleWatermark = (accessToken, options) => readPreference(accessToken, WATERMARK, options);
export const updateGoogleWatermark = (accessToken, enabled, options) => writePreference(accessToken, WATERMARK, enabled, options);
