import { sortQuotaUsageRows } from './quota.mjs';

const TIER_SORT_ORDER = Object.freeze({
  ultra_neon: 0,
  ultra: 1,
  pro: 2,
  plus: 3,
  free: 4,
  unknown: 5,
});

function tierSortRank(tier) {
  return Object.hasOwn(TIER_SORT_ORDER, tier) ? TIER_SORT_ORDER[tier] : 99;
}

function normalizeQuotaWindowKey(rawLabel) {
  return typeof rawLabel === 'string'
    ? rawLabel.normalize('NFKC').trim().toLowerCase().replace(/[\s_-]+/g, ' ')
    : '';
}

function classifyPublicQuotaWindow(rawLabel, unknownIndex) {
  const key = normalizeQuotaWindowKey(rawLabel);
  if (key === 'current usage') return { key: 'current usage', label: 'Current usage', isUnknown: false };
  if (key === 'weekly limit') return { key: 'weekly limit', label: 'Weekly limit', isUnknown: false };
  return {
    key: `usage window ${unknownIndex}`,
    label: `Usage window ${unknownIndex}`,
    isUnknown: true,
  };
}

function remainingPercentFromUsageRow(row) {
  const pct = row?.providerPercent;
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  if (row?.percentMeaning === 'remaining') return Math.max(0, Math.min(100, pct));
  if (row?.percentMeaning === 'used') return Math.max(0, Math.min(100, 100 - pct));
  return null;
}

function isDisabledPoolAccount(acc) {
  return (
    acc?.enabled === false ||
    (typeof acc?.status === 'string' && acc.status.trim().toLowerCase() === 'disabled')
  );
}

/** Sanitized structured per-tier pool quota summary for Gateway POST /mcp.
 * Excludes disabled accounts so their headcount and stale quota snapshots do
 * not pollute active pool totals or per-tier averages. Never blends different
 * subscription tiers into one average, and never exposes emails, labels,
 * tokens, or account IDs.
 */
