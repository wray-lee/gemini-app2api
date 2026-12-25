import test from 'node:test';
import assert from 'node:assert/strict';
import { plain, fixture } from './helpers/admin-v2-static-helpers.mjs';

function collectTexts(node) {
  if (typeof node === 'string') return [node];
  if (!node || !Array.isArray(node.children)) return [];
  return node.children.flatMap(collectTexts);
}

function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) findNodes(child, predicate, out);
  }
  return out;
}

function instrumentDom(f) {
  const origCreate = f.document.createElement;
  f.document.createElement = tag => {
    const node = origCreate(tag);
    node.tagName = tag;
    node.attrs = {};
    node.listeners = {};
    node.setAttribute = (k, v) => {
      node.attrs[k] = String(v);
      if (k === 'id') {
        node.id = String(v);
        f.nodesById.set(String(v), node);
      }
    };
    node.addEventListener = (type, fn) => { node.listeners[type] = fn; };
    return node;
  };
  return f;
}

function renderRoute(f, route) {
  f.S.authenticated = true;
  f.S.route = route;
  f.createdTexts.length = 0;
  f.S.starPromptDismissed = false;
  f.dismissStarPrompt();
  return f.nodesById.get('app');
}

test('v1beta path normalization, normal-request classification, and ?key= query secret stripping', () => {
  const f = fixture();
  const normalCases = [
    ['/v1beta/models:generateContent', '/v1beta/models:generateContent'],
    ['/v1beta/models:streamGenerateContent?alt=sse', '/v1beta/models:streamGenerateContent'],
    ['/v1beta/models/gemini-2.5-pro:generateContent?key=AIzaSySecret123', '/v1beta/models:generateContent'],
    ['/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=gsk_secret_token#frag', '/v1beta/models:streamGenerateContent'],
    ['/v1beta/models/gemini-neon:generateContent', '/v1beta/models:generateContent'],
  ];
  for (const [rawPath, expected] of normalCases) {
    const meta = f.requestMetadata({ id: 'req_1', path: rawPath, status: 200 });
    assert.equal(meta.path, expected, `requestMetadata for ${rawPath}`);
    assert.equal(f.isNormalRequest({ path: rawPath }), true, `isNormalRequest for ${rawPath}`);
    assert.doesNotMatch(JSON.stringify(meta), /AIzaSySecret123|gsk_secret_token|alt=sse|frag/);
  }

  const auxiliaryCases = [
    ['/v1beta/models', '/v1beta/models'],
    ['/v1beta/models?key=AIzaSySecret123', '/v1beta/models'],
    ['/v1beta/models/gemini-2.5-pro', '/v1beta/models'],
    ['/v1beta/models/gemini-neon?key=AIzaSySecret123', '/v1beta/models'],
    ['/v1beta/models:countTokens', '/v1beta/models:countTokens'],
    ['/v1beta/models/gemini-2.5-pro:countTokens?key=AIzaSySecret123', '/v1beta/models:countTokens'],
  ];
  for (const [rawPath, expected] of auxiliaryCases) {
    const meta = f.requestMetadata({ id: 'req_2', path: rawPath, status: 200 });
    assert.equal(meta.path, expected, `auxiliary metadata for ${rawPath}`);
    assert.equal(f.isNormalRequest({ path: rawPath }), false, `auxiliary isNormalRequest for ${rawPath}`);
  }

  for (const unknownPath of [
    '/v1beta/models/gemini-2.5-pro:delete',
    '/v1beta/models/nested/extra:generateContent',
    '/v1beta/models/:generateContent',
    '/v1beta/files',
  ]) {
    assert.equal(f.requestMetadata({ path: unknownPath }).path, '[other endpoint]', unknownPath);
    assert.equal(f.isNormalRequest({ path: unknownPath }), false, unknownPath);
  }
});

