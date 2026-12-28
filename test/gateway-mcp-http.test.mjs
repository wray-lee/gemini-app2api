import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { deflateSync } from 'node:zlib';
import { fixture, textFrame } from './gateway-fixture.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';

const PACKAGE_VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

function makeTinyPngUrl() {
  const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let i = 0; i < 8; i++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
    return n >>> 0;
  });
  const crc32 = (buf) => {
    let val = 0xffffffff;
    for (const b of buf) val = crcTable[(val ^ b) & 255] ^ (val >>> 8);
    return (val ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type), len = Buffer.alloc(4), crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  const bytes = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${bytes.toString('base64')}`;
}

const TINY_PNG_URL = makeTinyPngUrl();

test('Gateway POST /mcp enforces API key auth, Streamable HTTP lifecycle, LFI block, pool routing, search citations, and sanitized quota', async (t) => {
  const str = (n, value) => m(n, Buffer.from(value));
  const searchFrame = m(
    1003,
    m(
      1,
      Buffer.concat([
        m(
          1,
          Buffer.concat([
            str(1, 'resp-search'),
            m(2, str(1, 'Grounded gateway answer.')),
            m(6, Buffer.concat([v(1, 0), v(2, 8), str(3, 'https://example.org/doc'), str(5, 'Official Doc')])),
            m(14, Buffer.concat([str(5, 'Official Doc'), m(8, str(1, 'https://example.org/doc'))])),
          ]),
        ),
        v(9, 1),
        str(30, 'Used auto model selection'),
        v(41, 6),
        v(42, 1),
        m(8, m(2, Buffer.concat([str(1, 'google'), v(3, 4)]))),
      ]),
    ),
  );
  const f = await fixture({
    accountCount: 2,
    turns: [{ text: 'Gateway MCP reply', mode: 3 }],
  });
  t.after(f.close);

  let uploadedImages = 0;
  f.app.provider.uploadImages = async (_token, imgs) => {
    uploadedImages += imgs.length;
    return imgs.map((img, i) => ({ blobId: `gw_mcp_blob_${i}`, mimeType: img.mimeType }));
  };

  // 1. Auth, Origin DNS-rebinding defense, MCP-Protocol-Version, & HTTP method enforcement
  assert.equal((await f.request('/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 401);
  assert.equal((await f.request('/mcp', { method: 'POST', headers: { Cookie: f.cookie }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 401);
  assert.equal((await f.api('/mcp', { method: 'POST', headers: { Origin: 'https://evil.invalid' }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 403);
  assert.equal((await f.api('/mcp', { method: 'POST', headers: { 'MCP-Protocol-Version': '1999-01-01' }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 400);
  const getRes = await f.api('/mcp', { method: 'GET' });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get('allow'), 'POST');
  assert.equal((await f.api('/mcp?foo=bar', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 400);

  // 2. initialize (2025-11-25 + legacy 2025-03-26), notification -> 202, ping, tools/list, parse error
  const init202511Res = await f.api('/mcp', {
    method: 'POST',
    headers: { 'MCP-Protocol-Version': '2025-11-25' },
    body: { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
  });
  assert.equal(init202511Res.status, 200);
  const init202511Body = await init202511Res.json();
  assert.equal(init202511Body.result.protocolVersion, '2025-11-25');

  const initRes = await f.api('/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
  });
  assert.equal(initRes.status, 200);
  const initBody = await initRes.json();
  assert.equal(initBody.result.protocolVersion, '2025-03-26');
  assert.equal(initBody.result.serverInfo.name, 'gemini-app2api');
  assert.equal(initBody.result.serverInfo.version, PACKAGE_VERSION);

  const notifRes = await f.api('/mcp', {
    method: 'POST',
    headers: { 'MCP-Protocol-Version': '2025-11-25' },
    body: { jsonrpc: '2.0', method: 'notifications/initialized' },
  });
  assert.equal(notifRes.status, 202);

  const pingBody = await (await f.api('/mcp', {
    method: 'POST',
    headers: { 'MCP-Protocol-Version': '2025-11-25' },
    body: { jsonrpc: '2.0', id: 2, method: 'ping' },
  })).json();
  assert.deepEqual(pingBody.result, {});

  const listBody = await (await f.api('/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 3, method: 'tools/list' } })).json();
  assert.deepEqual(listBody.result.tools.map((x) => x.name), ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota']);
  // HTTP /mcp must NOT advertise local filesystem path on images schema
  const askSchema = listBody.result.tools.find((x) => x.name === 'ask_gemini').inputSchema;
  assert.equal(Object.hasOwn(askSchema.properties.images.items.properties, 'path'), false);

  const badJsonRes = await fetch(`${f.base}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${f.key.key}`, 'Content-Type': 'application/json' },
    body: '{bad',
  });
  assert.equal(badJsonRes.status, 200);
  assert.equal((await badJsonRes.json()).error.code, -32700);

  // 3. ask_gemini routes through Gateway pool and supports inline data: image
  const askRes = await f.api('/mcp', {
    method: 'POST',
    body: {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'ask_gemini',
        arguments: { prompt: 'Inspect this pixel', model: 'gemini-neon', images: [{ url: TINY_PNG_URL }] },
      },
    },
  });
  assert.equal(askRes.status, 200);
  const askBody = await askRes.json();
  assert.equal(askBody.result.isError, undefined);
  assert.equal(askBody.result.content[0].text, 'Gateway MCP reply');
  assert.equal(uploadedImages, 1);
  assert.ok(f.app.overview().metrics.requests >= 1);

  // 4. LFI defense: HTTP /mcp strictly rejects local filesystem image paths
  const lfiRes = await f.api('/mcp', {
    method: 'POST',
    body: {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'ask_gemini',
        arguments: { prompt: 'Read local file', images: [{ path: '/etc/passwd' }] },
      },
    },
  });
  assert.equal(lfiRes.status, 200);
  const lfiBody = await lfiRes.json();
  assert.equal(lfiBody.result.isError, true);
  assert.match(lfiBody.result.content[0].text, /LOCAL_IMAGE_PATH_DISABLED/);

  // 5. gemini_search routes native_search through Gateway pool using gemini-auto and formats verified Markdown sources
  let seenSearchOpts = null;
  f.app.provider.openTurn = (_token, opts) => {
    seenSearchOpts = opts;
    return {
      cancel() {},
      getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
      events: (async function* () {
        yield { type: 'frame', bytes: searchFrame };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    };
  };
  const searchRes = await f.api('/mcp', {
    method: 'POST',
    body: {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'gemini_search', arguments: { query: 'gateway search test' } },
    },
  });
  const searchBody = await searchRes.json();
  assert.equal(searchBody.result.isError, undefined, searchBody.result.content?.[0]?.text);
  assert.equal(seenSearchOpts.modeCategory, null);
  assert.equal(seenSearchOpts.thinkingLevel, null);
  assert.equal(seenSearchOpts.smartModelSelection, true);
  assert.equal(seenSearchOpts.temporaryChat, true);
  assert.equal(searchBody.result._meta.model, 'gemini-auto');
  assert.equal(searchBody.result._meta.grounding_verified, true);
  assert.equal(seenSearchOpts.allowNativeTools, true);
  assert.match(searchBody.result.content[0].text, /Grounded gateway answer\./);
  assert.match(searchBody.result.content[0].text, /### Sources/);
  assert.match(searchBody.result.content[0].text, /- \[Official Doc\]\(https:\/\/example\.org\/doc\)/);

  // 6. gemini_quota returns sanitized pool summary with zero emails/tokens/IDs
  const quotaRes = await f.api('/mcp', {
    method: 'POST',
    body: {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'gemini_quota', arguments: {} },
    },
  });
  const quotaBody = await quotaRes.json();
  assert.equal(quotaBody.result.isError, undefined);
  const quotaText = quotaBody.result.content[0].text;
  assert.match(quotaText, /Eligible accounts: 2 \/ 2 total/);
  assert.equal(quotaText.includes('@'), false);
  assert.equal(quotaText.includes('refreshToken'), false);
  assert.equal(quotaText.includes('acc_'), false);

  // 7. bin/gemini-gateway mcp stdio bridge forwards cleanly to POST /mcp
  const cliPath = path.resolve(import.meta.dirname, '..', 'bin/gemini-gateway');
  const runBridge = (input, extraEnv = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, 'mcp'], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GEMINI_GATEWAY_URL: f.base,
        GEMINI_GATEWAY_API_KEY: f.key.key,
        ...extraEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`bridge timed out; stderr=${stderr}`));
    }, 10_000);
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    child.stdin.end(input);
  });
  const stdioInput = [
    JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' }),
    JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/list' }),
  ].join('\n') + '\n';
  const bridge = await runBridge(stdioInput);
  assert.equal(bridge.status, 0, bridge.stderr);
  const bridgeLines = bridge.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(bridgeLines.length, 3);
  assert.equal(bridgeLines.find((x) => x.id === 10).result.serverInfo.name, 'gemini-app2api');
  assert.deepEqual(bridgeLines.find((x) => x.id === 11).result, {});
  assert.deepEqual(bridgeLines.find((x) => x.id === 12).result.tools.map((x) => x.name), ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota']);

  // 8. maxPromptBytes is enforced on POST /mcp ask_gemini
  f.store.updateSettings({ maxPromptBytes: 64 });
  const overPromptBody = await (await f.api('/mcp', {
    method: 'POST',
    body: {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'ask_gemini', arguments: { prompt: 'x'.repeat(200) } },
    },
  })).json();
  assert.equal(overPromptBody.result.isError, true);
  assert.match(overPromptBody.result.content[0].text, /PROMPT_SIZE_LIMIT/);
  f.store.updateSettings({ maxPromptBytes: 0 });

  // 9. bin/gemini-gateway mcp stdio bridge wraps HTTP 401 cleanly into valid JSON-RPC error
  const unauthBridge = await runBridge(
    JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }) + '\n',
    { GEMINI_GATEWAY_API_KEY: 'wrong-key' },
  );
  assert.equal(unauthBridge.status, 0, unauthBridge.stderr);
  const errLine = JSON.parse(unauthBridge.stdout.trim());
  assert.equal(errLine.jsonrpc, '2.0');
  assert.equal(errLine.id, 99);
  assert.equal(errLine.error.code, -32000);

  // 10. MCP tool calls record path '/mcp' in overview request telemetry
  assert.ok(f.app.overview().requests.some((r) => r.path === '/mcp'), 'expected /mcp in overview request metadata');

  // 11. mcpEnabled setting defaults true, validates boolean, and disables POST /mcp with 403 MCP_DISABLED while leaving /v1/* unaffected
  assert.equal(f.store.settings().mcpEnabled, true);
  assert.throws(() => f.store.updateSettings({ mcpEnabled: 'false' }), { code: 'INVALID_SETTINGS' });
  const disableRes = await f.admin('settings', { method: 'PATCH', body: { mcpEnabled: false } });
  assert.equal(disableRes.status, 200);
  assert.equal((await disableRes.json()).mcpEnabled, false);
  const blockedMcp = await f.api('/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 100, method: 'ping' },
  });
  assert.equal(blockedMcp.status, 403);
  assert.equal((await blockedMcp.json()).error.code, 'MCP_DISABLED');
  assert.equal((await f.api('/v1/models')).status, 200);
  const reenableRes = await f.admin('settings', { method: 'PATCH', body: { mcpEnabled: true } });
  assert.equal(reenableRes.status, 200);
  assert.equal((await f.api('/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 101, method: 'ping' },
  })).status, 200);

  // 12. gemini_quota emits per-tier structuredContent + usageRows windows without blending tiers
  f.store.data.accounts[0].subscription = {
    source: 'official',
    provider: 'google-robin',
    rpc: 'GetUserStatus',
    status: 'ok',
    nativeTier: 2,
  };
  f.store.data.accounts[0].quota = {
    source: 'official',
    provider: 'google-robin',
    status: 'ok',
    remainingPercent: null,
    usageRows: [
      { label: 'Weekly limit', providerPercent: 32, percentMeaning: 'used', sourcePath: 'getUsageInfo.3[0].2[1]' },
      { label: 'Current usage', providerPercent: 10, percentMeaning: 'used', sourcePath: 'getUsageInfo.3[0].2[0]' },
      // Untrusted row without sourcePath -> safeQuota marks percentMeaning='unspecified'; must NOT invent remaining %
      { label: 'Unspecified row', providerPercent: 75, percentMeaning: 'unspecified' },
      // Custom/PII-looking label with trusted sourcePath -> canonicalized to generic "Usage window 1"
      { label: 'private-user@example.com custom limit', providerPercent: 25, percentMeaning: 'used', sourcePath: 'getUsageInfo.3[0].2[2]' },
    ],
    updatedAt: new Date().toISOString(),
  };
  f.store.data.accounts[1].subscription = {
    source: 'official',
    provider: 'google-robin',
    rpc: 'GetUserStatus',
    status: 'ok',
    nativeTier: 4,
  };
  f.store.data.accounts[1].quota = {
    source: 'official',
    provider: 'google-robin',
    status: 'ok',
    remainingPercent: null,
    usageRows: [{ label: 'Current usage', providerPercent: 0, percentMeaning: 'used', sourcePath: 'getUsageInfo.3[0].2[0]' }],
    updatedAt: new Date().toISOString(),
  };
  f.store.save();
  const rowQuotaBody = await (await f.api('/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: 'gemini_quota', arguments: {} } },
  })).json();
  assert.match(rowQuotaBody.result.content[0].text, /2 account\(s\) recorded/);
  assert.match(rowQuotaBody.result.content[0].text, /Quota \[pro\].*Current usage 90% left, Weekly limit 68% left, Usage window 1 75% left/);
  assert.match(rowQuotaBody.result.content[0].text, /Quota \[plus\].*Current usage 100% left/);
  assert.doesNotMatch(rowQuotaBody.result.content[0].text, /avg across 2 account/);
  assert.doesNotMatch(rowQuotaBody.result.content[0].text, /Unspecified row/);
  assert.doesNotMatch(rowQuotaBody.result.content[0].text, /private-user@example\.com/);
  const sc = rowQuotaBody.result.structuredContent;
  assert.equal(sc.snapshotCount, 2);
  assert.deepEqual(sc.tiers.map((t) => t.tier), ['pro', 'plus']);
  assert.equal(sc.tiers[0].windows.length, 3);
  assert.equal(sc.tiers[0].windows[0].label, 'Current usage');
  assert.equal(sc.tiers[0].windows[0].avgRemainingPercent, 90);
  assert.equal(sc.tiers[0].windows[1].label, 'Weekly limit');
  assert.equal(sc.tiers[0].windows[1].avgRemainingPercent, 68);
  assert.equal(sc.tiers[0].windows[2].label, 'Usage window 1');
  assert.equal(sc.tiers[0].windows[2].avgRemainingPercent, 75);
  assert.equal(sc.tiers[1].windows[0].avgRemainingPercent, 100);
  assert.equal(JSON.stringify(sc).includes('@'), false);

  // 12b. Disabled accounts are excluded from gemini_quota totals, tiers, and quota snapshots
  f.store.data.accounts[1].enabled = false;
  f.store.save();
  try {
    const disabledQuotaBody = await (await f.api('/mcp', {
      method: 'POST',
      body: { jsonrpc: '2.0', id: 1021, method: 'tools/call', params: { name: 'gemini_quota', arguments: {} } },
    })).json();
    const dsc = disabledQuotaBody.result.structuredContent;
    assert.equal(dsc.totalAccounts, 1);
    assert.equal(dsc.eligibleAccounts, 1);
    assert.equal(dsc.snapshotCount, 1);
    assert.deepEqual(dsc.tiers.map((t) => t.tier), ['pro']);
    assert.equal(dsc.tiers[0].accountCount, 1);
    assert.equal(dsc.tiers[0].windows[0].avgRemainingPercent, 90);
    assert.match(disabledQuotaBody.result.content[0].text, /Eligible accounts: 1 \/ 1 total/);
    assert.match(disabledQuotaBody.result.content[0].text, /1 account\(s\) recorded/);
    assert.doesNotMatch(disabledQuotaBody.result.content[0].text, /\bplus\b/i);
  } finally {
    f.store.data.accounts[1].enabled = true;
    f.store.save();
  }

  // 13. Gateway POST /mcp preserves -32601 Method not found for resources/list and resources/read (standalone UI stays isolated)
  const gwResList = await (await f.api('/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 103, method: 'resources/list' },
  })).json();
  assert.equal(gwResList.error.code, -32601);
  const gwResRead = await (await f.api('/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 104, method: 'resources/read', params: { uri: 'ui://gemini-app/account.html' } },
  })).json();
  assert.equal(gwResRead.error.code, -32601);
  assert.doesNotMatch(rowQuotaBody.result.content[0].text, /none recorded yet/);

  // 13. bin/gemini-gateway mcp bridge translates notifications/cancelled into HTTP abort cancelling upstream work
  let cancelObserved = false;
  let turnEnteredResolve;
  const turnEntered = new Promise((r) => { turnEnteredResolve = r; });
  let cancelObservedResolve;
  const cancelObservedPromise = new Promise((r) => { cancelObservedResolve = r; });
  const origTurn = f.app.provider.runTurn.bind(f.app.provider);
  f.app.provider.runTurn = async (sessionId, body, onDelta, opts) => {
    const text = body?.messages?.[0]?.content || '';
    if (typeof text === 'string' && text.includes('WAIT_FOR_BRIDGE_CANCEL')) {
      return await new Promise((_resolve, reject) => {
        const onAbort = () => {
          cancelObserved = true;
          cancelObservedResolve();
          reject(Object.assign(new Error('Client aborted'), { code: 'CLIENT_DISCONNECTED', status: 499 }));
        };
        if (opts?.signal?.aborted) {
          onAbort();
          return;
        }
        opts?.signal?.addEventListener('abort', onAbort, { once: true });
        turnEnteredResolve();
      });
    }
    return origTurn(sessionId, body, onDelta, opts);
  };
  const cancelChild = spawn(process.execPath, [cliPath, 'mcp'], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GEMINI_GATEWAY_URL: f.base,
      GEMINI_GATEWAY_API_KEY: f.key.key,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let cancelStdout = '';
  cancelChild.stdout.on('data', (c) => { cancelStdout += c.toString('utf8'); });
  const waitWithTimeout = (promise, ms, label) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${label}`)), ms);
    timer.unref?.();
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
  let cancelExit = null;
  try {
    cancelChild.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 201,
      method: 'tools/call',
      params: { name: 'ask_gemini', arguments: { prompt: 'WAIT_FOR_BRIDGE_CANCEL' } },
    }) + '\n');
    await waitWithTimeout(turnEntered, 5000, 'turnEntered');
    cancelChild.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 201 },
    }) + '\n');
    cancelChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 202, method: 'ping' }) + '\n');
    cancelChild.stdin.end();
    [cancelExit] = await Promise.all([
      waitWithTimeout(new Promise((resolve) => cancelChild.on('close', resolve)), 5000, 'cancelChild close'),
      waitWithTimeout(cancelObservedPromise, 5000, 'cancelObserved'),
    ]);
  } finally {
    if (!cancelChild.stdin.destroyed && !cancelChild.stdin.writableEnded) cancelChild.stdin.end();
    if (cancelChild.exitCode === null) cancelChild.kill('SIGTERM');
    f.app.provider.runTurn = origTurn;
  }
  assert.equal(cancelExit, 0);
  assert.equal(cancelObserved, true);
  const cancelOutLines = cancelStdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(cancelOutLines.some((x) => x.id === 202), true);
  assert.equal(cancelOutLines.some((x) => x.id === 201), false);

  // 14. JSON-RPC error contract: valid JSON array [] and empty object {} both return -32600 (not -32700 or 202)
  const arrRes = await f.api('/mcp', { method: 'POST', body: [] });
  assert.equal(arrRes.status, 200);
  assert.equal((await arrRes.json()).error.code, -32600);
  const emptyObjRes = await f.api('/mcp', { method: 'POST', body: {} });
  assert.equal(emptyObjRes.status, 200);
  assert.equal((await emptyObjRes.json()).error.code, -32600);
});

