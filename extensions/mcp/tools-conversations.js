import {
  listAllNativeConversations as defaultListAllNativeConversations,
  clearAllNativeConversations as defaultClearAllNativeConversations,
} from '../../src/gateway/native-conversation-cleanup.mjs';
import { CONNECTION_MODE_GATEWAY } from './settings.js';
import { readDirectAccountEpoch, isDirectRouteActive } from './tools-privacy.js';

export function createConversationUiActions({
  authManager,
  settingsStore,
  serverInstanceId,
  assertDirectAccountActionAllowed,
  buildAccountStructuredState,
  listAllConversations = defaultListAllNativeConversations,
  clearAllConversations = defaultClearAllNativeConversations,
  conversationAutoCleanup,
  autoCleanupAccountId,
  getActiveDirectTurns = () => 0,
  rpcTimeoutMs = 15_000,
  now = Date.now,
}) {
  let conversationsSnapshot = null; // { accountEpoch, checked, count, truncated, checkedAt, lastClear }
  let conversationsBusy = false;

  function isBusy() {
    return conversationsBusy;
  }

  function clearSnapshot() {
    conversationsSnapshot = null;
  }

  function directAccountEpoch() {
    return readDirectAccountEpoch(authManager);
  }

  function directRouteActive() {
    return isDirectRouteActive(settingsStore);
  }

  function conversationsStatusSnapshot() {
    const settingsState = settingsStore.readState();
    if (settingsState.corrupt || settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return { checked: false, count: null, truncated: false, checkedAt: null, lastClear: null };
    }
    const st = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    if (!st.signedIn) return { checked: false, count: null, truncated: false, checkedAt: null, lastClear: null };
    const epoch = Number.isSafeInteger(st.accountEpoch) ? st.accountEpoch : 0;
    if (!conversationsSnapshot || conversationsSnapshot.accountEpoch !== epoch) {
      return { checked: false, count: null, truncated: false, checkedAt: null, lastClear: null };
    }
    return {
      checked: conversationsSnapshot.checked === true,
      count: typeof conversationsSnapshot.count === 'number' ? conversationsSnapshot.count : null,
      truncated: Boolean(conversationsSnapshot.truncated),
      checkedAt: conversationsSnapshot.checkedAt || null,
      lastClear: conversationsSnapshot.lastClear || null,
    };
  }

  function gatewayConversationsResult(settingsState = settingsStore.readState()) {
    const msg = 'Gemini conversations for Gateway pool accounts are managed in the Gateway Admin Panel → Accounts. While Gateway connection mode is active this panel does not query or clear any Google account.';
    return {
      isError: true,
      content: [{ type: 'text', text: `[GATEWAY_MODE_ACTIVE] ${msg}` }],
      structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
    };
  }

  function conversationsBusyResult(settingsState, message) {
    const msg = message || 'Another Gemini conversations operation is still running. Wait for it to finish, then try again.';
    return {
      isError: true,
      content: [{ type: 'text', text: `[CONVERSATIONS_BUSY] ${msg}` }],
      structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
    };
  }

  function conversationsAccountChangedResult(message, settingsState) {
    const msg = message || 'Active Google account or connection route changed. Review the signed-in account and try again.';
    return {
      isError: true,
      content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
      structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
    };
  }

  async function handleCountConversations({ signal } = {}) {
    const settingsState = settingsStore.readState();
    if (!settingsState.corrupt && settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return gatewayConversationsResult(settingsState);
    }
    assertDirectAccountActionAllowed('count_conversations');
    const { st, epoch, epochKnown } = directAccountEpoch();
    if (!st.signedIn) {
      const msg = 'Not signed in to Google Gemini, so Gemini conversations cannot be counted.';
      return {
        isError: true,
        content: [{ type: 'text', text: `[MCP_AUTH_REQUIRED] ${msg}` }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
      };
    }
    if (conversationsBusy) return conversationsBusyResult(settingsState);
    if (getActiveDirectTurns() > 0) {
      return conversationsBusyResult(
        settingsState,
        'Cannot count conversations while a direct Gemini generation is active; wait for it to finish and retry.',
      );
    }
    conversationsBusy = true;
    try {
      const cred = await authManager.getValidCredential({ signal, ...(epochKnown ? { expectedAccountEpoch: epoch } : {}) });
      if (signal?.aborted) {
        throw Object.assign(new Error('Gemini conversations count was cancelled.'), { code: 'CLEANUP_ABORTED', status: 499 });
      }
      const credEpochMismatch = Number.isSafeInteger(cred?.accountEpoch) && epochKnown && cred.accountEpoch !== epoch;
      const before = directAccountEpoch();
      if (!directRouteActive() || credEpochMismatch || !before.st.signedIn || (epochKnown && (!before.epochKnown || before.epoch !== epoch))) {
        conversationsSnapshot = null;
        return conversationsAccountChangedResult(null, settingsStore.readState());
      }
      const res = await listAllConversations(cred.access, { signal, timeoutMs: rpcTimeoutMs });
      if (signal?.aborted) {
        throw Object.assign(new Error('Gemini conversations count was cancelled.'), { code: 'CLEANUP_ABORTED', status: 499 });
      }
      const after = directAccountEpoch();
      if (!directRouteActive() || credEpochMismatch || !after.st.signedIn || (epochKnown && (!after.epochKnown || after.epoch !== epoch))) {
        conversationsSnapshot = null;
        return conversationsAccountChangedResult(
          'Active Google account or connection route changed while counting Gemini conversations. Check the current account again.',
          settingsStore.readState(),
        );
      }
      if (!res?.ok) {
        const code = typeof res?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(res.code) ? res.code : 'CLEANUP_LIST_FAILED';
        throw Object.assign(new Error(`Gemini conversations could not be listed (${code}).`), { code, status: 502 });
      }
      const count = Array.isArray(res.conversations) ? res.conversations.length : 0;
      const truncated = Boolean(res.truncated);
      const checkedAt = new Date(now()).toISOString();
      conversationsSnapshot = {
        accountEpoch: epoch,
        checked: true,
        count,
        truncated,
        checkedAt,
        lastClear: null,
      };
      const notice = `Saved Gemini conversations on this Google account: ${count}${truncated ? ' (listing truncated at limit)' : ''}.`;
      return {
        content: [{ type: 'text', text: notice }],
        structuredContent: buildAccountStructuredState({
          settingsState: settingsStore.readState(),
          includeLoginUrl: false,
          notice,
          noticeKind: 'info',
        }),
      };
    } finally {
      conversationsBusy = false;
    }
  }

  async function handleClearAllConversations(args = {}, { signal } = {}) {
    const settingsState = settingsStore.readState();
    if (!settingsState.corrupt && settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return gatewayConversationsResult(settingsState);
    }
    assertDirectAccountActionAllowed('clear_all_conversations');
    if (args?.confirmed !== true) {
      throw Object.assign(new Error('Explicit user confirmation (`confirmed: true`) is required to clear all Gemini conversations.'), {
        code: 'INVALID_CONVERSATIONS_CONFIRMATION',
      });
    }
    const expectedAccountEpoch = args?.expected_account_epoch;
    if (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0) {
      throw Object.assign(new Error('Expected account snapshot (`expected_account_epoch`) is required to clear all Gemini conversations.'), {
        code: 'INVALID_CONVERSATIONS_CONFIRMATION',
      });
    }
    const expectedServerInstanceId = args?.expected_server_instance_id;
    if (typeof expectedServerInstanceId !== 'string' || !expectedServerInstanceId) {
      throw Object.assign(new Error('Expected MCP server snapshot (`expected_server_instance_id`) is required to clear all Gemini conversations.'), {
        code: 'INVALID_CONVERSATIONS_CONFIRMATION',
      });
    }
    if (expectedServerInstanceId !== serverInstanceId) {
      const msg = 'MCP server reconnected since this panel loaded. Review the active account and try again.';
      return {
        isError: true,
        content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
      };
    }
    const { st, epoch, epochKnown } = directAccountEpoch();
    if (!st.signedIn) {
      const msg = 'Not signed in to Google Gemini, so conversations cannot be cleared.';
      return {
        isError: true,
        content: [{ type: 'text', text: `[MCP_AUTH_REQUIRED] ${msg}` }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
      };
    }
    if (!epochKnown) {
      throw Object.assign(new Error('Active Google account snapshot is unavailable; refresh the panel and try again.'), {
        code: 'INVALID_CONVERSATIONS_CONFIRMATION',
      });
    }
    if (epoch !== expectedAccountEpoch) {
      conversationsSnapshot = null;
      return conversationsAccountChangedResult(
        'Active Google account changed before conversations could be cleared. Review the current account and try again.',
        settingsState,
      );
    }
    if (conversationsBusy) return conversationsBusyResult(settingsState);
    if (getActiveDirectTurns() > 0) {
      return conversationsBusyResult(
        settingsState,
        'Cannot clear all conversations while a direct Gemini generation is active; wait for it to finish and retry.',
      );
    }
    conversationsBusy = true;
    try {
      const cred = await authManager.getValidCredential({ signal, expectedAccountEpoch: epoch });
      if (signal?.aborted) {
        throw Object.assign(new Error('Clearing Gemini conversations was cancelled.'), { code: 'CLEANUP_ABORTED', status: 499 });
      }
      const credEpochMismatch = Number.isSafeInteger(cred?.accountEpoch) && cred.accountEpoch !== epoch;
      const before = directAccountEpoch();
      if (!directRouteActive() || credEpochMismatch || !before.st.signedIn || !before.epochKnown || before.epoch !== epoch) {
        conversationsSnapshot = null;
        return conversationsAccountChangedResult(
          'Active Google account changed before conversations could be cleared.',
          settingsStore.readState(),
        );
      }
      conversationsSnapshot = null;
      const res = await clearAllConversations({
        getAccessToken: async () => {
          const latest = directAccountEpoch();
          if (!directRouteActive() || !latest.st.signedIn || !latest.epochKnown || latest.epoch !== epoch) {
            return null;
          }
          const latestCred = await authManager.getValidCredential({ signal, expectedAccountEpoch: epoch });
          const postCred = directAccountEpoch();
          const mismatch = Number.isSafeInteger(latestCred?.accountEpoch) && latestCred.accountEpoch !== epoch;
          if (!directRouteActive() || mismatch || !postCred.st.signedIn || !postCred.epochKnown || postCred.epoch !== epoch) {
            return null;
          }
          return typeof latestCred?.access === 'string' && latestCred.access ? latestCred.access : null;
        },
        signal,
        timeoutMs: rpcTimeoutMs,
      });
      if (signal?.aborted) {
        throw Object.assign(new Error('Clearing Gemini conversations was cancelled.'), { code: 'CLEANUP_ABORTED', status: 499 });
      }
      const after = directAccountEpoch();
      if (!directRouteActive() || !after.st.signedIn || !after.epochKnown || after.epoch !== epoch) {
        conversationsSnapshot = null;
        return conversationsAccountChangedResult(
          'Active Google account or connection route changed while clearing Gemini conversations. Verify the current account.',
          settingsStore.readState(),
        );
      }
      const discovered = res?.discovered ?? 0;
      const attempted = res?.attempted ?? 0;
      const deleted = res?.deleted ?? 0;
      const skippedActive = res?.skippedActive ?? 0;
      const failed = res?.failed ?? 0;
      const remaining = res?.remaining ?? 0;
      const verified = Boolean(res?.verified);
      const truncated = Boolean(res?.truncated);
      const ok = res?.ok === true;
      const code = typeof res?.code === 'string' && res.code ? res.code : null;
      const checkedAt = new Date(now()).toISOString();
      conversationsSnapshot = {
        accountEpoch: epoch,
        checked: verified,
        count: verified ? remaining : null,
        truncated,
        checkedAt,
        lastClear: {
          ok,
          discovered,
          attempted,
          deleted,
          skippedActive,
          failed,
          remaining,
          verified,
          truncated,
          code,
          at: checkedAt,
        },
      };
      if (ok) {
        conversationAutoCleanup.removeAccount(autoCleanupAccountId({ accountEpoch: epoch }));
        const notice = `Cleared Gemini conversations: deleted ${deleted}, failed ${failed}, remaining ${remaining}, verified ${verified}.`;
        return {
          content: [{ type: 'text', text: notice }],
          structuredContent: buildAccountStructuredState({
            settingsState: settingsStore.readState(),
            includeLoginUrl: false,
            notice,
            noticeKind: 'ok',
          }),
        };
      }
      const errCode = code && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'CLEANUP_FAILED';
      const msg = `Failed to clear all Gemini conversations (${errCode}): deleted ${deleted}, failed ${failed}, remaining ${remaining}, verified ${verified}.`;
      return {
        isError: true,
        content: [{ type: 'text', text: `[${errCode}] ${msg}` }],
        structuredContent: buildAccountStructuredState({
          settingsState: settingsStore.readState(),
          includeLoginUrl: false,
          errorMessage: msg,
        }),
      };
    } finally {
      conversationsBusy = false;
    }
  }

  return {
    isBusy,
    clearSnapshot,
    conversationsStatusSnapshot,
    handleCountConversations,
    handleClearAllConversations,
  };
}