test('requests explorer /v1beta/models filter matches all /v1beta/models* paths and renders chip label', () => {
  const f = instrumentDom(fixture());
  f.S.accounts = [{ id: 'acc_1', label: 'Primary' }];
  f.S.overview = {
    version: '1.21.0',
    models: ['gemini-neon', 'gemini-helium'],
    metrics: { requests: 7, errors: 0, active: 0, successRate: 100, p50Ms: 320, p95Ms: 580 },
    accounts: f.S.accounts,
    requests: [
      { id: 'r_gen', at: '2026-12-24T01:05:00Z', path: '/v1beta/models/gemini-2.5-pro:generateContent?key=AIzaPrivate', model: 'gemini-neon', accountId: 'acc_1', status: 200 },
      { id: 'r_stream', at: '2026-12-24T01:04:00Z', path: '/v1beta/models:streamGenerateContent?alt=sse', model: 'gemini-helium', accountId: 'acc_1', status: 200 },
      { id: 'r_count', at: '2026-12-24T01:03:00Z', path: '/v1beta/models/gemini-2.5-flash:countTokens', model: 'gemini-helium', accountId: 'acc_1', status: 200 },
      { id: 'r_list', at: '2026-12-24T01:02:00Z', path: '/v1beta/models/gemini-neon', model: 'gemini-neon', accountId: 'acc_1', status: 200 },
      { id: 'r_openai', at: '2026-12-24T01:01:00Z', path: '/v1/chat/completions', model: 'gemini-neon', accountId: 'acc_1', status: 200 },
      { id: 'r_claude', at: '2026-12-24T01:00:30Z', path: '/v1/messages', model: 'gemini-neon', accountId: 'acc_1', status: 200 },
      { id: 'r_bad', at: '2026-12-24T01:00:00Z', path: '/v1beta/models/gemini-2.5-pro:unknownOp', model: 'gemini-neon', accountId: 'acc_1', status: 404 },
    ],
  };

  for (const filterVal of ['v1beta', '/v1beta/models']) {
    f.S.filters.endpoint = filterVal;
    assert.deepEqual(
      plain(f.filteredRequests().map(r => [r.id, r.path])),
      [
        ['r_gen', '/v1beta/models:generateContent'],
        ['r_stream', '/v1beta/models:streamGenerateContent'],
        ['r_count', '/v1beta/models:countTokens'],
        ['r_list', '/v1beta/models'],
      ],
      `filter ${filterVal}`,
    );
  }

  f.S.filters.endpoint = '/v1beta/models';
  const app = renderRoute(f, 'requests');
  const endpointSelect = findNodes(app, n => n.id === 'request-endpoint')[0];
  assert.ok(endpointSelect, 'request-endpoint select rendered');
  assert.equal(endpointSelect.value, 'v1beta');
  const optionPairs = endpointSelect.children.map(opt => [opt.value, collectTexts(opt).join('')]);
  assert.ok(optionPairs.some(([v, label]) => v === 'v1beta' && label === '/v1beta/models'));

  f.S.filters.endpoint = 'v1beta';
  const appWithChip = renderRoute(f, 'requests');
  const chip = findNodes(appWithChip, n => n.id === 'clear-request-endpoint')[0];
  assert.ok(chip, 'active endpoint filter chip rendered');
  assert.match(collectTexts(chip).join(''), /\/v1beta\/models/);
});

test('synthetic demo traffic includes /v1beta/models:streamGenerateContent alongside all core endpoints', () => {
  const f = fixture(true);
  const demo = f.makeDemo();
  const paths = new Set(demo.requests.map(r => r.path));
  for (const expected of [
    '/v1/chat/completions',
    '/v1/responses',
    '/v1/messages',
    '/v1beta/models:streamGenerateContent',
    '/v1/images/generations',
    '/mcp',
  ]) {
    assert.ok(paths.has(expected), `demo traffic missing ${expected}`);
  }
});