test('Gateway POST /mcp is session-less: session headers are ignored and the chat session record is untouched', async (t) => {
  const reply = (label) => () => ({
    events: {
      async *[Symbol.asyncIterator]() {
        yield { type: 'frame', bytes: textFrame(label, 3, 2) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      },
    },
    cancel() {},
  });
  const f = await fixture({ accountCount: 2, queueWaitMs: 5000, queueMaxPending: 16 });
  t.after(f.close);
  f.app.provider.openTurn = reply('Sessionless MCP reply');

  const session = { 'X-Session-ID': 'mcp_sessionless_probe' };
  const chat = (content) => f.api('/v1/chat/completions', {
    method: 'POST',
    headers: session,
    body: { model: 'gemini-neon', messages: [{ role: 'user', content }] },
  });
  const mcp = () => f.api('/mcp', {
    method: 'POST',
    headers: session,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ask_gemini', arguments: { prompt: 'mcp session probe', model: 'gemini-neon' } },
    },
  });

  // 1. A chat turn establishes the session affinity and its session record.
  const r1 = await chat('first chat turn');
  assert.equal(r1.status, 200);
  await r1.text();
  const affinityAccount = f.app.overview().requests[0].accountId;
  const sessionBefore = f.app.pool.listSessions();
  assert.equal(sessionBefore.length, 1);
  assert.equal(sessionBefore[0].accountId, affinityAccount);
  const failoversBefore = f.app.pool.failovers.length;

  // 2. /mcp carrying the SAME session header must neither join nor mutate that record.
  //    With queueing on, a header-derived identity routed the admission reservation to the
  //    round-robin account and logged a bogus account_unavailable failover against chat affinity.
  const r2 = await mcp();
  assert.equal(r2.status, 200);
  assert.equal((await r2.json()).result.isError, undefined);
  assert.equal(f.app.overview().requests[0].sessionSource, 'mcp');
  assert.equal(f.app.pool.failovers.length, failoversBefore);
  const sessionAfter = f.app.pool.listSessions();
  assert.equal(sessionAfter.length, 1);
  assert.equal(sessionAfter[0].accountId, affinityAccount);
  assert.equal(sessionAfter[0].turns, sessionBefore[0].turns);
  assert.equal(sessionAfter[0].lastUsedAt, sessionBefore[0].lastUsedAt);

  // 3. The next chat turn still lands on the sticky account.
  const r3 = await chat('second chat turn');
  assert.equal(r3.status, 200);
  await r3.text();
  assert.equal(f.app.overview().requests[0].accountId, affinityAccount);

  // 4. MCP-only traffic carrying a session header creates no session record at all.
  const f2 = await fixture({ accountCount: 2, queueWaitMs: 5000, queueMaxPending: 16 });
  t.after(f2.close);
  f2.app.provider.openTurn = reply('MCP only reply');
  const r4 = await f2.api('/mcp', {
    method: 'POST',
    headers: { 'X-Session-ID': 'mcp_only_session' },
    body: {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'ask_gemini', arguments: { prompt: 'mcp only', model: 'gemini-neon' } },
    },
  });
  assert.equal(r4.status, 200);
  assert.equal((await r4.json()).result.isError, undefined);
  assert.equal(f2.app.pool.listSessions().length, 0);
});