export function buildGatewayPoolQuotaSummary({ overviewData, accountsList = [], routableModels = null } = {}) {
  const avail = overviewData?.availability || {};
  const enabledAccounts = (Array.isArray(accountsList) ? accountsList : []).filter(
    (acc) => acc && typeof acc === 'object' && !isDisabledPoolAccount(acc),
  );
  const tierGroups = new Map();
  let snapshotCount = 0;

  for (const acc of enabledAccounts) {
    const rawTier = typeof acc?.subscription?.tier === 'string' && acc.subscription.tier.trim()
      ? acc.subscription.tier.trim().toLowerCase()
      : 'unknown';
    let group = tierGroups.get(rawTier);
    if (!group) {
      group = {
        tier: rawTier,
        accountCount: 0,
        snapshotCount: 0,
        windowsByKey: new Map(),
        remainingSum: 0,
        remainingCount: 0,
        remainingMin: null,
      };
      tierGroups.set(rawTier, group);
    }
    group.accountCount += 1;

    const q = acc?.quota;
    const pct = q?.remainingPercent;
    const usageRows = Array.isArray(q?.usageRows) ? q.usageRows : [];
    const hasRows = usageRows.length > 0;
    const hasBudgets = Array.isArray(q?.budgets) && q.budgets.length > 0;
    const hasNumericRemaining = typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 && pct <= 100;
    const hasOfficialSnapshot = Boolean(q && (hasNumericRemaining || hasRows || hasBudgets || q.source === 'official'));
    if (hasOfficialSnapshot) {
      snapshotCount += 1;
      group.snapshotCount += 1;
    }

    if (hasRows) {
      const seenWindowKeysForAccount = new Set();
      let unknownWindowIdx = 0;
      for (const row of sortQuotaUsageRows(usageRows)) {
        const rem = remainingPercentFromUsageRow(row);
        if (rem === null) continue;
        const classified = classifyPublicQuotaWindow(row?.label, unknownWindowIdx + 1);
        if (classified.isUnknown) unknownWindowIdx += 1;
        const { key, label } = classified;
        if (seenWindowKeysForAccount.has(key)) continue;
        seenWindowKeysForAccount.add(key);
        let win = group.windowsByKey.get(key);
        if (!win) {
          win = { label, sum: 0, count: 0, min: rem, max: rem };
          group.windowsByKey.set(key, win);
        }
        win.sum += rem;
        win.count += 1;
        if (rem < win.min) win.min = rem;
        if (rem > win.max) win.max = rem;
      }
    }

    if (hasNumericRemaining) {
      const clamped = Math.max(0, Math.min(100, pct));
      group.remainingSum += clamped;
      group.remainingCount += 1;
      group.remainingMin = group.remainingMin === null ? clamped : Math.min(group.remainingMin, clamped);
    }
  }

  const tiers = [...tierGroups.values()]
    .sort((a, b) => (tierSortRank(a.tier) - tierSortRank(b.tier)) || a.tier.localeCompare(b.tier))
    .map((group) => {
      const rawWindows = [...group.windowsByKey.values()].map((win) => {
        const avg = Math.max(0, Math.min(100, Math.round(win.sum / win.count)));
        const min = Math.max(0, Math.min(avg, Math.round(win.min)));
        const max = Math.max(avg, Math.min(100, Math.round(win.max)));
        return {
          label: win.label,
          accountCount: win.count,
          avgRemainingPercent: avg,
          minRemainingPercent: min,
          maxRemainingPercent: max,
        };
      });
      const windows = sortQuotaUsageRows(rawWindows).slice(0, 16);
      const remAvg = group.remainingCount > 0 ? Math.max(0, Math.min(100, Math.round(group.remainingSum / group.remainingCount))) : null;
      const remMin = group.remainingCount > 0 && group.remainingMin !== null
        ? Math.max(0, Math.min(remAvg, Math.round(group.remainingMin)))
        : null;
      return {
        tier: group.tier,
        accountCount: group.accountCount,
        snapshotCount: group.snapshotCount,
        windows,
        remainingPercentAvg: remAvg,
        remainingPercentMin: remMin,
        remainingPercentCount: group.remainingCount,
      };
    });

  const normalizedRoutableModels = Array.isArray(routableModels)
    ? [...new Set(routableModels.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
    : null;

  return {
    version: typeof overviewData?.version === 'string' && overviewData.version ? overviewData.version : 'unknown',
    ready: Boolean(overviewData?.ready),
    eligibleAccounts: Number.isFinite(avail.eligibleAccounts) ? avail.eligibleAccounts : 0,
    totalAccounts: enabledAccounts.length,
    verifiedAccounts: Number.isFinite(avail.verifiedAccounts) ? avail.verifiedAccounts : 0,
    snapshotCount,
    tiers,
    ...(normalizedRoutableModels !== null ? { routableModels: normalizedRoutableModels } : {}),
  };
}

/** Format an already-built sanitized pool summary into human-readable text. */
export function formatGatewayPoolQuotaText(summary) {
  const lines = [
    `Gemini App2API Pool Status (v${summary.version})`,
    `- Ready: ${summary.ready ? 'yes' : 'no'}`,
    `- Eligible accounts: ${summary.eligibleAccounts} / ${summary.totalAccounts} total (${summary.verifiedAccounts} verified)`,
  ];
  if (summary.tiers.length) {
    lines.push(`- Subscription tiers: ${summary.tiers.map((t) => `${t.tier}: ${t.accountCount}`).join(', ')}`);
  }
  if (summary.snapshotCount > 0) {
    lines.push(`- Saved quota snapshots: ${summary.snapshotCount} account(s) recorded`);
    for (const t of summary.tiers) {
      if (t.windows.length > 0) {
        const winParts = t.windows.map((w) => {
          const cov = w.accountCount < t.accountCount ? ` [${w.accountCount}/${t.accountCount}]` : '';
          return w.accountCount > 1
            ? `${w.label}${cov} avg ${w.avgRemainingPercent}% (min ${w.minRemainingPercent}%)`
            : `${w.label}${cov} ${w.avgRemainingPercent}% left`;
        });
        const tierCov = t.snapshotCount < t.accountCount ? `${t.snapshotCount}/${t.accountCount} acc` : `${t.snapshotCount} acc`;
        lines.push(`- Quota [${t.tier}] (${tierCov}): ${winParts.join(', ')}`);
      } else if (
        t.remainingPercentCount > 0 &&
        typeof t.remainingPercentAvg === 'number' &&
        Number.isFinite(t.remainingPercentAvg)
      ) {
        const tierCov = t.remainingPercentCount < t.accountCount ? `${t.remainingPercentCount}/${t.accountCount} acc` : `${t.remainingPercentCount} acc`;
        const remMin = typeof t.remainingPercentMin === 'number' && Number.isFinite(t.remainingPercentMin)
          ? t.remainingPercentMin
          : t.remainingPercentAvg;
        const remPart = t.remainingPercentCount > 1
          ? `avg ${t.remainingPercentAvg}% (min ${remMin}%)`
          : `${t.remainingPercentAvg}% left`;
        lines.push(`- Quota [${t.tier}] (${tierCov}): ${remPart}`);
      }
    }
  } else {
    lines.push('- Saved quota snapshots: none recorded yet (refresh in /admin Accounts to fetch live Google usage)');
  }
  return lines.join('\n');
}

/** Sanitized pool-level quota summary text for Gateway POST /mcp (per-tier breakdown, never blending tiers). */
export function formatGatewayPoolQuotaSummary({ overviewData, accountsList = [] } = {}) {
  return formatGatewayPoolQuotaText(buildGatewayPoolQuotaSummary({ overviewData, accountsList }));
}