test('API keys, Client setup, Overview, and Quick Connect surface all 4 protocols trilingually', async () => {
  const copied = [];
  const f = instrumentDom(fixture(true, undefined, {
    clipboard: { writeText: async text => { copied.push(text); } },
  }));
  f.S.overview = f.makeDemo();
  f.S.accounts = f.S.overview.accounts;
  f.S.keys = f.S.overview.keys.filter(k => !k.revokedAt);

  // 1. Trilingual Client setup page description & Gemini CLI snippet / help
  for (const [lang, descNeedle, helpNeedle, snippetNeedle] of [
    ['en', 'Connect via OpenAI (/v1), Anthropic (/v1/messages), Google Gemini (/v1beta), or MCP (/mcp).', 'GOOGLE_GEMINI_BASE_URL (or httpOptions.baseUrl)', 'do NOT append /v1 or /v1beta'],
    ['zh-HK', '透過 OpenAI（/v1）、Anthropic（/v1/messages）、Google Gemini（/v1beta）或 MCP（/mcp）連接應用程式。', '不含 /v1 或 /v1beta 的閘道根網址', '切勿加上 /v1 或 /v1beta'],
    ['zh-CN', '通过 OpenAI（/v1）、Anthropic（/v1/messages）、Google Gemini（/v1beta）或 MCP（/mcp）连接应用。', '不含 /v1 或 /v1beta 的网关根地址', '切勿加上 /v1 或 /v1beta'],
  ]) {
    f.S.lang = lang;
    f.S.snippet = 'gemini';
    f.S.clientModel = 'gemini-helium';
    const app = renderRoute(f, 'models');
    const allText = collectTexts(app).join('\n');
    assert.ok(allText.includes(descNeedle), `${lang} models description`);

    const helpNode = findNodes(app, n => n.id === 'client-snippet-help')[0];
    assert.ok(collectTexts(helpNode).join('').includes(helpNeedle), `${lang} gemini snippet help`);

    const snip = f.snippet();
    assert.ok(snip.includes(snippetNeedle), `${lang} gemini snippet header`);
    assert.match(snip, /export GOOGLE_GEMINI_BASE_URL="http:\/\/fixture\.invalid"/);
    assert.match(snip, /export GEMINI_API_KEY="\$\{GEMINI_GATEWAY_KEY:-<YOUR_GATEWAY_API_KEY>\}"/);
    assert.match(snip, /gemini -m "gemini-helium"/);
    assert.match(snip, /@google\/genai.*httpOptions:\s*\{\s*baseUrl:\s*"http:\/\/fixture\.invalid"\s*\}/);
    assert.match(snip, /gemini-2\.5-pro -> gemini-neon.*gemini-2\.5-flash -> gemini-helium/);
    assert.doesNotMatch(snip, /fixture\.invalid\/v1/);

    const presetSnip = f.presetSnippetText('gemini');
    assert.match(presetSnip, /export GOOGLE_GEMINI_BASE_URL="http:\/\/fixture\.invalid"/);
    assert.match(presetSnip, /gemini -m "gemini-neon"/);
  }

  // 2. Default Client setup view shows Supported protocols badges & Base URL behavior across tabs
  f.S.lang = 'en';
  f.S.snippet = 'curl';
  f.S.clientModel = '';
  let modelsApp = renderRoute(f, 'models');
  const protoStrip = findNodes(modelsApp, n => n.id === 'client-supported-protocols')[0];
  assert.ok(protoStrip, 'client-supported-protocols strip present on default curl view');
  const protoText = collectTexts(protoStrip).join(' · ');
  for (const label of ['OpenAI /v1/chat/completions & /v1/responses', 'Anthropic /v1/messages', 'Google Gemini /v1beta', 'MCP /mcp']) {
    assert.ok(protoText.includes(label), `Supported protocols badge: ${label}`);
  }
  const tabIds = findNodes(modelsApp, n => typeof n.id === 'string' && n.id.startsWith('snippet-')).map(n => n.id);
  assert.deepEqual(tabIds, ['snippet-curl', 'snippet-claude', 'snippet-gemini', 'snippet-python', 'snippet-javascript', 'snippet-mcp-http', 'snippet-mcp-stdio']);

  const capNode = findNodes(modelsApp, n => n.id === 'capabilities-details')[0];
  const capText = collectTexts(capNode).join('\n');
  for (const needle of ['/v1/chat/completions', '/v1/responses', '/v1/messages', 'count_tokens', 'generateContent', 'streamGenerateContent', 'countTokens']) {
    assert.ok(capText.includes(needle), `capabilities-details mentions ${needle}`);
  }

  for (const [tab, expectedBase] of [
    ['curl', 'http://fixture.invalid/v1'],
    ['python', 'http://fixture.invalid/v1'],
    ['javascript', 'http://fixture.invalid/v1'],
    ['claude', 'http://fixture.invalid'],
    ['gemini', 'http://fixture.invalid'],
  ]) {
    f.S.snippet = tab;
    modelsApp = renderRoute(f, 'models');
    const baseInput = findNodes(modelsApp, n => n.id === 'client-base')[0];
    assert.equal(baseInput.value, expectedBase, `#client-base for ${tab}`);
    copied.length = 0;
    await findNodes(modelsApp, n => n.id === 'copy-client-base')[0].listeners.click();
    assert.deepEqual(copied, [expectedBase], `#copy-client-base for ${tab}`);
  }

  // 3. API keys endpoint directory strip displays all 4 protocol endpoints & copies exact URLs
  const keysApp = renderRoute(f, 'keys');
  for (const [id, expectedCopy] of [
    ['copy-keys-base', 'http://fixture.invalid/v1'],
    ['copy-keys-anthropic', 'http://fixture.invalid'],
    ['copy-keys-gemini', 'http://fixture.invalid'],
    ['copy-keys-mcp', 'http://fixture.invalid/mcp'],
  ]) {
    const btnNode = findNodes(keysApp, n => n.id === id)[0];
    assert.ok(btnNode, `#${id} exists on keys page`);
    copied.length = 0;
    await btnNode.listeners.click();
    assert.deepEqual(copied, [expectedCopy], `#${id} copies ${expectedCopy}`);
  }
  assert.ok(findNodes(keysApp, n => n.id === 'keys-mcp-status').length === 1, '#keys-mcp-status exists on keys page');
  const keysText = collectTexts(keysApp).join('\n');
  for (const needle of ['OpenAI /v1/*', 'Anthropic /v1/messages', 'Google Gemini /v1beta/*', '/mcp', 'x-api-key', 'x-goog-api-key', 'ANTHROPIC_BASE_URL', 'GOOGLE_GEMINI_BASE_URL']) {
    assert.ok(keysText.includes(needle), `keys page includes ${needle}`);
  }

  // 4. Overview quickstart protocol line & Accounts bottomDeck Gemini CLI preset tab
  const overviewApp = renderRoute(f, 'overview');
  const quickstart = findNodes(overviewApp, n => n.id === 'overview-quickstart')[0];
  assert.ok(findNodes(quickstart, n => n.id === 'overview-status').length === 1);
  const quickstartText = collectTexts(quickstart).join(' · ');
  for (const needle of ['OpenAI /v1', 'Anthropic /v1/messages', 'Gemini /v1beta', 'MCP /mcp']) {
    assert.ok(quickstartText.includes(needle), `overview quickstart includes ${needle}`);
  }

  const accountsApp = renderRoute(f, 'accounts');
  const presetIds = findNodes(accountsApp, n => typeof n.id === 'string' && n.id.startsWith('preset-')).map(n => n.id);
  assert.deepEqual(presetIds, ['preset-codex', 'preset-claude', 'preset-gemini', 'preset-cline', 'preset-mcp', 'preset-curl']);
  findNodes(accountsApp, n => n.id === 'preset-gemini')[0].listeners.click();
  assert.equal(f.S.preset, 'gemini');
});