test('Gateway POST /mcp gemini_quota projects live routableModels from pool eligibility', async (t) => {
  const f = await fixture({ accountCount: 1 });
  t.after(f.close);

  const callQuota = async () => {
    const res = await f.api('/mcp', {
      method: 'POST',
      body: {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'gemini_quota', arguments: {} },
      },
    });
    assert.equal(res.status, 200);
    return (await res.json()).result;
  };

  // 1. Pro account (nativeTier: 2): neon + carbon + helium + auto
  f.store.data.accounts[0].subscription = {
    source: 'official',
    provider: 'google-robin',
    rpc: 'GetUserStatus',
    status: 'ok',
    nativeTier: 2,
    updatedAt: new Date().toISOString(),
  };
  f.store.save();
  const proRes = await callQuota();
  assert.equal(proRes.isError, undefined);
  assert.deepEqual(proRes.structuredContent.routableModels, [
    'gemini-neon',
    'gemini-carbon',
    'gemini-helium',
    'gemini-auto',
  ]);

  // 2. Plus account (nativeTier: 4): excludes neon & carbon, keeps helium/auto
  f.store.data.accounts[0].subscription.nativeTier = 4;
  f.store.save();
  const plusRes = await callQuota();
  assert.deepEqual(plusRes.structuredContent.routableModels, [
    'gemini-helium',
    'gemini-auto',
  ]);

  // 3. Free-only pool (nativeTier: 1): excludes neon/carbon/helium, keeps auto
  f.store.data.accounts[0].subscription.nativeTier = 1;
  f.store.save();
  const freeRes = await callQuota();
  assert.deepEqual(freeRes.structuredContent.routableModels, [
    'gemini-auto',
  ]);

  // 4. Disabled/empty pool: routableModels is empty array (never pretends static models are live)
  f.store.data.accounts[0].enabled = false;
  f.store.save();
  const emptyRes = await callQuota();
  assert.deepEqual(emptyRes.structuredContent.routableModels, []);
});
