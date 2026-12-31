import test from 'node:test';
import assert from 'node:assert/strict';
import { source, html, css, plain, fixture } from './helpers/admin-v2-static-helpers.mjs';

test('entry point has local assets, dialog semantics, viewport and no external dependency', () => {
  assert.match(html, /name="viewport"/);
  assert.match(html, /type="module"/);
  assert.match(html, /aria-labelledby="dialog-title"/);
  assert.match(html, /aria-describedby="dialog-description"/);
  assert.match(html, /name="referrer" content="no-referrer"/);
  assert.doesNotMatch(html, /(?:src|href)="https?:/);
  assert.doesNotMatch(source, /\.innerHTML\s*=|eval\(|new Function\(/);
});

test('motion, themes, stable tracks and keyboard focus are explicit', () => {
  assert.match(css, /prefers-reduced-motion:reduce/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /data-theme=light/);
  assert.match(css, /minmax\(0,1fr\)/);
  assert.doesNotMatch(css, /transition:\s*all\b|0\.3s ease\b/);
});

test('primary button tokens meet WCAG AA 4.5:1 contrast with white text in dark and light themes', () => {
  const luminance = hex => {
    const n = Number.parseInt(hex.slice(1), 16);
    const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const contrast = (fg, bg) => {
    const a = luminance(fg), b = luminance(bg);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  };
  const darkBlock = css.slice(css.indexOf(':root {'), css.indexOf(':root[data-theme=light]'));
  const lightBlock = css.slice(css.indexOf(':root[data-theme=light]'), css.indexOf('* { box-sizing: border-box; }'));
  for (const [theme, block] of [['dark', darkBlock], ['light', lightBlock]]) {
    const vars = Object.fromEntries([...block.matchAll(/--([a-z-]+):\s*(#[0-9a-fA-F]{6})/g)].map(m => [m[1], m[2]]));
    assert.ok(vars.primary && vars['primary-hover'] && vars['primary-text'], `missing primary tokens in ${theme}`);
    assert.ok(contrast(vars['primary-text'], vars.primary) >= 4.5, `${theme} --primary (${vars.primary}) contrast < 4.5`);
    assert.ok(contrast(vars['primary-text'], vars['primary-hover']) >= 4.5, `${theme} --primary-hover (${vars['primary-hover']}) contrast < 4.5`);
    for (const fg of ['text', 'muted', 'subtle', 'violet', 'teal', 'cyan', 'amber', 'rose']) {
      assert.ok(vars[fg], `missing --${fg} in ${theme}`);
      for (const bg of ['canvas', 'surface', 'surface-elevated', 'inset', 'code-bg', 'hover']) {
        assert.ok(vars[bg], `missing --${bg} in ${theme}`);
        assert.ok(contrast(vars[fg], vars[bg]) >= 4.5, `${theme} --${fg} (${vars[fg]}) on --${bg} (${vars[bg]}) contrast < 4.5`);
      }
    }
    assert.ok(vars['control-border'] && vars.input, `missing non-text control tokens in ${theme}`);
    for (const bg of ['canvas', 'surface', 'surface-elevated', 'inset']) {
      assert.ok(contrast(vars['control-border'], vars[bg]) >= 3.0, `${theme} --control-border (${vars['control-border']}) on --${bg} (${vars[bg]}) contrast < 3.0`);
      assert.ok(contrast(vars.input, vars[bg]) >= 3.0, `${theme} --input (${vars.input}) on --${bg} (${vars[bg]}) contrast < 3.0`);
    }
  }
  const primaryRule = css.slice(css.indexOf('button.primary, .button.primary {'), css.indexOf('button.primary:hover'));
  assert.doesNotMatch(primaryRule, /color-mix\([^)]*#fff/i, 'primary button gradient must not lighten --primary below WCAG AA');
});

test('all reusable core labels have English, Traditional Chinese (HK), and Simplified Chinese (CN)', () => {
  const { words, I18N, toZhCN } = fixture();
  for (const [key, triple] of Object.entries(words)) {
    assert.equal(triple.length, 3, key);
    assert.ok(triple.every(v => typeof v === 'string' && v.length), key);
    assert.ok(typeof I18N.en[key] === 'string' && I18N.en[key].length > 0, key);
    assert.ok(typeof I18N['zh-HK'][key] === 'string' && I18N['zh-HK'][key].length > 0, key);
    assert.ok(typeof I18N['zh-CN'][key] === 'string' && I18N['zh-CN'][key].length > 0, key);
  }
  // Verify toZhCN converts every zh-HK string cleanly with zero Cantonese leftovers
  const bodySrc = source.slice(source.indexOf('function empty'));
  const converted = toZhCN(bodySrc);
  assert.equal(/[唔咗喺嘅冇嗰啲仲咩駛睇]/.test(converted), false, 'unexpected Cantonese character in zh-CN');
  assert.equal(toZhCN('閘道回報新活動後，紀錄會在這裡顯示。'), '网关回报新活动后，记录会在这里显示。');
  assert.equal(toZhCN('Bearer 金鑰同時驗證 /v1/* 與 /mcp 客戶端請求，可隨時在此複製或撤銷。'), 'Bearer 密钥同时验证 /v1/* 与 /mcp 客户端请求，可随时在此复制或撤销。');
  assert.equal(toZhCN('嚴格 JSON'), '严格 JSON');
  assert.equal(toZhCN('剛於帳號前綴重用回呼權杖串流未有'), '刚于帐号前缀复用回调权杖流式暂无');
});

test('I18N covers cooldown, signed_in and all gateway failover reasons in en and zh-HK', () => {
  const f = fixture();
  const requiredKeys = [
    'ready', 'signed_in', 'cooldown', 'auth_error', 'login_required', 'disabled', 'unknown',
    'quota', 'transient', 'auth', 'precondition', 'other', 'account_unavailable', 'requested_model_changed',
    'empty_response', 'short_output', 'transport', 'provider_soft_error', 'tool_protocol', 'incomplete_response',
    'rate_limit', 'network_error',
  ];
  for (const key of requiredKeys) {
    assert.equal(typeof f.I18N.en[key], 'string', `missing I18N.en.${key}`);
    assert.ok(f.I18N.en[key].length > 0 && f.I18N.en[key] !== key, `untranslated I18N.en.${key}`);
    assert.equal(typeof f.I18N['zh-HK'][key], 'string', `missing I18N['zh-HK'].${key}`);
    assert.ok(f.I18N['zh-HK'][key].length > 0 && f.I18N['zh-HK'][key] !== key, `untranslated I18N['zh-HK'].${key}`);
  }
  f.S.lang = 'en';
  assert.equal(f.t('cooldown'), 'Cooldown');
  assert.equal(f.reasonLabel('precondition'), 'Upstream precondition rejected');
  f.S.lang = 'zh-HK';
  assert.equal(f.t('cooldown'), '冷卻中');
  assert.equal(f.reasonLabel('precondition'), '上游前置條件被拒');
});

test('request exports use a field allowlist and redact URL, email and arbitrary errors', () => {
  const { requestMetadata } = fixture();
  const result = requestMetadata({ id: 'req_1', at: '2026-10-22T10:00:00Z', path: '/v1/chat/completions?token=private', model: 'gemini-argon', accountId: 'private@example.invalid', status: 429, durationMs: 123, errorCode: 'https://oauth.invalid/private', toolCalls: 1, continued: true, prompt: 'PRIVATE_PROMPT', messages: [{ content: 'PRIVATE_MESSAGE' }], authorizationUrl: 'PRIVATE_OAUTH', token: 'PRIVATE_TOKEN' });
  assert.deepEqual(Object.keys(result), ['id', 'at', 'path', 'model', 'accountId', 'status', 'durationMs', 'errorCode', 'toolCalls', 'continued']);
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /PRIVATE|private|oauth\.invalid|example\.invalid/);
  assert.equal(result.path, '/v1/chat/completions');
  assert.equal(requestMetadata({ path: '/unknown/private?token=x' }).path, '[other endpoint]');
  assert.equal(result.accountId, '[redacted]');
});

test('diagnostics defense removes sensitive named fields and nested secrets', () => {
  const { sanitizeDiagnostics } = fixture();
  const report = sanitizeDiagnostics({ version: '1.0', ready: true, metrics: { requests: 4 }, token: 'PRIVATE', oauthUrl: 'PRIVATE', nested: { email: 'PRIVATE', prompt: 'PRIVATE', refreshToken: 'PRIVATE', safe: 2, text: 'https://oauth.invalid/private' }, rawLogs: ['PRIVATE'] });
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE|oauth\.invalid/);
  assert.equal(report.nested.safe, 2);
  assert.equal(report.nested.text, '[redacted]');
});

test('demo API actions are synthetic and never call fetch', async () => {
  let calls = 0;
  const f = fixture(true, () => { calls++; throw Error('Network forbidden'); });
  const overview = await f.api('/overview');
  assert.equal(overview.mode, 'native-direct');
  assert.equal(overview.toolProtocol, 'prompt');
  assert.deepEqual(overview.models, ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto']);
  assert.ok(overview.accounts.every(a => a.quota.remainingPercent === null));
  assert.equal(calls, 0);
  await f.api('/accounts/acct_primary', { method: 'PATCH', data: { enabled: false } });
  const accounts = await f.api('/accounts');
  assert.equal(accounts.accounts[0].enabled, false);
  const key = await f.api('/keys', { method: 'POST', data: { label: 'Test client' } });
  assert.match(key.key, /^DEMO_ONLY_/);
  assert.ok((await f.api('/keys')).keys.every(k => !('key' in k) && !('secret' in k) && k.copyable === true && typeof k.preview === 'string'));
  const revealed = await f.api(`/keys/${key.id}/reveal`, { method: 'POST', data: {} });
  assert.equal(revealed.key, key.key);
  await f.api(`/keys/${key.id}`, { method: 'DELETE' });
  await assert.rejects(f.api(`/keys/${key.id}/reveal`, { method: 'POST', data: {} }), e => e.code === 'KEY_NOT_FOUND');
  const remainingKeys = (await f.api('/keys')).keys;
  assert.equal(remainingKeys.some(k => k.id === key.id), false);
  assert.ok(remainingKeys.length > 0);
  assert.ok(remainingKeys.every(k => !k.revokedAt));
  assert.doesNotMatch(source, /Key ID|金鑰識別碼/);
  const completion = await f.api('/playground', { method: 'POST', data: { model: 'gemini-argon', messages: [{ role: 'user', content: 'Synthetic test' }], thinking_level: 2 } });
  assert.match(completion.choices[0].message.content, /synthetic/);
  assert.equal(calls, 0);
});

test('demo bulk refresh is explicit synthetic work and network-free', async () => {
  let calls = 0;
  const f = fixture(true, () => { calls++; throw Error('Network forbidden'); });
  let { job } = await f.api('/accounts/quota-refresh', { method: 'POST', data: { trigger: 'manual' } });
  assert.equal(job.status, 'running');
  while (job.status === 'running') ({ job } = await f.api('/accounts/quota-refresh/' + job.id));
  assert.equal(job.completed, job.total);
  assert.ok(job.updated > 1);
  assert.equal(calls, 0);
});

test('terms consent defaults off, stays transient and demo acceptance is network-free', async () => {
  let calls = 0;
  const f = fixture(true, () => { calls++; throw Error('Network forbidden'); });
  assert.equal(f.S.loginAcceptTerms, false);
  await assert.rejects(f.api('/accounts/acct_primary/terms/accept', { method: 'POST', data: { confirmed: false } }), e => e.code === 'CONFIRMATION_REQUIRED');
  const receipt = await f.api('/accounts/acct_primary/terms/accept', { method: 'POST', data: { confirmed: true } });
  assert.equal(receipt.terms.status, 'accepted'); assert.equal(receipt.generationRequests, 0);
  assert.equal((await f.api('/accounts')).accounts[0].terms.status, 'accepted');
  assert.equal(calls, 0);
  assert.doesNotMatch(source, /savePref\([^\n]*[Tt]erms/);
  assert.match(source, /acceptTerms: !targetAccountId && S\.loginAcceptTerms === true/);
  assert.match(source, /data: \{ confirmed: true \}/);
});

test('real API uses exact same-origin contract and CSRF on every protected mutation', async () => {
  const calls = [];
  const f = fixture(false, async (url, options) => { calls.push({ url, options }); return { ok: true, status: 200, json: async () => ({ csrf: 'fixture-csrf' }) }; });
  await f.api('/login', { method: 'POST', data: { password: 'SYNTHETIC_TEST_PASSWORD' } });
  f.S.authenticated = true; f.S.csrf = 'fixture-csrf';
  for (const [path, method, data] of [['/accounts/login', 'POST', {}], ['/accounts/login/flow_1', 'DELETE'], ['/accounts/account_1', 'PATCH', { enabled: false }], ['/accounts/account_1', 'DELETE'], ['/keys', 'POST', { label: 'Test' }], ['/keys/key_1/reveal', 'POST', {}], ['/keys/key_1', 'DELETE'], ['/settings', 'PATCH', { maxConcurrent: 2 }], ['/playground', 'POST', { model: 'gemini-argon', messages: [{ role: 'user', content: 'Test' }], thinking_level: 2 }], ['/logout', 'POST']]) await f.api(path, { method, data });
  assert.equal(calls[0].url, '/admin/api/login');
  assert.ok(!('X-CSRF-Token' in calls[0].options.headers));
  for (const { url, options } of calls.slice(1)) {
    assert.match(url, /^\/admin\/api\//);
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.headers['X-CSRF-Token'], 'fixture-csrf');
    assert.equal(options.redirect, 'error');
  }
  assert.deepEqual(JSON.parse(calls[1].options.body), {});
});

test('real mutations cannot run without authenticated session and csrf', async () => {
  let calls = 0;
  const f = fixture(false, () => { calls++; throw Error('Must not fetch'); });
  await assert.rejects(f.api('/keys', { method: 'POST', data: { label: 'Test' } }), error => error.code === 'UNAUTHORIZED');
  assert.equal(calls, 0);
});

test('API errors preserve drafts and discard untrusted message payloads', async () => {
  const f = fixture(false, async () => ({ ok: false, status: 403, json: async () => ({ error: { code: 'CSRF_REJECTED', message: 'PRIVATE_OAUTH https://private.invalid' } }) }));
  f.S.authenticated = true; f.S.csrf = 'fixture'; f.S.draft = { maxConcurrent: 8 }; f.S.prompt = 'Synthetic draft';
  await assert.rejects(f.api('/settings', { method: 'PATCH', data: { maxConcurrent: 8 } }), error => {
    assert.doesNotMatch(f.safeError(error), /PRIVATE|private.invalid/);
    return error.code === 'CSRF_REJECTED';
  });
  assert.deepEqual(plain(f.S.draft), { maxConcurrent: 8 });
  assert.equal(f.S.prompt, 'Synthetic draft');
  assert.equal(f.S.authenticated, true);
});

test('HTTP 401 expires admin session only on ADMIN_LOGIN_REQUIRED and retains state on upstream account 401s', async () => {
  let nextPayload = null;
  const f = fixture(false, async () => ({
    ok: false,
    status: 401,
    json: async () => {
      if (nextPayload instanceof Error) throw nextPayload;
      return nextPayload;
    },
  }));
  f.S.authenticated = true;
  f.S.csrf = 'fixture-csrf';
  f.S.draft = { timeoutMs: 91000 };
  f.S.prompt = 'Unsaved operator prompt';

  for (const code of ['NATIVE_PERMISSION_OR_AUTH', 'ACCOUNT_LOGIN_REQUIRED', 'SUBSCRIPTION_AUTH_REJECTED', 'TOS_AUTH_REJECTED']) {
    nextPayload = { error: { code, message: 'Upstream Google 401' } };
    await assert.rejects(f.api('/accounts/acc-0/test', { method: 'POST', data: { model: 'gemini-argon' } }), error => error.code === code && error.status === 401);
    assert.equal(f.S.authenticated, true, `${code} must not expire admin session`);
    assert.equal(f.S.csrf, 'fixture-csrf');
    assert.deepEqual(plain(f.S.draft), { timeoutMs: 91000 });
    assert.equal(f.S.prompt, 'Unsaved operator prompt');
  }

  nextPayload = SyntaxError('non-JSON upstream 401');
  await assert.rejects(f.api('/accounts/acc-0/quota', { method: 'POST', data: {} }), error => error.code === 'UNAUTHORIZED' && error.status === 401);
  assert.equal(f.S.authenticated, true, 'unparsed 401 without ADMIN_LOGIN_REQUIRED must not expire session');

  nextPayload = { error: { code: 'ADMIN_LOGIN_REQUIRED', message: 'Admin session expired' } };
  await assert.rejects(f.api('/overview'), error => error.code === 'ADMIN_LOGIN_REQUIRED' && error.status === 401);
  assert.equal(f.S.authenticated, false);
  assert.equal(f.S.csrf, '');
  assert.equal(f.S.draft, null);
  assert.equal(f.S.prompt, '');
  clearInterval(f.S.timer);
});

test('playground has a single explicit call site, no startup or refresh generation', () => {
  assert.equal((source.match(/api\('\/playground'/g) || []).length, 1);
  assert.match(source, /confirmDialog\(L\('Send a model request\?/);
  assert.match(source, /function playgroundThinkingLevel\(model\) \{ return model === 'gemini-auto' \? null : 2; \}/);
  assert.match(source, /thinkingLevel = playgroundThinkingLevel\(model\)/);
  assert.match(source, /\.\.\.\(thinkingLevel !== null \? \{ thinking_level: thinkingLevel \} : \{\}\)/);
  assert.match(source, /if \(DEMO\) return demoApi\(path, method, data\)/);
  assert.match(source, /const demo = DEMO \? makeDemo\(\) : null/);
});

test('Google sign-in requests a normal new tab with one synchronous trusted-click callsite', () => {
  assert.equal((source.match(/window\.open\(/g) || []).length, 1);
  const handler = source.slice(source.indexOf('async function addAccount(event)'), source.indexOf('\nfunction createKey()'));
  assert.match(handler, /if \(!event\?\.isTrusted \|\| !S\.authenticated \|\| OAuth\.attempt\) return/);
  const demoBranch = handler.slice(handler.indexOf('if (DEMO)'), handler.indexOf('// This synchronous call'));
  assert.doesNotMatch(demoBranch, /window\.open\(|\bapi\(/);
  assert.match(demoBranch, /return;/);
  assert.ok(handler.indexOf("window.open('about:blank'") < handler.indexOf('await api('));
  assert.match(handler, /window\.open\('about:blank', '_blank'\)/);
  assert.doesNotMatch(handler, /window\.open\([^;\n]*(?:['"]popup|width=|height=)/);
  assert.match(handler, /api\('\/accounts\/login', \{ method: 'POST', data: \{ acceptTerms: attempt\.acceptTerms, \.\.\.\(attempt\.targetAccountId \? \{ accountId: attempt\.targetAccountId \} : \{\}\)/);
  assert.ok(handler.indexOf('oauthWaiting(attempt)') < handler.indexOf('setOAuthControlsDisabled(true)'), 'capture live trigger focus before disabling controls');
  assert.match(handler, /acceptTerms: !targetAccountId && S\.loginAcceptTerms === true/);
  assert.match(handler, /url\.origin !== 'https:\/\/accounts\.google\.com'/);
  assert.doesNotMatch(handler, /labelDialog|dialog-label|popup\.document|popup\.location\.href\s*[^=]/);
  assert.doesNotMatch(source.slice(source.indexOf('async function boot()')), /addAccount\(|window\.open\(/);
  assert.equal((source.match(/\baddAccount\(/g) || []).length, 1, 'only the declaration, invoked by button listeners');
  assert.ok(source.includes("L('Google sign-in', 'Google 登入')], addAccount"), 'the sign-in action remains directly bound to the trusted click handler');
  assert.ok(source.includes("L('Sign in again', '重新登入', '重新登录'), addAccount"), 'account reconnect buttons bind directly to addAccount without adding extra window.open calls');
  assert.match(source, /id: 'drawer-reconnect'/);
  assert.match(source, /'data-action': 'reconnect-account'/);
  assert.match(source, /'data-target-account-id': attempt\.targetAccountId/);
  const fCopy = fixture(true);
  assert.match(fCopy.safeError({ code: 'OAUTH_ACCOUNT_MISMATCH', status: 409 }), /different Google account.*OAUTH_ACCOUNT_MISMATCH/i);
  assert.match(fCopy.safeError({ code: 'ACCOUNT_LIMIT', status: 409 }), /64 accounts.*ACCOUNT_LIMIT/i);
  for (const code of ['INVALID_CALLBACK_URL', 'INVALID_LOGIN_STATE', 'LOGIN_ALREADY_USED', 'LOGIN_DECLINED', 'OAUTH_FLOW_EXPIRED', 'OAUTH_FLOW_NOT_PENDING']) {
    for (const lang of ['en', 'zh-HK', 'zh-CN']) {
      fCopy.S.lang = lang;
      const msg = fCopy.safeError({ code, status: 400 });
      assert.ok(msg.includes(code), `${code} in ${lang}`);
      assert.doesNotMatch(msg, /operation failed|操作失敗|操作失败/, `dedicated copy for ${code} in ${lang}`);
    }
  }
  assert.match(source, /id: 'oauth-manual-callback'/);
  assert.match(source, /id: 'oauth-callback-url'[\s\S]*?type: 'text'/);
  assert.match(source, /id: 'oauth-callback-submit', type: 'button'/);
});

test('OAuth completion alone closes waiting state and refreshes; polling and cancellation are bounded', () => {
  const poll = source.slice(source.indexOf('async function pollOAuth('), source.indexOf('async function addAccount('));
  assert.match(poll, /result\.status === 'completed'[\s\S]*stopOAuth\(attempt, false\); D\.cleanup = null; closeDialog\(\)/);
  assert.match(poll, /await refresh\(\)/);
  assert.match(poll, /result\.status === 'failed'/);
  assert.match(poll, /result\.status === 'cancelled'/);
  assert.match(poll, /attempt\.polls\+\+ >= 600/);
  assert.match(source, /const OAUTH_MAX_WAIT_MS = 10 \* 60 \* 1000/);
  assert.match(source, /attempt\.pollController\?\.abort\(\); if \(closeTab\) closeOAuthPopup\(attempt\)/);
  assert.match(source, /stopOAuth\(attempt, true, !isTerms\)/);
  assert.match(source, /method: 'DELETE', signal: controller.signal/);
  assert.match(source, /D\.cleanup = \(\) => stopOAuth\(attempt\)/);
});

test('programmatic or unauthenticated sign-in cannot open a popup or call the API', async () => {
  let calls = 0;
  const f = fixture(false, () => { calls++; throw Error('Forbidden request'); });
  await f.addAccount({ isTrusted: true }); // unauthenticated
  f.S.authenticated = true;
  await f.addAccount();
  await f.addAccount({ isTrusted: false });
  assert.equal(calls, 0);
});

test('copyApiKey and toggleRevealKey discard delayed reveal responses after logout or away-and-back route navigation', async () => {
  const syntheticKey = 'gsk_' + 'delayed_secret_fixture_value';
  for (const mode of ['logout', 'route_roundtrip']) {
    const resolvers = [];
    const clipboardWrites = [];
    const writeItemOutcomes = [];
    class StubClipboardItem {
      constructor(items) { this.items = items; }
    }
    const f = fixture(false, async (url) => {
      assert.equal(url, '/admin/api/keys/key_1/reveal');
      return new Promise(resolve => {
        resolvers.push(() => resolve({ ok: true, status: 200, json: async () => ({ id: 'key_1', label: 'Client', key: syntheticKey }) }));
      });
    }, {
      ClipboardItem: StubClipboardItem,
      clipboard: {
        write: async items => {
          void Promise.resolve(items[0]?.items['text/plain']).then(
            () => writeItemOutcomes.push('resolved'),
            () => writeItemOutcomes.push('rejected'),
          );
          throw Error('Clipboard write blocked');
        },
        writeText: async value => {
          clipboardWrites.push(value);
          throw Error('Clipboard unavailable');
        },
      },
    });
    f.S.authenticated = true;
    f.S.authRequired = true;
    f.S.csrf = 'fixture-csrf';
    f.S.overview = { models: [] };
    f.S.keys = [{ id: 'key_1', label: 'Client', createdAt: '2026-11-14T00:00:00.000Z' }];
    f.location.hash = '#keys';
    f.applyRouteFromHash();

    const pendingCopy = f.copyApiKey({ id: 'key_1', label: 'Client' });
    const pendingReveal = f.toggleRevealKey({ id: 'key_1', label: 'Client' });
    while (resolvers.length < 2) await new Promise(resolve => setTimeout(resolve, 1));

    if (mode === 'logout') {
      f.expireSession();
    } else {
      f.location.hash = '#accounts';
      f.applyRouteFromHash();
      f.location.hash = '#keys';
      f.applyRouteFromHash();
    }

    for (const resolveReveal of resolvers) resolveReveal();
    await Promise.all([pendingCopy, pendingReveal]);
    await new Promise(resolve => setTimeout(resolve, 0));

    assert.deepEqual(clipboardWrites, [], mode);
    assert.deepEqual(writeItemOutcomes, ['rejected'], mode);
    assert.equal(f.revealedKeys.size, 0, mode);
    assert.equal(f.nodesById.get('action-dialog')?.open ?? false, false, mode);
    const collectChildren = node => {
      if (typeof node === 'string') return [node];
      if (!node || !Array.isArray(node.children)) return [];
      return node.children.flatMap(collectChildren);
    };
    assert.equal(f.createdTexts.includes(syntheticKey), false, mode);
    for (const node of f.nodesById.values()) {
      assert.equal(collectChildren(node).some(s => s.includes(syntheticKey)), false, mode);
    }
  }
});

test('versionTag reads overview.version dynamically without stale hardcoded fallback', () => {
  const f = fixture(false);
  f.S.overview = null;
  assert.equal(f.versionTag(), '');
  f.S.overview = { version: '1.6.4' };
  assert.equal(f.versionTag(), 'v1.6.4');
  f.S.overview = { version: 'v2.0.0' };
  assert.equal(f.versionTag(), 'v2.0.0');
  assert.doesNotMatch(source, /1\.5\.3/);
});

test('admin-v2 supports /mcp path metadata, mcpEnabled editable setting, and MCP_DISABLED error copy', () => {
  const f = fixture(true);
  assert.equal(f.requestMetadata({ path: '/mcp' }).path, '/mcp');
  assert.equal(f.requestMetadata({ path: '/mcp?token=secret' }).path, '/mcp');
  for (const mediaPath of ['/v1/images/generations', '/v1/music/generations', '/v1/videos/generations']) {
    assert.equal(f.requestMetadata({ path: mediaPath }).path, mediaPath);
    assert.equal(f.isNormalRequest({ path: mediaPath }), true);
    assert.equal(f.requestMetadata({ path: `${mediaPath}?token=secret` }).path, mediaPath);
  }
  for (const adminPath of ['/admin/api/playground', '/admin/api/accounts/test']) {
    assert.equal(f.requestMetadata({ path: adminPath }).path, '[other endpoint]');
    assert.equal(f.isNormalRequest({ path: adminPath }), false);
  }
  assert.ok(f.editableSettings.includes('mcpEnabled'));
  assert.ok(f.editableSettings.includes('nativeYoutubeEnabled'));
  assert.ok(f.editableSettings.includes('maxRequestImages'));
  assert.ok(f.editableSettings.includes('queueWaitMs'));
  assert.ok(f.editableSettings.includes('queueMaxPending'));
  assert.ok(f.editableSettings.includes('downgradeBackoffRetries'));
  assert.ok(f.editableSettings.includes('prefixCacheEnabled'));
  assert.ok(f.editableSettings.includes('outboundUserAgent'));
  for (const key of ['defaultReasoningEffort', 'maxRecoveryRetries', 'chatStreamThoughts', 'quotaFailoverEnabled', 'emptyResponseFailoverEnabled', 'automaticRecoveryEnabled']) {
    assert.ok(f.editableSettings.includes(key), `editableSettings includes ${key}`);
  }
  const demoSettings = f.makeDemo().settings;
  assert.equal(demoSettings.mcpEnabled, true);
  assert.equal(demoSettings.nativeYoutubeEnabled, false);
  assert.equal(demoSettings.maxRequestImages, 24);
  assert.equal(demoSettings.queueWaitMs, 0);
  assert.equal(demoSettings.queueMaxPending, 16);
  assert.equal(demoSettings.downgradeBackoffRetries, 0);
  assert.equal(demoSettings.prefixCacheEnabled, true);
  assert.equal(demoSettings.outboundUserAgent, '');
  assert.equal(demoSettings.defaultReasoningEffort, '');
  assert.equal(demoSettings.effectiveDefaultReasoningEffort, 'high');
  assert.equal(demoSettings.maxRecoveryRetries, null);
  assert.equal(demoSettings.effectiveMaxRecoveryRetries, null);
  assert.equal(demoSettings.chatStreamThoughts, false);
  assert.equal(demoSettings.quotaFailoverEnabled, true);
  assert.equal(demoSettings.runtimeFacts.maxTools, 256);
  assert.match(source, /id: 'setting-outboundUserAgent'/);
  assert.match(source, /id: 'setting-defaultReasoningEffort'/);
  assert.match(source, /id: 'setting-maxRecoveryRetries'/);
  assert.match(source, /id: 'setting-chatStreamThoughts'/);
  assert.match(source, /id: 'setting-quotaFailoverEnabled'/);
  assert.match(source, /id: 'reset-outbound-ua'/);
  assert.match(source, /Object\.keys\(S\.draft\)\.filter\(key => editableSettings\.includes\(key\)/);
  assert.match(source, /const updated = await api\('\/settings'/);
  assert.match(source, /id: 'native-youtube-risk'/);
  assert.match(source, /aria-describedby': 'native-youtube-help native-youtube-risk'/);
  f.S.lang = 'en';
  assert.match(f.safeError({ code: 'MCP_DISABLED', status: 403 }), /MCP endpoint.*disabled.*MCP_DISABLED.*HTTP 403/i);
  assert.match(f.safeError({ code: 'NATIVE_YOUTUBE_DISABLED', status: 403 }), /Native YouTube.*disabled.*NATIVE_YOUTUBE_DISABLED.*HTTP 403/i);
  assert.match(f.safeError({ code: 'LIVE_VALIDATION_LOCKED', status: 409 }), /GATEWAY_LIVE_VALIDATION=1.*LIVE_VALIDATION_LOCKED.*HTTP 409/);
  f.S.lang = 'zh-HK';
  assert.match(f.safeError({ code: 'MCP_DISABLED', status: 403 }), /MCP 端點.*停用.*MCP_DISABLED.*HTTP 403/);
  assert.match(f.safeError({ code: 'LIVE_VALIDATION_LOCKED', status: 409 }), /即時驗證模式.*LIVE_VALIDATION_LOCKED.*HTTP 409/);
  f.S.lang = 'zh-CN';
  assert.match(f.safeError({ code: 'MCP_DISABLED', status: 403 }), /MCP 端点.*停用.*MCP_DISABLED.*HTTP 403/);
  assert.match(f.safeError({ code: 'LIVE_VALIDATION_LOCKED', status: 409 }), /实时验证模式.*LIVE_VALIDATION_LOCKED.*HTTP 409/);
  assert.equal(f.t('accounts'), '账户');
  assert.equal(f.t('keys'), 'API 密钥');
  assert.equal(f.t('settings'), '设置');

  // Strict JSON MCP snippets (no // comments, no untrusted npx -y gemini-app2api), MCP onboarding, and zh-CN preset semantics
  assert.equal(f.isNormalRequest({ path: '/mcp' }), true);
  const quickMcp = JSON.parse(f.presetSnippetText('mcp'));
  assert.equal(quickMcp.mcpServers['gemini-app'].url, 'http://fixture.invalid/mcp');
  f.S.snippet = 'mcp-http';
  const httpMcp = JSON.parse(f.snippet());
  assert.equal(httpMcp.mcpServers['gemini-app'].url, 'http://fixture.invalid/mcp');
  f.S.snippet = 'mcp-stdio';
  const stdioMcpText = f.snippet();
  assert.doesNotMatch(stdioMcpText, /npx/);
  const stdioMcp = JSON.parse(stdioMcpText);
  assert.equal(stdioMcp.mcpServers['gemini-app'].command, 'node');
  assert.equal(stdioMcp.mcpServers['gemini-app'].args[1], 'mcp');
  assert.match(source, /推荐双模型配置预设：/);
  assert.match(source, /客户端预设/);
});

test("commitRejections counters survive diagnostics sanitization and render in all three languages", () => {
  const f = fixture();
  // Reason keys such as no_handle / handle_too_large contain "handle"; the numeric
  // counter map must still pass through sanitizeDiagnostics.
  const sanitized = f.sanitizeDiagnostics({ prefixCache: { commitRejections: { no_handle: 3, handle_too_large: 1 } }, secretValue: "x", handle: "abc" });
  assert.deepEqual(sanitized.prefixCache.commitRejections, { no_handle: 3, handle_too_large: 1 });
  assert.equal(Object.hasOwn(sanitized, "secretValue"), false);
  assert.equal(Object.hasOwn(sanitized, "handle"), false);
  // The counter map is filtered entry-by-entry: valid counters survive, while
  // non-numeric values and non-token keys are dropped even when their names do not
  // contain "handle".
  assert.deepEqual(f.sanitizeDiagnostics({ commitRejections: { aborted: "free text", "no/cursor": 1, no_handle: 2 } }).commitRejections, { no_handle: 2 });
  assert.deepEqual(f.sanitizeDiagnostics({ commitRejections: { no_handle: "text" } }).commitRejections, {});
  assert.deepEqual(f.sanitizeDiagnostics({ commitRejections: "free text" }).commitRejections, undefined);
  assert.deepEqual(f.sanitizeDiagnostics({ commitRejections: ["free text"] }).commitRejections, undefined);
  // Prototype keys, non-positive/fractional/non-finite counts, and >32 entries are dropped.
  const hostileRejections = Object.fromEntries([
    ["__proto__", 5],
    ["prototype", 4],
    ["constructor", 3],
    ["no_handle", 0],
    ["aborted", -1],
    ["incomplete", 1.5],
    ["disabled", Number.NaN],
    ["expired", Number.POSITIVE_INFINITY],
    ["handle_too_large", 2],
  ]);
  const cleanedHostile = f.sanitizeDiagnostics({ commitRejections: hostileRejections }).commitRejections;
  assert.deepEqual(cleanedHostile, { handle_too_large: 2 });
  assert.equal(Object.hasOwn(cleanedHostile, "__proto__"), false);
  const manyEntries = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`reason_${String.fromCharCode(97 + (i % 26))}_${String.fromCharCode(97 + Math.floor(i / 26))}`, i + 1]));
  assert.equal(Object.keys(f.sanitizeDiagnostics({ commitRejections: manyEntries }).commitRejections).length, 32);

  // Request records expose the bounded reason token and nothing else.
  assert.equal(f.requestMetadata({ id: "r1", prefixCacheCommitRejection: "handle_too_large" }).prefixCacheCommitRejection, "handle_too_large");
  assert.equal(f.requestMetadata({ id: "r1", prefixCacheCommitRejection: "Bearer sk-abc" }).prefixCacheCommitRejection, "[redacted]");
  assert.equal(f.requestMetadata({ id: "r1", prefixCacheCommitRejection: "__proto__" }).prefixCacheCommitRejection, "[redacted]");

  const sample = { hits: 1, misses: 4, seeds: 1, entries: 2, maxEntries: 128, commitRejections: { no_handle: 2, handle_too_large: 1 } };
  f.S.lang = "en";
  assert.match(f.prefixCacheStatsText(sample), / · commit rejected: no_handle × 2, handle_too_large × 1$/);
  f.S.lang = "zh-HK";
  assert.match(f.prefixCacheStatsText(sample), / · 寫入被拒：no_handle × 2, handle_too_large × 1$/);
  f.S.lang = "zh-CN";
  assert.match(f.prefixCacheStatsText(sample), / · 写入被拒：no_handle × 2, handle_too_large × 1$/);
  // No rejections / non-positive / prototype / array values -> no suffix.
  f.S.lang = "en";
  assert.doesNotMatch(f.prefixCacheStatsText({ entries: 2, maxEntries: 128, commitRejections: {} }), /commit rejected/);
  assert.doesNotMatch(f.prefixCacheStatsText({ entries: 2, maxEntries: 128, commitRejections: Object.fromEntries([["__proto__", 1], ["no_handle", 0], ["aborted", -2], ["incomplete", 1.5]]) }), /commit rejected/);
  assert.doesNotMatch(f.prefixCacheStatsText({ entries: 2, maxEntries: 128, commitRejections: [1, 2] }), /commit rejected/);
});

test('compact account card helpers compute authoritative ok counts, compact plan labels, and compact reset labels', () => {
  const f = fixture(false);
  assert.equal(f.accountOkCount({ successes: 18, requests: 20, failures: 1, inFlight: 1 }), 18);
  assert.equal(f.accountOkCount({ successes: 0, requests: 5, failures: 5, inFlight: 0 }), 0);
  assert.equal(f.accountOkCount({ requests: 10, failures: 2, inFlight: 1 }), 7);
  assert.equal(f.accountOkCount({ requests: 0, failures: 1, inFlight: 2 }), 0);
  assert.equal(f.accountOkCount({}), null);

  assert.equal(f.compactSubscriptionLabel({ status: 'ok', tier: 'ultra' }), 'Ultra');
  assert.equal(f.compactSubscriptionLabel({ status: 'ok', tier: 'pro' }), 'Pro');
  assert.equal(f.compactSubscriptionLabel({ status: 'ok', tier: 'pro', promo: 'jio' }), 'Pro·Jio');
  assert.equal(f.compactSubscriptionLabel({ status: 'ok', tier: 'pro', promo: 'student' }), 'Pro·Edu');
  assert.equal(f.compactSubscriptionLabel({ status: 'ok', tier: 'plus' }), 'Plus');
  assert.equal(f.compactSubscriptionLabel({ status: 'ok', tier: 'free' }), 'Free');
  assert.equal(f.compactSubscriptionLabel({ status: 'unknown' }), '?');

  assert.equal(f.compactResetLabel(Date.now() - 1000), 'now');
  assert.equal(f.compactResetLabel(Date.now() + 30_000), '<1m');
  assert.equal(f.compactResetLabel(Date.now() + 25 * 60_000), '25m');
  assert.equal(f.compactResetLabel(Date.now() + 5 * 3600_000), '5h');
  assert.equal(f.compactResetLabel(Date.now() + 3 * 86400_000), '3d');
  assert.equal(f.compactResetLabel('invalid'), '');

  assert.equal(f.keyAccessAccounts(null, []), null);
  assert.deepEqual(f.keyAccessAccounts([], []), []);
  const mapped = f.keyAccessAccounts(['a1', 'missing_1'], [{ id: 'a1', label: 'Primary' }]);
  assert.equal(mapped[0].name, 'Primary');
  assert.equal(Boolean(mapped[0].account), true);
  assert.match(mapped[1].name, /Unknown account \(missing_1\)/);
  assert.equal(mapped[1].account, undefined);
});
