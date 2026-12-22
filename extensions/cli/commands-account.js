import { MODEL_SPECS, fixedThinkingLevelFor } from '../../src/openai-contract.mjs';
import { SUBSCRIPTION_LABELS, geminiHistoryLabel } from '../pi/provider.js';
import { emitCliError, usageError } from './cli-args.js';
import { promptClearAllConfirmation } from './cli-io.js';

// Shared unary account RPCs are bounded to <= 15s each (read-only).
export const HISTORY_RPC_TIMEOUT_MS = 10_000;
export const MAX_HISTORY_TIMEOUT_MS = 15_000;
export const HISTORY_CHECK_HINT_TIMEOUT_MS = 3_000;

// Printed on stderr only when this account explicitly has Gemini History OFF (never stdout/JSON/model text).
export const GEMINI_CLI_HISTORY_OFF_WARNING =
  'Warning: Gemini Apps Activity (History) is OFF for this account. Google forces Auto model selection when History is off, so explicit models (gemini-neon, gemini-helium, gemini-carbon) and youtube summary will fail until turned on at https://myactivity.google.com/product/gemini (gemini-auto, search, image, music and video still work).';

// Safe, code-only failure text: upstream details are never surfaced from these account RPCs.
export function historyErrorCode(error, fallback) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return /^[A-Z0-9_]{1,64}$/.test(code) ? code : fallback;
}

export async function resolveCliAccessToken(auth, signal, { expectedAccountEpoch } = {}) {
  let cred;
  try {
    if (typeof auth?.getValidCredential !== 'function') {
      throw Object.assign(new Error('missing credential store'), { code: 'ACCOUNT_LOGIN_REQUIRED' });
    }
    cred = await auth.getValidCredential({
      signal,
      ...(Number.isSafeInteger(expectedAccountEpoch) ? { expectedAccountEpoch } : {}),
    });
    if (
      Number.isSafeInteger(expectedAccountEpoch) &&
      Number.isSafeInteger(cred?.accountEpoch) &&
      cred.accountEpoch !== expectedAccountEpoch
    ) {
      throw Object.assign(
        new Error('Google Gemini account changed during conversation cleanup; aborting.'),
        { code: 'OAUTH_ACCOUNT_CHANGED' },
      );
    }
  } catch (err) {
    const code = historyErrorCode(err, 'ACCOUNT_LOGIN_REQUIRED');
    if (code === 'OAUTH_ACCOUNT_CHANGED' || code === 'OAUTH_LOGGED_OUT') {
      throw Object.assign(new Error(err?.message || `Google Gemini account changed (${code}).`), { code });
    }
    throw Object.assign(new Error(`No usable Google Gemini credentials (${code}). Run \`gemini-app login\` to sign in.`), { code });
  }
  const access = typeof cred?.access === 'string' ? cred.access : '';
  if (!access) {
    throw Object.assign(new Error('No usable Google Gemini credentials. Run `gemini-app login` to sign in.'), {
      code: 'ACCOUNT_LOGIN_REQUIRED',
    });
  }
  return access;
}

// Best-effort read-only check after login: warn on stderr only if History is explicitly OFF.
export async function warnIfHistoryOff({ auth, historyFetch, signal, stderr }) {
  try {
    const accessToken = await resolveCliAccessToken(auth, signal);
    const enabled = await historyFetch(accessToken, { signal, timeoutMs: HISTORY_CHECK_HINT_TIMEOUT_MS });
    if (enabled !== false || signal?.aborted) return;
    stderr?.write?.(`${GEMINI_CLI_HISTORY_OFF_WARNING}\n`);
  } catch {}
}

export async function handleCheckUpdate({ parsed, stdout, stderr, checkUpdates }) {
  if (parsed.positionals.length) {
    emitCliError(stderr, usageError('Usage: gemini-app check-update [--json]'), { json: parsed.json });
    return 2;
  }
  const info = await checkUpdates({ manual: true });
  const line = info.available == null ? 'Could not check npm.' :
    'Installed: ' + info.current + ' | Latest: ' + info.latest + (info.available ? ' | npm install -g gemini-app-cli@latest' : '');
  stdout.write((parsed.json ? JSON.stringify(info) : line) + '\n');
  return info.available == null ? 1 : 0;
}

