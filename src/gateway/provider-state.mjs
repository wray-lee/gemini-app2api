import { ATTRIBUTION_TESTS, MODEL_MODES, NATIVE_MODELS, hasFastAttribution, requiresAttribution, hasExpectedAttribution, providerStateKey } from "../openai-contract.mjs";
import { safeAccountError } from "./native-evidence.mjs";
import {
  safeSubscription,
  isNeonExcludedTier,
  isCarbonExcludedTier,
  isHeliumExcludedTier,
  isStandardImageTier,
  isHighResImageTier,
} from "./subscription.mjs";
export { NATIVE_MODELS as ACCOUNT_MODELS };
export { hasFastAttribution };
export const hasNeonAttribution = (value) => ATTRIBUTION_TESTS.neon(value);
export const hasCarbonAttribution = (value) => ATTRIBUTION_TESTS.carbon(value);
function confirmedSubscription(account) {
  // safeSubscription normalizes untrusted sources and unknown tiers away from "ok".
  const sub = safeSubscription(account?.subscription);
  return sub.status === 'ok' ? sub : null;
}
export function confirmedSubscriptionTier(account) {
  return confirmedSubscription(account)?.tier ?? 'unknown';
}
export function subscriptionPolicy(account) {
  const sub = confirmedSubscription(account);
  const jio = sub?.promo === 'jio';
  return {
    excludeCarbon: jio,
    skipImageUpscale: jio,
    standardImage: jio || isStandardImageTier(sub?.tier),
    highResImage: !jio && isHighResImageTier(sub?.tier),
    gatedCarbon: jio || isCarbonExcludedTier(sub?.tier),
  };
}
export function isConfirmedFreeSubscription(account) {
  return confirmedSubscriptionTier(account) === "free";
}
export function isConfirmedNeonExcludedSubscription(account) {
  return isNeonExcludedTier(confirmedSubscriptionTier(account));
}
export function isConfirmedHeliumExcludedSubscription(account) {
  return isHeliumExcludedTier(confirmedSubscriptionTier(account));
}
export function isConfirmedCarbonExcludedSubscription(account) {
  return subscriptionPolicy(account).gatedCarbon;
}
export function isConfirmedStandardImageSubscription(account) {
  return subscriptionPolicy(account).standardImage;
}
export function isConfirmedHighResImageSubscription(account) {
  return subscriptionPolicy(account).highResImage;
}
// Plan-gated models: routed only after a verified turn newer than the confirmed plan snapshot.
const isPlanGatedModel = (account, model) =>
  (model === "gemini-neon" && isConfirmedNeonExcludedSubscription(account)) ||
  (model === "gemini-carbon" && isConfirmedCarbonExcludedSubscription(account));
export function modelRoutingAllowed(account, model) {
  // Promotion policy takes precedence over any previously verified Carbon state.
  if (model === 'gemini-carbon' && subscriptionPolicy(account).excludeCarbon) return false;
  if (isPlanGatedModel(account, model)) {
    const state = account?.modelStates?.[model] ?? modelState(account, model);
    return state?.state === "verified";
  }
  return true;
}
// Published chat/Responses model eligibility. Confirmed Free accounts never route the published
// gemini-helium ID (thinking level 2, 256k) even with a verified FAST record: Free accounts use
// gemini-auto. Media generation reuses the 'gemini-helium' routing key
// purely as a tier-routing profile (Free is a valid media target), so media callers use
// modelRoutingAllowed through the pool routing key and never pass a published model.
export function publishedModelRoutingAllowed(account, model) {
  if (model === 'gemini-helium' && isConfirmedHeliumExcludedSubscription(account)) return false;
  return modelRoutingAllowed(account, model);
}
const time = (value) =>
  Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000;
function hasExpectedModeForModel(model, observedMode) {
  if (Object.hasOwn(MODEL_MODES, model)) return observedMode === MODEL_MODES[model];
  return model === "gemini-auto" && Number.isSafeInteger(observedMode) && observedMode >= 0 && observedMode <= 64;
}
const unchecked = () => ({
  state: "unverified",
  checkedAt: null,
  mode: null,
  errorCode: null,
});

// A server precondition rejection is not an OAuth login failure or a transient outage.
export function isProviderRejection(error) {
  const e = error?.nativeEvidence;
  return (
    e?.upstreamHttpStatus === 200 &&
    e?.grpcStatus === 9 &&
    e?.wireEnded === true
  );
}
export function modelState(account, model) {
  // One verification record per wire identity. A legacy FAST snapshot stays accepted until the first
  // canonical Helium result.
  const key = providerStateKey(model);
  const value = account.providerStates?.[key] ?? (key === 'gemini-helium' ? account.providerStates?.['gemini-hydrogen'] : undefined);
  const prior = safeAccountError(account.lastError);
  if (value?.state === "unverified") return unchecked();
  if (
    value?.state === "verified" &&
    time(value.checkedAt) &&
    hasExpectedModeForModel(model, value.mode) &&
    (!requiresAttribution(model) || value.attributionVerified === true)
  ) {
    if (
      prior?.code === "MODEL_DOWNGRADE_REJECTED" &&
      providerStateKey(prior.model) === key &&
      time(prior.at) &&
      prior.at >= value.checkedAt
    ) {
      return unchecked();
    }
    if (isPlanGatedModel(account, model)) {
      const subAt = Date.parse(account.subscription?.updatedAt || "");
      if (!Number.isFinite(subAt) || subAt >= value.checkedAt) {
        return unchecked();
      }
    }
    return {
      state: "verified",
      checkedAt: value.checkedAt,
      mode: value.mode,
      errorCode: null,
    };
  }
  if (
    value?.state === "rejected" &&
    time(value.checkedAt) &&
    value.upstreamHttpStatus === 200 &&
    value.grpcStatus === 9
  )
    return {
      state: "rejected",
      checkedAt: value.checkedAt,
      mode: null,
      errorCode: "NATIVE_PRECONDITION_REQUIRED",
    };
  // Migrate prior observed failures without requesting Google or pretending they succeeded.
  if (
    prior &&
    (!prior.model || providerStateKey(prior.model) === key) &&
    isProviderRejection(prior)
  )
    return {
      state: prior.model ? "rejected" : "blocked",
      checkedAt: prior.at,
      mode: null,
      errorCode: "NATIVE_PRECONDITION_REQUIRED",
      scope: prior.model ? "model" : "account",
    };
  return unchecked();
}
export function modelStates(account) {
  return Object.fromEntries(
    NATIVE_MODELS.map((model) => [model, modelState(account, model)]),
  );
}
export function verifiedState(model, result, now = Date.now()) {
  if (
    !NATIVE_MODELS.includes(model) ||
    result?.model !== model ||
    !hasExpectedModeForModel(model, result?.resolvedModeCategory) ||
    (requiresAttribution(model) && !hasExpectedAttribution(model, result.attribution))
  )
    return null;
  return {
    state: "verified",
    checkedAt: now,
    mode: result.resolvedModeCategory,
    ...(requiresAttribution(model) ? { attributionVerified: true } : {}),
  };
}
export function rejectedState(error) {
  if (!isProviderRejection(error)) return null;
  return {
    state: "rejected",
    checkedAt: error.at,
    upstreamHttpStatus: 200,
    grpcStatus: 9,
  };
}