test('static GitHub Pages demo auto-enables DEMO, uses 127.0.0.1:18989 in snippets, hides Exit demo/logout, and boots healthy', () => {
  for (const opts of [
    { location: { hostname: 'shawtim.github.io', origin: 'https://shawtim.github.io', href: 'https://shawtim.github.io/gemini-app2api/', search: '' } },
    { staticDemoMeta: true, location: { hostname: 'demo.example.com', origin: 'https://demo.example.com', href: 'https://demo.example.com/', search: '' } },
  ]) {
    const f = instrumentDom(fixture(false, undefined, opts));
    assert.equal(f.STATIC_DEMO, true);
    assert.equal(f.DEMO, true);
    assert.equal(f.gatewayOrigin(), 'http://127.0.0.1:18989');
    assert.equal(f.gatewayBaseUrl(), 'http://127.0.0.1:18989/v1');
    assert.equal(f.gatewayMcpUrl(), 'http://127.0.0.1:18989/mcp');

    f.S.overview = f.makeDemo();
    f.S.accounts = f.S.overview.accounts;
    f.S.keys = f.S.overview.keys.filter(k => !k.revokedAt);
    assert.equal(f.versionTag(), 'demo');
    assert.equal(f.S.accounts[0].terms?.status, 'accepted');
    assert.equal(f.S.accounts[0].routingEligible, true);
    assert.ok(f.S.accounts.slice(0, 3).every(a => a.quota?.usageRows?.length === 2 && a.quota.remainingPercent === null));
    assert.equal(f.historyChecks.size, 3);
    assert.equal(f.memoryChecks.size, 3);
    assert.ok([...f.historyChecks.values()].every(v => v.enabled === true));
    assert.ok([...f.memoryChecks.values()].every(v => v.enabled === false));

    for (const tab of ['curl', 'claude', 'gemini', 'mcp-http']) {
      f.S.snippet = tab;
      const snip = f.snippet();
      assert.match(snip, /http:\/\/127\.0\.0\.1:18989/);
      assert.doesNotMatch(snip, /github\.io|demo\.example\.com/);
    }
    const app = renderRoute(f, 'accounts');
    assert.equal(findNodes(app, n => n.id === 'logout').length, 0);
    const selfHost = findNodes(app, n => n.id === 'demo-self-host')[0];
    assert.ok(selfHost);
    assert.equal(selfHost.attrs.href, 'https://github.com/ShawTim/gemini-app2api#quick-start');
    assert.doesNotMatch(collectTexts(app).join(' '), /Exit demo/);
  }
});