export async function handleModels({ parsed, stdout }) {
  if (parsed.positionals.length) throw usageError('`models` does not accept positional arguments');
  const ids = Object.keys(MODEL_SPECS);
  const list = ids.map((id) => ({
    id,
    contextWindow: MODEL_SPECS[id]?.contextWindow ?? null,
    maxOutputTokens: MODEL_SPECS[id]?.maxTokens ?? null,
    thinking: MODEL_SPECS[id]?.reasoning === true,
    default: id === 'gemini-neon',
  }));
  if (parsed.json) {
    stdout.write(JSON.stringify({ ok: true, mode: 'oauth', models: list }, null, 2) + '\n');
  } else {
    for (const m of list) {
      const ctx = m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k` : '-';
      const tag = m.default ? ' (default)' : '';
      const think = m.thinking ? 'thinking' : fixedThinkingLevelFor(m.id) !== null ? `fixed level ${fixedThinkingLevelFor(m.id)}` : 'dynamic';
      stdout.write(`${m.id.padEnd(20)} ${ctx.padStart(5)} ctx  ${think}${tag}\n`);
    }
  }
  return 0;
}

export async function handleLogin({ parsed, auth, stdin, stdout, stderr, signal, historyFetch }) {
  if (parsed.positionals.length) throw usageError('`login` does not accept positional arguments');
  const result = await auth.login({
    remote: parsed.remote,
    acceptTerms: parsed.acceptTerms,
    signal,
    input: stdin,
    output: stderr,
  });
  const tierLabel = SUBSCRIPTION_LABELS[result.subscriptionTier] || result.subscriptionTier || 'Unknown';
  const who = result.accountEmail ? ` as ${result.accountEmail}` : '';
  stdout.write(`Signed in to Google Gemini${who} (tier: ${tierLabel}). Credentials saved to ${result.authPath}\n`);
  await warnIfHistoryOff({ auth, historyFetch, signal, stderr });
  return 0;
}

export async function handleLogout({ parsed, auth, stdout }) {
  if (parsed.positionals.length) throw usageError('`logout` does not accept positional arguments');
  const removed = auth.logout();
  if (parsed.json) {
    stdout.write(JSON.stringify({ ok: true, removed, authPath: auth.authPath }, null, 2) + '\n');
  } else {
    stdout.write(removed ? `Removed credentials at ${auth.authPath}\n` : 'No stored credentials found.\n');
  }
  return 0;
}

export async function handleStatus({ parsed, auth, stdout }) {
  if (parsed.positionals.length) throw usageError('`status` does not accept positional arguments');
  const info = auth.status();
  stdout.write(JSON.stringify(info, null, 2) + '\n');
  return info.signedIn ? 0 : 1;
}

export async function handleQuota({ parsed, handlers, stdout, stderr, signal }) {
  if (parsed.positionals.length) throw usageError('`quota` does not accept positional arguments');
  const res = await handlers.handleGeminiQuota(
    {},
    {
      signal,
      ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
    },
  );
  const text = res.content?.map((c) => c.text).join('\n') || '';
  if (res.isError) {
    emitCliError(stderr, new Error(text), { json: parsed.json });
    return 1;
  }
  if (parsed.json) {
    stdout.write(JSON.stringify({ ok: true, ...(res._meta || {}), text }, null, 2) + '\n');
  } else {
    stdout.write(`${text}\n`);
  }
  return 0;
}

export async function handleHistory({ parsed, auth, stdout, signal, historyFetch }) {
  if (parsed.positionals.length > 1) {
    throw usageError('`history` accepts at most one action: status');
  }
  const action = (parsed.positionals[0] || 'status').trim().toLowerCase();
  if (action !== 'status') {
    throw usageError(`Unsupported history action "${parsed.positionals[0]}". Usage: gemini-app history [status] (read-only; manage at https://myactivity.google.com/product/gemini)`);
  }
  if (parsed.timeoutMs !== undefined && parsed.timeoutMs > MAX_HISTORY_TIMEOUT_MS) {
    throw usageError(
      `Option --timeout for \`history\` supports at most ${MAX_HISTORY_TIMEOUT_MS / 1000} seconds (bounded account RPC)`,
    );
  }
  const rpcTimeoutMs = parsed.timeoutMs ?? HISTORY_RPC_TIMEOUT_MS;
  const accessToken = await resolveCliAccessToken(auth, signal);
  let value;
  try {
    value = await historyFetch(accessToken, { signal, timeoutMs: rpcTimeoutMs });
  } catch (err) {
    const code = historyErrorCode(err, 'HISTORY_CHECK_FAILED');
    throw Object.assign(new Error(`Gemini History could not be read (${code}).`), { code });
  }
  const enabled = typeof value === 'boolean' ? value : null;
  if (parsed.json) {
    stdout.write(
      JSON.stringify({ ok: true, history: geminiHistoryLabel(enabled).toLowerCase(), enabled }, null, 2) + '\n',
    );
  } else if (enabled === false) {
    stdout.write(`Gemini History: OFF (explicit models and YouTube require History ON; manage at https://myactivity.google.com/product/gemini)\n`);
  } else {
    stdout.write(`Gemini History: ${geminiHistoryLabel(enabled)}\n`);
  }
  return 0;
}

export async function handleConversations({
  parsed,
  auth,
  stdin,
  stdout,
  stderr,
  signal,
  listAllConversations,
  clearAllConversations,
}) {
  if (parsed.positionals.length !== 1) {
    throw usageError('Usage: gemini-app conversations <count|clear-all> [--yes] [--json] [--timeout <seconds>]');
  }
  const action = parsed.positionals[0].trim().toLowerCase();
  if (action !== 'count' && action !== 'clear-all') {
    throw usageError(`Unsupported conversations action "${parsed.positionals[0]}". Usage: gemini-app conversations <count|clear-all>`);
  }
  if (parsed.timeoutMs !== undefined && parsed.timeoutMs > MAX_HISTORY_TIMEOUT_MS) {
    throw usageError(
      `Option --timeout for \`conversations\` supports at most ${MAX_HISTORY_TIMEOUT_MS / 1000} seconds (bounded account RPC)`,
    );
  }
  const rpcTimeoutMs = parsed.timeoutMs ?? HISTORY_RPC_TIMEOUT_MS;
  if (action === 'count') {
    if (parsed.yes) {
      throw usageError('Option --yes is only valid with `gemini-app conversations clear-all`');
    }
    const accessToken = await resolveCliAccessToken(auth, signal);
    const res = await listAllConversations(accessToken, { signal, timeoutMs: rpcTimeoutMs });
    if (!res?.ok) {
      const code = historyErrorCode(res, 'CLEANUP_LIST_FAILED');
      throw Object.assign(new Error(`Gemini conversations could not be listed (${code}).`), { code });
    }
    const count = Array.isArray(res.conversations) ? res.conversations.length : 0;
    const truncated = Boolean(res.truncated);
    const pages = Number.isInteger(res.pages) ? res.pages : 0;
    if (parsed.json) {
      stdout.write(JSON.stringify({ ok: true, count, truncated, pages }, null, 2) + '\n');
    } else {
      stdout.write(`Gemini conversations: ${count}${truncated ? ' (truncated; more exist upstream)' : ''}\n`);
    }
    return 0;
  }

  // action === 'clear-all'
  const initialStatus = typeof auth?.status === 'function' ? auth.status() : null;
  const expectedAccountEpoch = Number.isSafeInteger(initialStatus?.accountEpoch)
    ? initialStatus.accountEpoch
    : undefined;
  if (!parsed.yes) {
    if (!stdin?.isTTY) {
      throw usageError('Refusing to clear all Gemini conversations without interactive TTY confirmation. Re-run with --yes to confirm.');
    }
    const confirmed = await promptClearAllConfirmation({ stdin, stderr, signal });
    if (!confirmed) {
      throw Object.assign(new Error('Aborted: confirmation did not match "DELETE ALL".'), { code: 'CONFIRMATION_CANCELLED' });
    }
  }
  let authMismatchErr = null;
  const res = await clearAllConversations({
    getAccessToken: async () => {
      try {
        return await resolveCliAccessToken(auth, signal, { expectedAccountEpoch });
      } catch (err) {
        if (err?.code === 'OAUTH_ACCOUNT_CHANGED' || err?.code === 'OAUTH_LOGGED_OUT') {
          authMismatchErr = err;
        }
        throw err;
      }
    },
    signal,
    timeoutMs: rpcTimeoutMs,
  });
  const discovered = res?.discovered ?? 0;
  const attempted = res?.attempted ?? 0;
  const deleted = res?.deleted ?? 0;
  const skippedActive = res?.skippedActive ?? 0;
  const failed = res?.failed ?? 0;
  const remaining = res?.remaining ?? 0;
  const verified = Boolean(res?.verified);
  const truncated = Boolean(res?.truncated);
  if (!res?.ok) {
    const effectiveRes =
      authMismatchErr && (!res?.code || res.code === 'CLEANUP_INVALID_CREDENTIAL')
        ? { ...res, code: authMismatchErr.code }
        : res;
    const code = historyErrorCode(effectiveRes, 'CLEANUP_FAILED');
    const message = `Failed to clear all Gemini conversations (${code}): deleted=${deleted}, failed=${failed}, remaining=${remaining}, verified=${verified}`;
    if (parsed.json) {
      stderr.write(
        JSON.stringify({
          ok: false,
          code,
          error: message,
          discovered,
          attempted,
          deleted,
          skippedActive,
          failed,
          remaining,
          verified,
          truncated,
        }) + '\n',
      );
    } else {
      stderr.write(`Error: ${message}\n`);
    }
    return 1;
  }
  if (parsed.json) {
    stdout.write(
      JSON.stringify(
        {
          ok: true,
          discovered,
          attempted,
          deleted,
          skippedActive,
          failed,
          remaining,
          verified,
          truncated,
        },
        null,
        2,
      ) + '\n',
    );
  } else {
    stdout.write(
      `Cleared Gemini conversations: deleted=${deleted}, failed=${failed}, remaining=${remaining}, verified=${verified}\n`,
    );
  }
  return 0;
}
