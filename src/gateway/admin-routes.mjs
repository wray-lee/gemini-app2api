import * as protocol from "../native-provider.mjs";
import { fixedThinkingLevelFor } from "../openai-contract.mjs";
import { fault } from "./state.mjs";
import { json, readJson, only } from "./http-utils.mjs";
import { buildSanitizedDiagnosticsSnapshot } from "./diagnostics-bundle.mjs";

const sensitiveMethods = new Set(["POST", "PATCH", "DELETE", "PUT"]);

export function createAdminRouteHandler({
  store,
  accounts,
  provider,
  pool,
  security,
  admission,
  continuationCache,
  conversationAutoCleanup,
  quotaRefreshJobs,
  checkUpdates,
  listAllConversations,
  clearAllConversations,
  getAccountAccessToken,
  auditEvent,
  invalidateProviderSessions,
  syncOutboundUserAgent,
  effectiveSettings,
  overview,
  execute,
  liveValidationLocked = false,
  state,
}) {
  const prefixCacheAdminSnapshot = () => {
    const snap = continuationCache.snapshot({
      enabled: store.settings().prefixCacheEnabled === true,
      includeAccounts: true,
    });
    const byId = new Map((snap.accounts || []).map((row) => [row.accountId, row]));
    const knownIds = new Set();
    const accountsList = store.data.accounts.map((a) => {
      knownIds.add(a.id);
      const stats = byId.get(a.id);
      return {
        accountId: a.id,
        entries: stats?.entries ?? 0,
        available: stats?.available ?? 0,
        leased: stats?.leased ?? 0,
        turns: stats?.turns ?? 0,
      };
    });
    for (const [accountId, stats] of byId.entries()) {
      if (!knownIds.has(accountId)) {
        accountsList.push({
          accountId,
          entries: stats.entries,
          available: stats.available,
          leased: stats.leased,
          turns: stats.turns,
        });
      }
    }
    accountsList.sort((a, b) => b.entries - a.entries || a.accountId.localeCompare(b.accountId));
    return { ...snap, accounts: accountsList, autoCleanup: conversationAutoCleanup.snapshot() };
  };

  return async function handleAdminRoute(req, res, { p, adminAllowedOrigins, isAdminHost, bodyBudget }) {
    if (req.method === "POST" && p === "/admin/api/login") {
      security.checkOrigin(req, adminAllowedOrigins);
      const body = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      only(body, ["password"]);
      const login = await security.login(
        body.password,
        req.socket.remoteAddress,
      );
      if (req.aborted || res.destroyed) return;
      res.setHeader("Set-Cookie", security.cookie(login.token));
      auditEvent("admin.login");
      return json(res, { csrf: login.csrf, authRequired: security.adminAuthRequired });
    }
    if (p === "/admin/api/session" && req.method === "GET") {
      let session = security.session(req);
      if (!session && !security.adminAuthRequired) {
        const remote = req.socket.remoteAddress;
        const loopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
        const site = req.headers["sec-fetch-site"];
        if (
          !loopback ||
          (req.headers.origin &&
            !adminAllowedOrigins.has(req.headers.origin)) ||
          (site && site === "cross-site")
        )
          throw fault("ORIGIN_REJECTED", 403);
        if (site && !["same-origin", "none"].includes(site)) throw fault("ORIGIN_REJECTED", 403);
        if (!isAdminHost) throw fault("HOST_REJECTED", 403);
        const bootstrap = security.issueSession(remote);
        res.setHeader("Set-Cookie", security.cookie(bootstrap.token));
        session = { csrf: bootstrap.csrf };
      }
      if (!session) throw fault("ADMIN_LOGIN_REQUIRED", 401);
      return json(res, { authenticated: true, csrf: session.csrf, authRequired: security.adminAuthRequired });
    }
    const session = sensitiveMethods.has(req.method)
      ? security.requireMutation(req, adminAllowedOrigins)
      : security.requireAdmin(req);
    if (p === "/admin/api/logout" && req.method === "POST") {
      security.logout(session);
      res.setHeader("Set-Cookie", security.cookie("", { clear: true }));
      auditEvent("admin.logout");
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/admin/api/updates/check') {
      const input = await readJson(req, 1024);
      if (req.aborted || res.destroyed) return;
      only(input, ['manual']);
      if (input.manual !== undefined && typeof input.manual !== 'boolean') throw fault('INVALID_REQUEST');
      return json(res, await checkUpdates({ manual: input.manual === true }));
    }
    if (req.method === "GET" && p === "/admin/api/overview")
      return json(res, overview());
    if (req.method === "GET" && p === "/admin/api/accounts")
      return json(res, { accounts: pool.snapshotAccounts() });
    if (req.method === 'POST' && p === '/admin/api/accounts/quota-refresh') {
      const input = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      only(input, ['trigger']);
      const result = quotaRefreshJobs.start(input);
      if (!result.reused) auditEvent('quota.batch.started', result.job.id);
      return json(res, result, 202);
    }
    const quotaJob = p.match(/^\/admin\/api\/accounts\/quota-refresh\/(quota_refresh_[a-f0-9-]{36})$/);
    if (quotaJob && req.method === 'GET') return json(res, { job: quotaRefreshJobs.get(quotaJob[1]) });
    if (req.method === "POST" && p === "/admin/api/accounts/login") {
      const b = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      only(b, ["label", "acceptTerms", "accountId", "oauthClient", "clientType"]);
      const result = await accounts.beginLogin(b.label, {
        acceptTerms: b.acceptTerms === undefined ? false : b.acceptTerms,
        ...(b.accountId !== undefined ? { accountId: b.accountId } : {}),
        ...(b.oauthClient !== undefined ? { oauthClient: b.oauthClient } : {}),
        ...(b.clientType !== undefined ? { clientType: b.clientType } : {}),
      });
      auditEvent("account.login.started");
      return json(res, result, 201);
    }
    const flow = p.match(
      /^\/admin\/api\/accounts\/login\/([a-zA-Z0-9-]+)$/,
    );
    if (flow && req.method === "GET")
      return json(res, accounts.flow(flow[1]));
    if (flow && req.method === "DELETE") {
      accounts.cancelFlow(flow[1]);
      auditEvent("account.login.cancelled");
      return json(res, { ok: true });
    }
    const flowCallback = p.match(
      /^\/admin\/api\/accounts\/login\/([a-zA-Z0-9-]+)\/callback$/,
    );
    if (flowCallback && req.method === "POST") {
      const b = await readJson(req, 8192);
      if (req.aborted || res.destroyed) return;
      if (
        !b ||
        typeof b !== "object" ||
        Array.isArray(b) ||
        Object.keys(b).some((k) => k !== "callbackUrl")
      ) {
        throw fault("INVALID_CALLBACK_URL", 400);
      }
      const result = await accounts.completeLogin(flowCallback[1], b.callbackUrl);
      if (req.aborted || res.destroyed) return;
      auditEvent("account.login.callback");
      return json(res, result);
    }
    const acceptTerms = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/terms\/accept$/);
    if (acceptTerms && req.method === 'POST') {
      const input = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      only(input, ['confirmed']);
      if (input.confirmed !== true) throw fault('CONFIRMATION_REQUIRED');
      const controller = new AbortController();
      const cancel = () => { if (!res.writableEnded) controller.abort(); };
      req.once('aborted', cancel); res.once('close', cancel); state.controllers.add(controller);
      if (req.aborted || res.destroyed) cancel();
      try {
        const terms = await accounts.acceptTerms(acceptTerms[1], { confirmed: true, signal: controller.signal });
        auditEvent('account.terms.accepted', acceptTerms[1]);
        return json(res, { terms, generationRequests: 0 });
      } finally {
        req.off('aborted', cancel); res.off('close', cancel); state.controllers.delete(controller);
      }
    }
    const identity = p.match(
      /^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/identity$/,
    );
    if (identity && req.method === "POST") {
      const body = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      only(body, []);
      const controller = new AbortController();
      const cancel = () => { if (!res.writableEnded) controller.abort(); };
      req.once("aborted", cancel); res.once("close", cancel); state.controllers.add(controller);
      if (req.aborted || res.destroyed) cancel();
      try {
        return json(res, await accounts.updateIdentity(identity[1], { signal: controller.signal }));
      } finally {
        req.off("aborted", cancel); res.off("close", cancel); state.controllers.delete(controller);
      }
    }
    const accountConversationsCount = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/conversations\/count$/);
    if (accountConversationsCount && req.method === "POST") {
      const id = accountConversationsCount[1];
      const body = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      only(body, []);
      accounts.record(id);
      const controller = new AbortController();
      const cancel = () => { if (!res.writableEnded) controller.abort(); };
      req.once("aborted", cancel); res.once("close", cancel); state.controllers.add(controller);
      if (req.aborted || res.destroyed) cancel();
      try {
        const token = await getAccountAccessToken(id);
        const listed = await listAllConversations(token, {
          maxPages: 20,
          maxConversations: 2000,
          signal: controller.signal,
          clientType: typeof accounts.clientTypeFor === "function" ? accounts.clientTypeFor(id) : undefined,
        });
        return json(res, {
          ok: listed.ok,
          count: listed.conversations.length,
          truncated: listed.truncated,
          code: listed.code,
        });
      } finally {
        req.off("aborted", cancel); res.off("close", cancel); state.controllers.delete(controller);
      }
    }
    const accountConversationsClearAll = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/conversations\/clear-all$/);
    if (accountConversationsClearAll && req.method === "POST") {
      const id = accountConversationsClearAll[1];
      const body = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      only(body, ["confirmed"]);
      if (body.confirmed !== true) throw fault("CONFIRMATION_REQUIRED", 400);
      accounts.record(id);
      if (state.activeClearAccounts.has(id)) throw fault("CLEAR_IN_PROGRESS", 409);
      if ((state.activeTurnsByAccount.get(id) || 0) > 0) {
        throw Object.assign(fault("ACCOUNT_BUSY", 409), {
          publicMessage:
            "Cannot clear all conversations while a generation is active on this account; wait for active turns to finish and retry.",
        });
      }
      state.activeClearAccounts.add(id);
      const controller = new AbortController();
      const cancel = () => { if (!res.writableEnded) controller.abort(); };
      req.once("aborted", cancel); res.once("close", cancel); state.controllers.add(controller);
      if (req.aborted || res.destroyed) cancel();
      try {
        continuationCache.evictByAccount(id);
        conversationAutoCleanup.removeAccount(id);
        const excludeIds = new Set();
        const prefix = `${id}:`;
        for (const key of state.activeTurnConvIds) {
          if (key.startsWith(prefix)) excludeIds.add(key.slice(prefix.length));
        }
        const result = await clearAllConversations({
          getAccessToken: () => getAccountAccessToken(id),
          clientType: typeof accounts.clientTypeFor === "function" ? accounts.clientTypeFor(id) : undefined,
          excludeIds,
          shouldSkipId: (cid) => continuationCache.hasActiveConversation(id, cid) || state.activeTurnConvIds.has(`${id}:${cid}`),
          signal: controller.signal,
        });
        auditEvent("conversations.cleared", id);
        return json(res, {
          ok: result.ok,
          discovered: result.discovered,
          attempted: result.attempted,
          deleted: result.deleted,
          skippedActive: result.skippedActive,
          failed: result.failed,
          remaining: result.remaining,
          verified: result.verified,
          truncated: result.truncated,
          code: result.code,
        });
      } finally {
        state.activeClearAccounts.delete(id);
        admission?.pump();
        req.off("aborted", cancel); res.off("close", cancel); state.controllers.delete(controller);
      }
    }
    const accountTest = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/test$/);
    if (accountTest && req.method === "POST") {
      const input = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      only(input, ["model"]);
      const model = protocol.canonicalModel(input.model);
      if (!protocol.NATIVE_MODELS.includes(model)) throw fault("UNSUPPORTED_MODEL");
      // A fixed-level model ignores caller thinking hints, so ask for its wire level (else the default 2).
      return await execute(req, res, { model, messages: [{ role: "user", content: "Reply with OK." }], thinking_level: fixedThinkingLevelFor(model) ?? 2 }, { owner: "admin-account-test", route: "chat", accountTestId: accountTest[1] });
    }
    const accountLookup = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)\/(subscription|history|memory|watermark|quota)$/);
    const updatePreference = (accountLookup?.[2] === 'memory' || accountLookup?.[2] === 'history' || accountLookup?.[2] === 'watermark') && req.method === 'PATCH';
    if (accountLookup && (req.method === 'POST' || updatePreference)) {
      const [, id, kind] = accountLookup;
      const body = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      only(body, updatePreference ? ['enabled', 'confirmed'] : []);
      const controller = new AbortController();
      const cancel = () => { if (!res.writableEnded) controller.abort(); };
      req.once("aborted", cancel); res.once("close", cancel); state.controllers.add(controller);
      if (req.aborted || res.destroyed) cancel();
      try {
        const options = { signal: controller.signal };
        if (updatePreference) {
          let dispatched = false;
          const evictContinuation = kind !== 'watermark';
          const prefOptions = {
            ...options,
            enabled: body.enabled,
            confirmed: body.confirmed,
            onDispatch: () => {
              dispatched = true;
              if (evictContinuation) continuationCache.evictByAccount(id);
            },
          };
          try {
            const updated = kind === 'memory'
              ? await accounts.updateMemory(id, prefOptions)
              : kind === 'watermark'
                ? await accounts.updateWatermark(id, prefOptions)
                : await accounts.updateHistory(id, prefOptions);
            auditEvent(`${kind}.updated`, id);
            return json(res, { [kind]: updated });
          } catch (error) {
            if (dispatched) auditEvent(`${kind}.unconfirmed`, id);
            throw error;
          } finally {
            if (dispatched && evictContinuation) continuationCache.evictByAccount(id);
          }
        }
        const result = kind === 'subscription' ? await accounts.refreshSubscription(id, options)
          : kind === 'quota' ? await accounts.refreshQuota(id, options)
          : kind === 'memory' ? await accounts.checkMemory(id, options)
          : kind === 'watermark' ? await accounts.checkWatermark(id, options)
          : await accounts.checkHistory(id, options);
        auditEvent(`${kind}.${kind === 'subscription' || kind === 'quota' ? 'refresh' : 'check'}`, id);
        return json(res, { [kind]: result });
      } finally {
        req.off("aborted", cancel); res.off("close", cancel); state.controllers.delete(controller);
      }
    }
    const acc = p.match(/^\/admin\/api\/accounts\/([a-zA-Z0-9_-]+)$/);
    if (acc && req.method === "PATCH") {
      const body = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      accounts.update(acc[1], body);
      invalidateProviderSessions();
      admission.pump();
      auditEvent("account.updated", acc[1]);
      return json(res, { ok: true });
    }
    if (acc && req.method === "DELETE") {
      accounts.remove(acc[1]);
      pool.forgetAccount(acc[1]);
      continuationCache.evictByAccount(acc[1]);
      invalidateProviderSessions();
      admission.pump();
      auditEvent("account.removed", acc[1]);
      return json(res, { ok: true });
    }
    if (p === "/admin/api/keys" && req.method === "GET")
      return json(res, { keys: store.listKeys() });
    if (p === "/admin/api/keys" && req.method === "POST") {
      const b = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      only(b, ["label", "allowedAccountIds"]);
      const key = store.createKey(b.label, { allowedAccountIds: b.allowedAccountIds });
      auditEvent("key.created", key.id);
      return json(res, key, 201);
    }
    const keyReveal = p.match(/^\/admin\/api\/keys\/([a-zA-Z0-9_-]+)\/reveal$/);
    if (keyReveal && req.method === "POST") {
      const b = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      only(b, []);
      const revealed = store.revealKey(keyReveal[1]);
      auditEvent("key.revealed", revealed.id);
      return json(res, revealed);
    }
    const key = p.match(/^\/admin\/api\/keys\/([a-zA-Z0-9_-]+)$/);
    if (key && req.method === "PATCH") {
      const b = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      only(b, ["label", "allowedAccountIds"]);
      const prevAllowed = store.allowedAccountIdsForOwner(key[1]);
      const updated = store.updateKey(key[1], b);
      if (b.allowedAccountIds !== undefined) {
        const nextAllowed = updated.allowedAccountIds;
        const narrowed =
          nextAllowed !== null &&
          (prevAllowed === null || prevAllowed.some((id) => !nextAllowed.includes(id)));
        if (narrowed) {
          continuationCache.evictByOwner(updated.id, (entry) => !pool.accountAllowed(entry.accountId, updated.id));
          pool.evictDisallowedSessions(updated.id);
        }
        admission.pump();
      }
      auditEvent("key.updated", updated.id);
      return json(res, updated);
    }
    if (key && req.method === "DELETE") {
      store.revokeKey(key[1]);
      continuationCache.evictByOwner(key[1]);
      pool.evictDisallowedSessions(key[1]);
      provider.sessions?.clear();
      admission.pump();
      auditEvent("key.revoked", key[1]);
      return json(res, { ok: true });
    }
    if (p === "/admin/api/settings" && req.method === "GET")
      return json(res, effectiveSettings());
    if (p === "/admin/api/prefix-cache" && req.method === "GET")
      return json(res, prefixCacheAdminSnapshot());
    if (p === "/admin/api/prefix-cache/clear" && req.method === "POST") {
      const body = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      only(body, ["scope", "accountId"]);
      if (body.scope === "all") {
        if (body.accountId !== undefined) throw fault("INVALID_PREFIX_CACHE_CLEAR", 400);
        const cleared = continuationCache.clear();
        auditEvent("prefix_cache.cleared", "all");
        return json(res, { ok: true, scope: "all", cleared, prefixCache: prefixCacheAdminSnapshot() });
      }
      if (body.scope === "account") {
        if (typeof body.accountId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.accountId)) {
          throw fault("INVALID_PREFIX_CACHE_CLEAR", 400);
        }
        const known = store.data.accounts.some((a) => a.id === body.accountId);
        const liveBefore = continuationCache
          .snapshot({ enabled: true, includeAccounts: true })
          .accounts?.some((a) => a.accountId === body.accountId);
        if (!known && !liveBefore) throw fault("ACCOUNT_NOT_FOUND", 404);
        const cleared = continuationCache.evictByAccount(body.accountId);
        auditEvent("prefix_cache.cleared", body.accountId);
        return json(res, { ok: true, scope: "account", accountId: body.accountId, cleared, prefixCache: prefixCacheAdminSnapshot() });
      }
      throw fault("INVALID_PREFIX_CACHE_CLEAR", 400);
    }
    if (p === "/admin/api/settings" && req.method === "PATCH") {
      const body = await readJson(req, 4096);
      if (req.aborted || res.destroyed) return;
      if (
        liveValidationLocked &&
        body &&
        typeof body === "object" &&
        (body.quotaFailoverEnabled === true ||
          body.emptyResponseFailoverEnabled === true ||
          body.automaticRecoveryEnabled === true)
      ) {
        throw fault("LIVE_VALIDATION_LOCKED", 409);
      }
      const value = store.updateSettings(body);
      syncOutboundUserAgent?.(value.outboundUserAgent);
      admission.reconfigure();
      if (value.prefixCacheEnabled !== true) continuationCache.clear();
      // Accepted work keeps its settings snapshot; saving never aborts it.
      invalidateProviderSessions();
      auditEvent("settings.updated");
      return json(res, effectiveSettings());
    }
    if (p === "/admin/api/diagnostics" && req.method === "GET") {
      return json(res, buildSanitizedDiagnosticsSnapshot(overview()));
    }
    if (p === "/admin/api/playground" && req.method === "POST") {
      const b = await readJson(req, store.settings().maxBodyBytes, { budget: bodyBudget });
      if (req.aborted || res.destroyed) return;
      return await execute(req, res, b, {
        owner: "admin-playground",
        route: "chat",
        playground: true,
      });
    }
    throw fault("ENDPOINT_NOT_FOUND", 404);
  };
}
