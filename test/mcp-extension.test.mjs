import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { deflateSync } from 'node:zlib';
import { startLoopbackLogin as realStartLoopbackLogin, refreshNativeCredential as realRefreshNativeCredential } from '../native-wire/oauth-loopback.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { createMcpAuthManager, writeStoredCredential } from '../extensions/mcp/auth.js';
import { createMcpFeatureSettingsStore } from '../extensions/mcp/settings.js';
import { createMcpToolHandlers, MCP_TOOL_DEFINITIONS } from '../extensions/mcp/tools.js';
import { createMcpServer } from '../extensions/mcp/server.js';
import { runMcpCli, LOGIN_CHAT_PRIVACY_NOTICE } from '../extensions/mcp/cli.js';
import {
  ACCOUNT_APP_I18N,
  ACCOUNT_APP_LOCALES,
  renderAccountAppHtml,
  resolveAccountAppLocale,
} from '../extensions/mcp/account-app.js';

function makeTinyPng() {
  const crcTable = Uint32Array.from({ length: 256 }, (_, v) => {
    for (let i = 0; i < 8; i++) v = v & 1 ? (v >>> 1) ^ 0xedb88320 : v >>> 1;
    return v >>> 0;
  });
  const crc32 = (buf) => {
    let v = 0xffffffff;
    for (const byte of buf) v = crcTable[(v ^ byte) & 255] ^ (v >>> 8);
    return (v ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type), len = Buffer.alloc(4), crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const TINY_PNG = makeTinyPng();
const TINY_PNG_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
const TINY_GIF = Buffer.from('R0lGODdhAQABAIEAAP8AAAAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw==', 'base64');
const TINY_GIF_URL = `data:image/gif;base64,${TINY_GIF.toString('base64')}`;

test('Bridge update check is app-only, discloses package metadata only, and never queries the user account', async () => {
  let calls=0;
  const update = {current:'0.1.0',latest:'0.2.0',available:true,checkedAt:1};
  const handlers=createMcpToolHandlers({authManager:{status(){throw Error('unexpected account lookup');}},checkUpdates:async ({manual})=>{calls++;assert.equal(manual,true);return update;}});
  try {
    const args={action:'check_updates',manual:true};
    assert.equal((await handlers.callTool('gemini_account_ui_action',args)).isError,true);
    assert.equal(calls,0);
    const result=await handlers.callTool('gemini_account_ui_action',args,{clientSupportsMcpApps:true});
    assert.deepEqual(result.structuredContent,{update});assert.equal(calls,1);
    const trimmed=await handlers.callTool('gemini_account_ui_action',{action:' check_updates ',manual:true},{clientSupportsMcpApps:true});
    assert.deepEqual(trimmed.structuredContent,{update});assert.equal(calls,2);
    const badManual=await handlers.callTool('gemini_account_ui_action',{action:'check_updates',manual:'yes'},{clientSupportsMcpApps:true});
    assert.equal(badManual.isError,true);assert.match(badManual.content[0].text,/INVALID_ARGUMENTS/);
    const nullArgs=await handlers.callTool('gemini_account_ui_action',null,{clientSupportsMcpApps:true});
    assert.equal(nullArgs.isError,true);assert.match(nullArgs.content[0].text,/INVALID_ARGUMENTS/);
    assert.equal(calls,2);
    assert.match(renderAccountAppHtml(), /runtime-update/);
    assert.notEqual(renderAccountAppHtml(),renderAccountAppHtml({autoCheckUpdates:true}));
  } finally { handlers.dispose(); }
});

test('MCP stdio server handles initialize, ping, tools/list, invalid JSON, unknown method, and cancellation', async () => {
  let aborted = false;
  let releaseTool;
  const toolHandlers = {
    tools: MCP_TOOL_DEFINITIONS,
    callTool: async (name, args, { signal }) => {
      if (name === 'ask_gemini' && args.prompt === 'hang') {
        return await new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            resolve({ isError: true, content: [{ type: 'text', text: 'aborted' }] });
          }, { once: true });
          releaseTool = () => resolve({ content: [{ type: 'text', text: 'done' }] });
        });
      }
      return { content: [{ type: 'text', text: `ok:${name}` }] };
    },
  };

  const server = createMcpServer({ toolHandlers, version: '0.1.0' });
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  output.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
      lines.push(JSON.parse(line));
    }
  });

  const runner = server.startStdio({ input, output });
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'unknown/method' }) + '\n');
  input.write('{bad json\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ask_gemini', arguments: { prompt: 'hang' } } }) + '\n');
  await new Promise((r) => setTimeout(r, 20));
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5, reason: 'user cancel' } }) + '\n');
  await new Promise((r) => setTimeout(r, 20));
  input.end();
  await runner.done;
  releaseTool?.();

  assert.equal(aborted, true);
  assert.equal(lines.find((l) => l.id === 1).result.protocolVersion, '2025-03-26');
  assert.deepEqual(lines.find((l) => l.id === 2).result, {});
  assert.deepEqual(
    lines.find((l) => l.id === 3).result.tools.map((t) => t.name),
    ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account'],
  );
  assert.equal(lines.find((l) => l.id === 4).error.code, -32601);
  assert.equal(lines.find((l) => l.id === null).error.code, -32700);
  // Cancelled request id=5 must not emit a response.
  assert.equal(lines.find((l) => l.id === 5), undefined);
});

test('MCP authManager performs real loopback login + scoped refresh + 0600 storage + single-flight refresh', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-auth-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const authPath = path.join(tmpDir, 'auth.json');

  const fetchCalls = [];
  const syntheticFetch = async (url, init) => {
    const bodyText = String(init?.body ?? '');
    fetchCalls.push({ url: String(url), bodyText });
    if (bodyText.includes('grant_type=authorization_code')) {
      return new Response(
        JSON.stringify({ access_token: 'initial-flex', refresh_token: 'refresh-mcp-1', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (bodyText.includes('grant_type=refresh_token')) {
      return new Response(
        JSON.stringify({ access_token: `scoped-token-${fetchCalls.length}`, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  let termsCalled = 0;
  let refreshCalls = 0;
  const auth = createMcpAuthManager({
    authPath,
    env: {},
    startLoopbackLogin: (cfg, opts) => realStartLoopbackLogin(cfg, { ...opts, fetchImpl: syntheticFetch }),
    refreshNativeCredential: async (cfg, token, opts) => {
      refreshCalls++;
      return realRefreshNativeCredential(cfg, token, { ...opts, fetchImpl: syntheticFetch });
    },
    acceptGoogleMainTerms: async () => { termsCalled++; },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });

  // Trigger real loopback login via remote callback paste on PassThrough streams.
  const input = new PassThrough();
  const output = new PassThrough();
  let printed = '';
  output.on('data', (chunk) => {
    printed += chunk.toString('utf8');
    const match = printed.match(/https:\/\/accounts\.google\.com\/\S+/);
    if (match && !input.writableEnded) {
      const authUrl = new URL(match[0]);
      const redirectUri = authUrl.searchParams.get('redirect_uri');
      const state = authUrl.searchParams.get('state');
      input.end(`${redirectUri}?code=synthetic-mcp-code&state=${state}\n`);
    }
  });

  const loginRes = await auth.login({ remote: true, input, output });
  assert.equal(loginRes.subscriptionTier, 'pro');
  assert.equal(termsCalled, 1, 'CLI login accepts native Gemini ToS by default after upfront disclosure');
  assert.match(printed, /accepts native Gemini Terms of Service/i);
  assert.match(printed, /--no-accept-terms/);
  assert.equal(refreshCalls, 1);
  assert.equal(fs.statSync(authPath).mode & 0o777, 0o600);
  assert.equal(auth.status().signedIn, true);
  assert.equal(auth.status().subscriptionTier, 'pro');

  // Explicit --no-accept-terms (acceptTerms: false) skips acceptGoogleMainTerms and discloses opt-out
  const optOutIn = new PassThrough();
  const optOutOut = new PassThrough();
  let optOutPrinted = '';
  optOutOut.on('data', (chunk) => {
    optOutPrinted += chunk.toString('utf8');
    const match = optOutPrinted.match(/https:\/\/accounts\.google\.com\/\S+/);
    if (match && !optOutIn.writableEnded) {
      const authUrl = new URL(match[0]);
      optOutIn.end(`${authUrl.searchParams.get('redirect_uri')}?code=synthetic-mcp-optout&state=${authUrl.searchParams.get('state')}\n`);
    }
  });
  await auth.login({ remote: true, acceptTerms: false, input: optOutIn, output: optOutOut });
  assert.equal(termsCalled, 1, 'acceptTerms: false must skip acceptGoogleMainTerms');
  assert.match(optOutPrinted, /Native Gemini Terms of Service acceptance is disabled/i);

  // Expire access token on disk and fire 3 concurrent getValidCredential calls -> single-flight refresh only calls refresh once!
  writeStoredCredential(authPath, { refresh: 'refresh-mcp-1', access: 'stale', expires: 1, subscriptionTier: 'pro' });
  const [c1, c2, c3] = await Promise.all([
    auth.getValidCredential(),
    auth.getValidCredential(),
    auth.getValidCredential(),
  ]);
  assert.equal(refreshCalls, 3);
  assert.equal(c1.access, c2.access);
  assert.equal(c2.access, c3.access);

  // Logout removes stored credentials.
  assert.equal(auth.logout(), true);
  assert.equal(auth.status().signedIn, false);
});

test('ask_gemini, gemini_search, and gemini_quota work in direct mode and free-tier auto mode (ignoring GEMINI_GATEWAY_URL)', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-tools-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const imgPath = path.join(tmpDir, 'sample.png');
  fs.writeFileSync(imgPath, TINY_PNG);
  const symImgPath = path.join(tmpDir, 'link.png');
  fs.symlinkSync(imgPath, symImgPath);

  const makeFrame = (text, { mode = 3, thinking = 2, attribution = 'Used 4 Neon High model', search = false } = {}) => {
    const str = (n, value) => m(n, Buffer.from(value));
    const modelExtra = search
      ? [
          m(6, Buffer.concat([v(1, 0), v(2, 8), str(3, 'https://example.com/a'), str(5, 'Example A')])),
          m(6, Buffer.concat([v(1, 8), v(2, 16), str(3, 'https://example.com/b'), str(5, 'Example B')])),
          m(14, Buffer.concat([str(5, 'Example A'), m(8, str(1, 'https://example.com/a'))])),
          m(14, Buffer.concat([str(5, 'Example B'), m(8, str(1, 'https://example.com/b'))])),
        ]
      : [];
    const inner = [
      m(1, Buffer.concat([str(1, 'resp-1'), m(2, str(1, text)), ...modelExtra])),
      v(9, 1),
      str(30, attribution),
      v(41, mode),
      v(42, thinking),
      ...(search ? [m(8, m(2, Buffer.concat([str(1, 'google'), v(3, 4)])))] : []),
    ];
    return m(1003, m(1, Buffer.concat(inner)));
  };

  let tier = 'pro';
  let subscriptionRpc = 'GetUserStatus';
  let forceAuthFailOnce = true;
  const seenTurns = [];
  const authManager = {
    getValidCredential: async ({ forceRefresh = false } = {}) => ({
      type: 'oauth',
      refresh: 'r1',
      access: forceRefresh ? 'tok-refreshed' : 'tok-1',
      expires: Date.now() + 600_000,
      subscriptionTier: tier,
      ...(subscriptionRpc ? { subscriptionRpc } : {}),
    }),
  };

  const handlers = createMcpToolHandlers({
    authManager,
    env: {},
    uploadImages: async (_token, imgs) => imgs.map((img, i) => ({ blobId: `mcp_blob_${i}`, mimeType: img.mimeType })),
    openTurn: (accessToken, opts) => {
      seenTurns.push({ accessToken, opts });
      if (forceAuthFailOnce) {
        forceAuthFailOnce = false;
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 401, grpcStatus: 16, ended: true }),
          events: (async function* () {
            throw Object.assign(new Error('auth expired'), { code: 'NATIVE_PERMISSION_OR_AUTH', status: 401 });
          })(),
        };
      }
      const isSearch = Boolean(opts.allowNativeTools);
      const isAuto = Boolean(opts.smartModelSelection);
      const isHydrogen = opts.modeCategory === 1;
      const text = isSearch ? 'Grounded answer.' : isAuto ? 'reply:gemini-auto' : isHydrogen ? 'reply:gemini-helium' : 'reply:gemini-neon';
      const frame = makeFrame(text, {
        mode: isAuto || isHydrogen ? 1 : 3,
        thinking: opts.thinkingLevel ?? 2,
        attribution: isAuto || isHydrogen ? 'Used 4 Hydrogen model' : 'Used 4 Neon High model',
        search: isSearch,
      });
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (async function* () {
          yield { type: 'frame', bytes: frame };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-sub') }),
    decodeUsageInfo: () => ({
      usageRows: [{ label: 'Daily limit', providerPercent: 25, percentMeaning: 'used' }],
    }),
    decodeSubscription: () => ({ tier: 'ultra' }),
  });

  // 1. ask_gemini retries once after auth refresh and loads both local file PNG and inline data URL
  const askRes = await handlers.callTool('ask_gemini', {
    prompt: 'Review these images',
    system: 'Be concise',
    model: 'gemini-argon',
    thinking_level: 'low',
    images: [{ path: imgPath }, { url: TINY_PNG_URL }],
  });
  assert.equal(askRes.isError, undefined, askRes.content?.[0]?.text);
  assert.equal(askRes.content[0].text, 'reply:gemini-neon');
  assert.equal(seenTurns.length, 2);
  assert.equal(seenTurns[1].accessToken, 'tok-refreshed');
  assert.equal(seenTurns[1].opts.thinkingLevel, 1);
  assert.equal(seenTurns[1].opts.images.length, 2);

  // 1b. ask_gemini accepts local .gif files (magic-byte detected) and inline data:image/gif URLs
  const gifPath = path.join(tmpDir, 'sample.gif');
  fs.writeFileSync(gifPath, TINY_GIF);
  const gifAskRes = await handlers.callTool('ask_gemini', {
    prompt: 'Inspect these GIFs',
    images: [{ path: gifPath }, { url: TINY_GIF_URL }],
  });
  assert.equal(gifAskRes.isError, undefined, gifAskRes.content?.[0]?.text);
  assert.deepEqual(
    seenTurns.at(-1).opts.images.map((img) => img.mimeType),
    ['image/gif', 'image/gif'],
  );

  // 2. Symlinked image path is rejected safely
  const symRes = await handlers.callTool('ask_gemini', { prompt: 'x', images: [{ path: symImgPath }] });
  assert.equal(symRes.isError, true);
  assert.match(symRes.content[0].text, /INVALID_IMAGE_PATH/);

  // 3. Free tier auto-routes ask_gemini to gemini-auto
  tier = 'free';
  const freeRes = await handlers.callTool('ask_gemini', { prompt: 'hello', model: 'gemini-neon' });
  assert.equal(freeRes.isError, undefined, freeRes.content?.[0]?.text);
  assert.equal(freeRes.content[0].text, 'reply:gemini-auto');
  assert.equal(seenTurns.at(-1).opts.smartModelSelection, true);

  // 3b. Confirmed Plus defaults omitted ask_gemini model to gemini-helium, keeps explicit gemini-neon untouched,
  //     and unconfirmed Plus (no subscriptionRpc) keeps default gemini-neon.
  tier = 'plus';
  subscriptionRpc = 'GetUserStatus';
  const plusDefaultRes = await handlers.callTool('ask_gemini', { prompt: 'hello plus default' });
  assert.equal(plusDefaultRes.isError, undefined, plusDefaultRes.content?.[0]?.text);
  assert.equal(plusDefaultRes.content[0].text, 'reply:gemini-helium');
  assert.equal(seenTurns.at(-1).opts.modeCategory, 1);

  const plusExplicitRes = await handlers.callTool('ask_gemini', { prompt: 'hello plus explicit', model: 'gemini-neon' });
  assert.equal(plusExplicitRes.isError, undefined, plusExplicitRes.content?.[0]?.text);
  assert.equal(plusExplicitRes.content[0].text, 'reply:gemini-neon');
  assert.equal(seenTurns.at(-1).opts.modeCategory, 3);

  subscriptionRpc = null;
  const plusUnconfirmedRes = await handlers.callTool('ask_gemini', { prompt: 'hello plus unconfirmed' });
  assert.equal(plusUnconfirmedRes.isError, undefined, plusUnconfirmedRes.content?.[0]?.text);
  assert.equal(plusUnconfirmedRes.content[0].text, 'reply:gemini-neon');
  assert.equal(seenTurns.at(-1).opts.modeCategory, 3);
  subscriptionRpc = 'GetUserStatus';

  // 4. gemini_search routes native_search=true through gemini-auto with allowNativeTools=true and renders verified Markdown sources
  tier = 'plus';
  const searchRes = await handlers.callTool('gemini_search', { query: 'latest node lts' });
  assert.equal(searchRes.isError, undefined, searchRes.content?.[0]?.text);
  assert.match(searchRes.content[0].text, /Grounded answer\./);
  assert.match(searchRes.content[0].text, /### Sources/);
  assert.match(searchRes.content[0].text, /- \[Example A\]\(https:\/\/example\.com\/a\)/);
  assert.match(searchRes.content[0].text, /- \[Example B\]\(https:\/\/example\.com\/b\)/);
  assert.equal(seenTurns.at(-1).opts.allowNativeTools, true);
  assert.equal(seenTurns.at(-1).opts.modeCategory, null);
  assert.equal(seenTurns.at(-1).opts.thinkingLevel, null);
  assert.equal(seenTurns.at(-1).opts.smartModelSelection, true);
  assert.equal(seenTurns.at(-1).opts.temporaryChat, true);

  // 5. gemini_quota returns formatted subscription + usage rows
  const quotaRes = await handlers.callTool('gemini_quota', {});
  assert.equal(quotaRes.isError, undefined);
  assert.match(quotaRes.content[0].text, /AI Ultra/);
  assert.match(quotaRes.content[0].text, /Daily limit/);

  // 6. Direct-only contract: GEMINI_GATEWAY_URL in env is ignored; status stays oauth and tools include gemini-auto
  const ignoredGwAuth = createMcpAuthManager({
    authPath: path.join(os.tmpdir(), `mcp-unused-${Date.now()}.json`),
    env: { GEMINI_GATEWAY_URL: 'http://127.0.0.1:49688', GEMINI_GATEWAY_API_KEY: 'gw-key' },
  });
  assert.equal(ignoredGwAuth.status().mode, 'oauth');
  assert.equal(ignoredGwAuth.status().signedIn, false);
  const directHandlers = createMcpToolHandlers({ authManager: ignoredGwAuth });
  const askToolEnum = directHandlers.tools.find((x) => x.name === 'ask_gemini').inputSchema.properties.model.enum;
  assert.equal(askToolEnum.includes('gemini-auto'), true);
  const unsignedRes = await directHandlers.callTool('ask_gemini', { prompt: 'hello' });
  assert.equal(unsignedRes.isError, true);
  assert.match(unsignedRes.content[0].text, /npx mcp-gemini-app login/);
});

test('MCP ask_gemini offers gemini-carbon in the direct schema, sends native mode 8 on Ultra, and still routes Free to gemini-auto', async () => {
  const direct = MCP_TOOL_DEFINITIONS.find((x) => x.name === 'ask_gemini').inputSchema.properties.model.enum;
  assert.deepEqual(direct, ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-helium-low', 'gemini-flash-lite', 'gemini-auto']);
  // The handlers expose the same direct enum (the standalone extension is direct native HTTP/2 only).
  const handlerEnum = createMcpToolHandlers({ authManager: {} }).tools.find((x) => x.name === 'ask_gemini').inputSchema.properties.model.enum;
  assert.deepEqual(handlerEnum, direct);

  const str = (n, value) => m(n, Buffer.from(value));
  const frame = (text, { mode, thinking, attribution }) =>
    m(1003, m(1, Buffer.concat([
      m(1, Buffer.concat([str(1, 'resp-1'), m(2, str(1, text))])),
      v(9, 1),
      str(30, attribution),
      v(41, mode),
      v(42, thinking),
    ])));
  const run = async (tier) => {
    const seen = [];
    const handlers = createMcpToolHandlers({
      authManager: {
        getValidCredential: async () => ({ type: 'oauth', refresh: 'r1', access: 'tok-1', expires: Date.now() + 600_000, subscriptionTier: tier, subscriptionRpc: 'GetUserStatus' }),
      },
      env: {},
      openTurn: (_token, opts) => {
        seen.push(opts);
        const bytes = tier === 'free'
          ? frame('reply:gemini-auto', { mode: 1, thinking: 0, attribution: 'Used 4 Hydrogen model' })
          : frame('reply:gemini-carbon', { mode: 8, thinking: 2, attribution: 'Used 4 Carbon High model' });
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
          events: (async function* () {
            yield { type: 'frame', bytes };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })(),
        };
      },
    });
    const res = await handlers.callTool('ask_gemini', { prompt: 'hello', model: 'gemini-carbon' });
    return { res, seen };
  };

  const ultra = await run('ultra');
  assert.equal(ultra.res.isError, undefined, ultra.res.content?.[0]?.text);
  assert.equal(ultra.res.content[0].text, 'reply:gemini-carbon');
  assert.equal(ultra.seen.length, 1);
  assert.equal(ultra.seen[0].modeCategory, 8);

  const free = await run('free');
  assert.equal(free.res.isError, undefined, free.res.content?.[0]?.text);
  assert.equal(free.res.content[0].text, 'reply:gemini-auto');
  assert.equal(free.seen.at(-1).smartModelSelection, true);
});

test('MCP authManager treats external multi-provider Pi auth.json as strictly read-only on refresh, login, and logout', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pi-auth-ro-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const piAuthPath = path.join(tmpDir, 'auth.json');
  const originalPiAuth = {
    anthropic: { type: 'api', key: 'sk-ant-keep-me' },
    'gemini-app': { type: 'oauth', refresh: 'pi-refresh-1', access: 'stale-access', expires: 1, subscriptionTier: 'pro' },
  };
  fs.writeFileSync(piAuthPath, JSON.stringify(originalPiAuth, null, 2), { mode: 0o600 });

  let refreshCount = 0;
  const auth = createMcpAuthManager({
    authPath: piAuthPath,
    env: {},
    refreshNativeCredential: async () => {
      refreshCount++;
      return { accessToken: `mem-access-${refreshCount}`, expiresInSeconds: 3600 };
    },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'ultra' }),
  });

  const cred1 = await auth.getValidCredential();
  assert.equal(cred1.access, 'mem-access-1');
  assert.equal(cred1.readOnlyExternal, true);
  // Subsequent call reuses in-memory refreshed token without re-refreshing or touching disk.
  const cred2 = await auth.getValidCredential();
  assert.equal(cred2.access, 'mem-access-1');
  assert.equal(refreshCount, 1);

  // External Pi auth.json on disk is completely untouched (anthropic key preserved!).
  const onDisk = JSON.parse(fs.readFileSync(piAuthPath, 'utf8'));
  assert.deepEqual(onDisk, originalPiAuth);

  // logout() and login() refuse to delete or overwrite the external multi-provider Pi file.
  assert.throws(() => auth.logout(), { code: 'REFUSE_DELETE_EXTERNAL_AUTH' });
  await assert.rejects(() => auth.login({ remote: true }), { code: 'UNSAFE_AUTH_OVERWRITE' });
  assert.deepEqual(JSON.parse(fs.readFileSync(piAuthPath, 'utf8')), originalPiAuth);

  // Also refuse unmanaged Pi auth.json WITHOUT gemini-app and corrupt JSON files (fail-closed ownership).
  const otherPiPath = path.join(tmpDir, 'pi-other.json');
  fs.writeFileSync(otherPiPath, JSON.stringify({ anthropic: { type: 'api', key: 'sk-keep' } }), { mode: 0o600 });
  const otherAuth = createMcpAuthManager({ authPath: otherPiPath, env: {} });
  assert.throws(() => otherAuth.logout(), { code: 'REFUSE_DELETE_EXTERNAL_AUTH' });
  await assert.rejects(() => otherAuth.login({ remote: true }), { code: 'UNSAFE_AUTH_OVERWRITE' });
  assert.deepEqual(JSON.parse(fs.readFileSync(otherPiPath, 'utf8')), { anthropic: { type: 'api', key: 'sk-keep' } });

  const corruptPath = path.join(tmpDir, 'corrupt.json');
  fs.writeFileSync(corruptPath, '{not valid json', { mode: 0o600 });
  const corruptAuth = createMcpAuthManager({ authPath: corruptPath, env: {} });
  assert.throws(() => corruptAuth.logout(), { code: 'REFUSE_DELETE_EXTERNAL_AUTH' });
  await assert.rejects(() => corruptAuth.login({ remote: true }), { code: 'UNSAFE_AUTH_OVERWRITE' });
  assert.equal(fs.readFileSync(corruptPath, 'utf8'), '{not valid json');

  // Logout during in-flight refresh on MCP-owned store must reject and never resurrect deleted file.
  const ownedPath = path.join(tmpDir, 'owned.json');
  writeStoredCredential(ownedPath, { refresh: 'owned-refresh-1', access: 'stale', expires: 1, subscriptionTier: 'pro' });
  let releaseRefresh;
  const slowAuth = createMcpAuthManager({
    authPath: ownedPath,
    env: {},
    refreshNativeCredential: async () => {
      await new Promise((r) => { releaseRefresh = r; });
      return { accessToken: 'late-token', expiresInSeconds: 3600 };
    },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  const pendingRefresh = slowAuth.getValidCredential();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(slowAuth.logout(), true);
  assert.equal(fs.existsSync(ownedPath), false);
  releaseRefresh();
  await assert.rejects(() => pendingRefresh, { code: 'OAUTH_LOGGED_OUT' });
  assert.equal(fs.existsSync(ownedPath), false);

  // Concurrent new login (rename to a new inode, even with the SAME refresh token) during refresh must not be overwritten.
  writeStoredCredential(ownedPath, { refresh: 'same-refresh-1', access: 'stale-old', expires: 1, subscriptionTier: 'pro' });
  let releaseSameRefresh;
  const inodeAuth = createMcpAuthManager({
    authPath: ownedPath,
    env: {},
    refreshNativeCredential: async () => {
      await new Promise((r) => { releaseSameRefresh = r; });
      return { accessToken: 'old-refresh-token', expiresInSeconds: 3600 };
    },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  const pendingInodeRefresh = inodeAuth.getValidCredential();
  await new Promise((r) => setTimeout(r, 15));
  // External process completes a fresh login (renameSync -> brand new inode) with the SAME refresh token.
  writeStoredCredential(ownedPath, { refresh: 'same-refresh-1', access: 'brand-new-login-access', expires: Date.now() + 600_000, subscriptionTier: 'ultra' });
  releaseSameRefresh();
  await assert.rejects(() => pendingInodeRefresh, { code: 'OAUTH_ACCOUNT_CHANGED' });
  assert.equal(JSON.parse(fs.readFileSync(ownedPath, 'utf8')).access, 'brand-new-login-access');

  // Foreign file with version:1 + type:'oauth' + refresh BUT extra app-specific keys is refused fail-closed.
  const foreignOauthPath = path.join(tmpDir, 'foreign-oauth.json');
  const foreignPayload = { version: 1, type: 'oauth', refresh: 'foreign-r', foreignAppSecret: 'keep' };
  fs.writeFileSync(foreignOauthPath, JSON.stringify(foreignPayload), { mode: 0o600 });
  const foreignAuth = createMcpAuthManager({ authPath: foreignOauthPath, env: {} });
  assert.throws(() => foreignAuth.logout(), { code: 'REFUSE_DELETE_EXTERNAL_AUTH' });
  await assert.rejects(() => foreignAuth.login({ remote: true }), { code: 'UNSAFE_AUTH_OVERWRITE' });
  assert.deepEqual(JSON.parse(fs.readFileSync(foreignOauthPath, 'utf8')), foreignPayload);

  // Foreign file with version:1 + type:'oauth' + refresh + foreign owner is refused fail-closed.
  const foreignOwnerPath = path.join(tmpDir, 'foreign-owner.json');
  const foreignOwnerPayload = { owner: 'other-app', version: 1, type: 'oauth', refresh: 'foreign-r' };
  fs.writeFileSync(foreignOwnerPath, JSON.stringify(foreignOwnerPayload), { mode: 0o600 });
  const foreignOwnerAuth = createMcpAuthManager({ authPath: foreignOwnerPath, env: {} });
  assert.throws(() => foreignOwnerAuth.logout(), { code: 'REFUSE_DELETE_EXTERNAL_AUTH' });
  await assert.rejects(() => foreignOwnerAuth.login({ remote: true }), { code: 'UNSAFE_AUTH_OVERWRITE' });
  assert.deepEqual(JSON.parse(fs.readFileSync(foreignOwnerPath, 'utf8')), foreignOwnerPayload);

  // External read-only Pi file on a read-only directory (0o500) still refreshes & keeps rotated refresh token even when disk expires is later.
  const roDir = path.join(tmpDir, 'ro-mount');
  fs.mkdirSync(roDir, { mode: 0o700 });
  const rotPiPath = path.join(roDir, 'pi-rot.json');
  fs.writeFileSync(rotPiPath, JSON.stringify({
    anthropic: { key: 'keep' },
    'gemini-app': { type: 'oauth', refresh: 'pi-orig-refresh', access: 'stale', expires: Date.now() + 9_999_999 },
  }), { mode: 0o400 });
  fs.chmodSync(roDir, 0o500);
  try {
    const seenRefreshes = [];
    const rotAuth = createMcpAuthManager({
      authPath: rotPiPath,
      env: {},
      refreshNativeCredential: async (_cfg, r) => {
        seenRefreshes.push(r);
        return { refreshToken: 'pi-rotated-refresh', accessToken: `tok-${seenRefreshes.length}`, expiresInSeconds: 3600 };
      },
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
    });
    const r1 = await rotAuth.getValidCredential({ forceRefresh: true });
    assert.equal(r1.access, 'tok-1');
    // Next call hits in-memory rotated credential even though disk expires is larger than r1.expires!
    const r2 = await rotAuth.getValidCredential();
    assert.equal(r2.access, 'tok-1');
    assert.equal(seenRefreshes.length, 1);
    // Forced refresh uses rotated refresh token rather than stale disk token, with zero lockfile created in roDir.
    const r3 = await rotAuth.getValidCredential({ forceRefresh: true });
    assert.equal(r3.access, 'tok-2');
    assert.deepEqual(seenRefreshes, ['pi-orig-refresh', 'pi-rotated-refresh']);
    assert.equal(fs.existsSync(`${rotPiPath}.lock`), false);
  } finally {
    fs.chmodSync(roDir, 0o700);
  }

  // Direct tool retry pins original account epoch: switching account after attempt 1 fails closed.
  const pinPath = path.join(tmpDir, 'pin-auth.json');
  writeStoredCredential(pinPath, { refresh: 'acct-A', access: 'tok-A', expires: Date.now() + 600_000, subscriptionTier: 'pro' });
  const pinAuth = createMcpAuthManager({
    authPath: pinPath,
    env: {},
    refreshNativeCredential: async (_cfg, r) => ({ accessToken: `fresh-${r}`, expiresInSeconds: 3600 }),
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  let pinTurnCalls = 0;
  const pinTools = createMcpToolHandlers({
    authManager: pinAuth,
    env: {},
    openTurn: () => {
      pinTurnCalls++;
      // Switch stored account on disk to acct-B before retry!
      writeStoredCredential(pinPath, { refresh: 'acct-B', access: 'tok-B', expires: Date.now() + 600_000, subscriptionTier: 'pro' });
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 401, grpcStatus: 16, ended: true }),
        events: (async function* () {
          yield { type: 'end', httpStatus: 401, grpcStatus: 16 };
        })(),
      };
    },
  });
  const pinRes = await pinTools.callTool('ask_gemini', { prompt: 'secret for A' });
  assert.equal(pinRes.isError, true);
  assert.match(pinRes.content[0].text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(pinTurnCalls, 1, 'must never replay Account A prompt to Account B');
});

test('MCP stdio server drops only an oversized line and continues serving subsequent lines in the same chunk', async () => {
  const server = createMcpServer({
    toolHandlers: { tools: MCP_TOOL_DEFINITIONS, callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }) },
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  output.on('data', (c) => {
    for (const l of c.toString('utf8').split('\n').filter(Boolean)) lines.push(JSON.parse(l));
  });
  const runner = server.startStdio({ input, output, maxLineBytes: 128 });
  const oversized = 'x'.repeat(200) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }) + '\n';
  input.end(oversized);
  await runner.done;
  assert.equal(lines.length, 2);
  assert.equal(lines[0].error.code, -32600);
  assert.equal(lines[1].id, 9);
  assert.deepEqual(lines[1].result, {});
});

test('MCP CLI --version, --help, and unknown command return expected exit codes', async () => {
  const run = async (argv) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = '', err = '';
    stdout.on('data', (c) => { out += c.toString('utf8'); });
    stderr.on('data', (c) => { err += c.toString('utf8'); });
    const code = await runMcpCli(argv, { stdout, stderr, env: {} });
    return { code, out, err };
  };
  const v = await run(['--version']);
  assert.equal(v.code, 0);
  assert.match(v.out.trim(), /^\d+\.\d+\.\d+$/);

  const h = await run(['--help']);
  assert.equal(h.code, 0);
  assert.match(h.out, /mcp-gemini-app/);

  const bad = await run(['bogus']);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /Unknown command/);
});

test('MCP CLI login validates flags strictly so malformed opt-out flags fail closed before OAuth', async () => {
  const calls = [];
  const authManager = {
    login: async (opts) => {
      calls.push({ remote: opts.remote, acceptTerms: opts.acceptTerms });
      return { subscriptionTier: 'pro', accountEmail: 'dev@example.com', authPath: '/tmp/auth.json' };
    },
  };
  const run = async (argv) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = '', err = '';
    stdout.on('data', (c) => { out += c.toString('utf8'); });
    stderr.on('data', (c) => { err += c.toString('utf8'); });
    const code = await runMcpCli(argv, { stdout, stderr, env: {}, authManager });
    return { code, out, err };
  };

  assert.equal((await run(['login'])).code, 0);
  assert.equal((await run(['login', '--no-accept-terms'])).code, 0);
  assert.equal((await run(['login', '--remote', '--accept-terms'])).code, 0);
  assert.deepEqual(calls, [
    { remote: false, acceptTerms: true },
    { remote: false, acceptTerms: false },
    { remote: true, acceptTerms: true },
  ]);

  const conflict = await run(['login', '--accept-terms', '--no-accept-terms']);
  assert.equal(conflict.code, 1);
  assert.match(conflict.err, /Cannot combine --accept-terms and --no-accept-terms/);

  for (const badArgv of [
    ['login', '--accept-terms=false'],
    ['login', '--no-accept-term'],
    ['login', '--no-accept-terms=true'],
    ['login', '--accept-terms', 'false'],
  ]) {
    const res = await run(badArgv);
    assert.equal(res.code, 1, `expected failure for ${badArgv.join(' ')}`);
    assert.match(res.err, /Unknown argument for `login`/);
  }
  assert.equal(calls.length, 3, 'invalid or conflicting login flags must never invoke auth.login');
});

test('MCP CLI chat-privacy reminder goes to stderr only, keeping stdout machine-readable (pipeline/JSON safe)', async () => {
  const run = async (argv, authManager, env = {}) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = '', err = '';
    stdout.on('data', (c) => { out += c.toString('utf8'); });
    stderr.on('data', (c) => { err += c.toString('utf8'); });
    const code = await runMcpCli(argv, { stdout, stderr, env, authManager });
    return { code, out, err };
  };

  // 1. login: reminder on stderr, stdout keeps exactly the one signed-in line.
  const loginAuth = {
    login: async () => ({ subscriptionTier: 'pro', accountEmail: 'dev@example.com', authPath: '/tmp/auth.json' }),
  };
  const login = await run(['login'], loginAuth);
  assert.equal(login.code, 0);
  assert.equal(login.out.split('\n').filter(Boolean).length, 1, 'stdout must stay a single machine-readable line');
  assert.match(login.out, /^Signed in to Google Gemini.*Credentials saved to \/tmp\/auth\.json\n$/);
  for (const needle of ['Chat privacy', '私隱提醒', '隐私提醒', 'myactivity.google.com', 'Neon / Helium / Carbon']) {
    assert.equal(login.out.includes(needle), false, `stdout must not contain the reminder (${needle})`);
  }
  // Full trilingual notice is delivered on stderr, byte-identical to the exported constant.
  assert.ok(login.err.endsWith(LOGIN_CHAT_PRIVACY_NOTICE), 'login reminder must be written to stderr');
  assert.match(login.err, /Neon \/ Helium \/ Carbon/);
  assert.match(login.err, /dedicated Google account/);
  assert.match(login.err, /私隱提醒：明確指定模型（Neon \/ Helium \/ Carbon）/);
  assert.match(login.err, /隐私提醒：明确指定模型（Neon \/ Helium \/ Carbon）/);
  assert.match(login.err, /https:\/\/myactivity\.google\.com\/product\/gemini/);
  assert.equal(LOGIN_CHAT_PRIVACY_NOTICE.includes('dev@example.com'), false, 'reminder must never embed the account email');

  // 2. `login --remote` behaves identically.
  const remote = await run(['login', '--remote', '--no-accept-terms'], loginAuth);
  assert.equal(remote.code, 0);
  assert.equal(remote.out.split('\n').filter(Boolean).length, 1);
  assert.equal(remote.out.includes('Chat privacy'), false);
  assert.ok(remote.err.includes(LOGIN_CHAT_PRIVACY_NOTICE));

  // 3. `status` keeps stdout as pure JSON (no reminder injected).
  const statusAuth = { status: () => ({ signedIn: true, mode: 'direct', accountEmail: 'dev@example.com' }) };
  const status = await run(['status'], statusAuth);
  assert.equal(status.code, 0);
  assert.deepEqual(JSON.parse(status.out), { signedIn: true, mode: 'direct', accountEmail: 'dev@example.com' });
  assert.equal(status.err, '', 'status must not print any reminder to stderr');
  assert.equal(status.out.includes('Chat privacy'), false);
});

test('MCP gemini_quota retries GetUserStatus once on SUBSCRIPTION_AUTH_REJECTED and auth refresh drops un-provenanced legacy tier on outage', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sub-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const authPath = path.join(dir, 'auth.json');

  // 1. Legacy auth.json with subscriptionTier: 'pro' (no subscriptionRpc) drops stale tier on refresh outage,
  //    while GetUserStatus-verified tier IS preserved.
  writeStoredCredential(authPath, { refresh: 'ref-leg', access: 'stale', expires: 1, subscriptionTier: 'pro' });
  const outageAuth = createMcpAuthManager({
    authPath,
    env: {},
    refreshNativeCredential: async () => ({ accessToken: 'tok-fresh', expiresInSeconds: 3600 }),
    fetchGoogleSubscription: async () => { throw new Error('subscription down'); },
  });
  const afterLegacy = await outageAuth.getValidCredential();
  assert.equal(afterLegacy.subscriptionTier, 'unknown');
  assert.equal(afterLegacy.subscriptionRpc, undefined);

  writeStoredCredential(authPath, {
    refresh: 'ref-ver',
    access: 'stale',
    expires: 1,
    subscriptionTier: 'free',
    subscriptionRpc: 'GetUserStatus',
  });
  const afterVerified = await outageAuth.getValidCredential();
  assert.equal(afterVerified.subscriptionTier, 'free');
  assert.equal(afterVerified.subscriptionRpc, 'GetUserStatus');

  // 2. gemini_quota retries fetchGoogleSubscription once via forceRefresh when GetUsageInfo succeeds
  //    but GetUserStatus rejects auth, preserving usageInfo rows without re-fetching GetUsageInfo.
  let usageCalls = 0;
  let subCalls = 0;
  let forceRefreshCalls = 0;
  const quotaHandlers = createMcpToolHandlers({
    authManager: {
      getValidCredential: async ({ forceRefresh } = {}) => {
        if (forceRefresh) {
          forceRefreshCalls++;
          return { access: 'tok-refreshed', subscriptionTier: 'free', accountEpoch: 1 };
        }
        return { access: 'tok-initial', subscriptionTier: 'free', accountEpoch: 1 };
      },
    },
    env: {},
    fetchGoogleUsageInfo: async (tok) => {
      usageCalls++;
      assert.equal(tok, 'tok-initial');
      return { payload: Buffer.from('usage-ok') };
    },
    fetchGoogleSubscription: async (tok) => {
      subCalls++;
      if (tok === 'tok-initial') {
        throw Object.assign(new Error('auth rejected'), { code: 'SUBSCRIPTION_AUTH_REJECTED', status: 401 });
      }
      assert.equal(tok, 'tok-refreshed');
      return { payload: Buffer.from('sub-ok') };
    },
    decodeUsageInfo: () => ({ usageRows: [{ label: 'Daily limit', providerPercent: 10, percentMeaning: 'used' }] }),
    decodeSubscription: () => ({ tier: 'free' }),
  });

  const qRes = await quotaHandlers.callTool('gemini_quota', {});
  assert.equal(qRes.isError, undefined, qRes.content?.[0]?.text);
  assert.equal(usageCalls, 1);
  assert.equal(subCalls, 2);
  assert.equal(forceRefreshCalls, 1);
  assert.match(qRes.content[0].text, /Subscription: Free/);
  assert.match(qRes.content[0].text, /Daily limit/);
});

test('MCP async local image preload preserves symlink/regular-file guards, error precedence, and same-process cache handoff', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-async-img-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const pngPath = path.join(dir, 'pixel.png');
  fs.writeFileSync(pngPath, makeTinyPng());
  const symPath = path.join(dir, 'link.png');
  fs.symlinkSync(pngPath, symPath);
  const subDir = path.join(dir, 'subdir');
  fs.mkdirSync(subDir);

  let uploadedCount = 0;
  const handlers = createMcpToolHandlers({
    authManager: {
      getValidCredential: async () => ({ access: 'tok-async-img', accountEpoch: 1 }),
    },
    env: {},
    uploadImages: async (_tok, imgs) => {
      uploadedCount += imgs.length;
      return imgs.map((img, idx) => ({ blobId: `blob_async_${idx}`, mimeType: img.mimeType }));
    },
    openTurn: (_tok, opts) => ({
      cancel() {},
      events: (async function* () {
        assert.equal(opts.images.length, 1);
        assert.equal(opts.images[0].blobId, 'blob_async_0');
        yield {
          type: 'frame',
          bytes: m(1003, m(1, Buffer.concat([
            m(1, Buffer.concat([m(1, Buffer.from('resp_async_img')), m(2, m(1, Buffer.from('Async image ok')))])),
            m(30, Buffer.from('Used 4 Neon High model')),
            v(9, 1), v(41, 3), v(42, 2),
          ]))),
        };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });

  // 1. Valid local file loads asynchronously and populates private validated imageCache.
  const cache = handlers.createImageCache();
  const parts = await handlers.loadLocalOrInlineImagePartsAsync([{ path: pngPath }], { imageCache: cache });
  assert.equal(parts.length, 1);
  assert.equal(cache.size, 1);
  assert.match(parts[0].image_url.url, /^data:image\/png;base64,/);

  // 2. Symlink and directory are rejected asynchronously.
  await assert.rejects(() => handlers.loadLocalOrInlineImagePartsAsync([{ path: symPath }]), { code: 'INVALID_IMAGE_PATH' });
  await assert.rejects(() => handlers.loadLocalOrInlineImagePartsAsync([{ path: subDir }]), { code: 'INVALID_IMAGE_PATH' });

  // 3. Invalid model rejects with UNSUPPORTED_MODEL BEFORE touching a missing image path on disk.
  await assert.rejects(
    () => handlers.runAskGemini({ prompt: 'hi', model: 'nonexistent-model', images: [{ path: path.join(dir, 'does-not-exist.png') }] }),
    { code: 'UNSUPPORTED_MODEL' },
  );

  // 4. Direct runAskGemini succeeds end-to-end with async preloaded image.
  const res = await handlers.runAskGemini({ prompt: 'describe', images: [{ path: pngPath }] });
  assert.equal(res.content, 'Async image ok');
  assert.equal(uploadedCount, 1);
});

test('MCP/CLI surfaces sanitized nativeEvidence.upstreamMessage on NATIVE_PRECONDITION_REQUIRED with --accept-terms guidance', async () => {
  const handlers = createMcpToolHandlers({
    authManager: {
      getValidCredential: async () => ({ access: 'tok-mcp-precond', accountEpoch: 1 }),
    },
    loginCommand: 'npx gemini-app-cli login',
    env: {},
    openTurn: () => ({
      cancel() {},
      getSafeStatus: () => ({
        httpStatus: 200,
        grpcStatus: 9,
        grpcMessage: 'BardStatusException: TOS_NOT_ACCEPTED for bob@example.com\nBearer ya29.secret456',
      }),
      events: (async function* () {
        yield { type: 'end', httpStatus: 200, grpcStatus: 9 };
      })(),
    }),
  });

  const out = await handlers.callTool('ask_gemini', { prompt: 'Reply only with OK.', model: 'gemini-helium' });
  assert.equal(out.isError, true);
  const msg = out.content[0].text;
  assert.match(msg, /NATIVE_PRECONDITION_REQUIRED/);
  assert.match(msg, /upstream: BardStatusException: TOS_NOT_ACCEPTED for \[email redacted\] \[credential redacted\]/);
  assert.match(msg, /npx gemini-app-cli login --accept-terms/);
  assert.doesNotMatch(msg, /bob@example\.com|ya29\.secret456/);
});

test('MCP App account UI resource, non-blocking OAuth login/callback/cancel/logout, and Antigravity plugin bundle work end-to-end', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-account-app-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const authPath = path.join(tmpDir, 'auth.json');

  const syntheticFetch = async (_url, init) => {
    const bodyText = String(init?.body ?? '');
    if (bodyText.includes('grant_type=authorization_code')) {
      return new Response(
        JSON.stringify({ access_token: 'initial-flex', refresh_token: 'refresh-ui-1', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (bodyText.includes('grant_type=refresh_token')) {
      return new Response(
        JSON.stringify({ access_token: 'scoped-ui-tok', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch: ${bodyText}`);
  };

  let termsAccepted = 0;
  const auth = createMcpAuthManager({
    authPath,
    env: {},
    startLoopbackLogin: (cfg, opts) => realStartLoopbackLogin(cfg, { ...opts, fetchImpl: syntheticFetch }),
    refreshNativeCredential: (cfg, token, opts) => realRefreshNativeCredential(cfg, token, { ...opts, fetchImpl: syntheticFetch }),
    acceptGoogleMainTerms: async () => { termsAccepted++; },
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-sub') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => ({ email: 'alice.test@example.com', subject: 'sub_ui_1' }),
  });
  t.after(() => auth.dispose());

  const handlers = createMcpToolHandlers({
    authManager: auth,
    env: {},
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock-usage') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-sub') }),
    decodeUsageInfo: () => ({
      usageRows: [{ label: 'Gemini Neon (5h)', providerPercent: 30, percentMeaning: 'used', providerTimestamp: '2026-12-13T20:00:00Z' }],
    }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => handlers.dispose());

  // 1. Server declares resources capability, serves SEP-1865 MCP App HTML, and gates app-only tools by io.modelcontextprotocol/ui capability
  const serverPlain = createMcpServer({ toolHandlers: handlers, version: '0.1.16' });
  const initPlain = await serverPlain.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.deepEqual(initPlain.result.capabilities, { tools: { listChanged: true }, resources: {} });
  const plainTools = await serverPlain.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(plainTools.result.tools.map((tool) => tool.name), ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account']);
  const blockedUiCall = await serverPlain.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'logout' } },
  });
  assert.equal(blockedUiCall.result.isError, true);
  assert.match(blockedUiCall.result.content[0].text, /interactive MCP App UI/);

  const server = createMcpServer({ toolHandlers: handlers, version: '0.1.16' });
  const initApp = await server.handleMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    },
  });
  assert.deepEqual(initApp.result.capabilities, { tools: { listChanged: true }, resources: {} });
  const appTools = await server.handleMessage({ jsonrpc: '2.0', id: 11, method: 'tools/list' });
  assert.deepEqual(appTools.result.tools.map((tool) => tool.name), ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account', 'gemini_account_ui_action']);

  const listRes = await server.handleMessage({ jsonrpc: '2.0', id: 12, method: 'resources/list' });
  assert.equal(listRes.result.resources.length, 1);
  assert.equal(listRes.result.resources[0].uri, 'ui://gemini-app/account.html');
  assert.equal(listRes.result.resources[0].mimeType, 'text/html;profile=mcp-app');

  const readRes = await server.handleMessage({ jsonrpc: '2.0', id: 13, method: 'resources/read', params: { uri: 'ui://gemini-app/account.html' } });
  const html = readRes.result.contents[0].text;
  assert.equal(readRes.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(html, /ui\/initialize/);
  assert.match(html, /ui\/notifications\/initialized/);
  assert.match(html, /ui\/open-link/);
  assert.match(html, /ui\/notifications\/size-changed/);
  assert.match(html, /event\.source !== window\.parent/);
  assert.match(html, /isTrustedGoogleAuthUrl/);
  assert.match(html, /pollInFlight/);
  assert.doesNotMatch(html, /innerHTML/);
  assert.doesNotMatch(html, /<form[\s>]/i);
  assert.doesNotMatch(html, /<script[^>]+src=/i);

  const missingRes = await server.handleMessage({ jsonrpc: '2.0', id: 14, method: 'resources/read', params: { uri: 'ui://gemini-app/nope.html' } });
  assert.equal(missingRes.error.code, -32002);

  // 2. Tool metadata: gemini_account exposes aux_pane + global entrypoints (no accept_terms); gemini_account_ui_action is app-only
  const accountTool = handlers.tools.find((tool) => tool.name === 'gemini_account');
  const uiActionTool = handlers.tools.find((tool) => tool.name === 'gemini_account_ui_action');
  assert.equal(accountTool._meta.ui.resourceUri, 'ui://gemini-app/account.html');
  assert.equal(Object.hasOwn(accountTool.inputSchema.properties, 'accept_terms'), false);
  assert.deepEqual(accountTool._meta['com.google.antigravity/ui'].entrypoints.map((e) => e.type), ['aux_pane', 'global']);
  assert.deepEqual(uiActionTool._meta.ui.visibility, ['app']);

  // 3. Initial signed-out status + [MCP_AUTH_REQUIRED] machine-readable prefix on ask_gemini
  const status0 = await handlers.callTool('gemini_account', {});
  assert.equal(status0.isError, undefined);
  assert.equal(status0.structuredContent.signedIn, false);
  assert.deepEqual(status0.structuredContent.eligibleModels, []);
  const unauthAsk = await handlers.callTool('ask_gemini', { prompt: 'hi' });
  assert.equal(unauthAsk.isError, true);
  assert.match(unauthAsk.content[0].text, /^\[MCP_AUTH_REQUIRED\]/);

  // 4. Model-visible login starts OAuth (acceptTerms always false), cancel works, and idle status omits auth URL
  const login1 = await handlers.callTool('gemini_account', { action: 'login' });
  assert.equal(login1.isError, undefined);
  assert.equal(login1.structuredContent.pendingLogin.state, 'pending');
  assert.equal(login1.structuredContent.pendingLogin.acceptTerms, false);
  assert.match(login1.structuredContent.pendingLogin.authorizationUrl, /^https:\/\/accounts\.google\.com\//);
  const statusPending = await handlers.callTool('gemini_account', { action: 'status' });
  assert.equal(statusPending.structuredContent.pendingLogin.authorizationUrl, undefined);

  const cancelled = await handlers.callTool('gemini_account', { action: 'cancel_login', flow_id: login1.structuredContent.pendingLogin.flowId });
  assert.equal(cancelled.structuredContent.pendingLogin, null);
  assert.equal(cancelled.structuredContent.lastLoginOutcome.state, 'cancelled');

  // 5. App-only UI action login (with explicit accept_terms: true) + complete_callback persists 0600 credential
  const login2 = await server.handleMessage({
    jsonrpc: '2.0',
    id: 20,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'login', accept_terms: true } },
  });
  const authUrl = new URL(login2.result.structuredContent.pendingLogin.authorizationUrl);
  const stateParam = authUrl.searchParams.get('state');
  const redirectUri = authUrl.searchParams.get('redirect_uri');
  const callbackUrl = `${redirectUri}?state=${encodeURIComponent(stateParam)}&code=synthetic-auth-code`;

  const completed = await server.handleMessage({
    jsonrpc: '2.0',
    id: 21,
    method: 'tools/call',
    params: {
      name: 'gemini_account_ui_action',
      arguments: {
        action: 'complete_callback',
        flow_id: login2.result.structuredContent.pendingLogin.flowId,
        callback_url: callbackUrl,
      },
    },
  });
  assert.equal(completed.result.isError, undefined, completed.result.content?.[0]?.text);
  assert.equal(completed.result.structuredContent.signedIn, true);
  assert.equal(completed.result.structuredContent.accountEmail, 'alice.test@example.com');
  assert.equal(completed.result.structuredContent.subscriptionTier, 'pro');
  assert.equal(completed.result.structuredContent.tierLabel, 'AI Pro');
  assert.match(completed.result.content[0].text, /alice\.test@example\.com/);
  assert.deepEqual(completed.result.structuredContent.eligibleModels, ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-helium-low', 'gemini-flash-lite', 'gemini-auto']);
  assert.equal(completed.result.structuredContent.quotaRows.length, 1);
  assert.equal(completed.result.structuredContent.quotaRows[0].remainingPercent, 70);
  assert.equal(termsAccepted, 1);
  assert.equal(fs.statSync(authPath).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).accountEmail, 'alice.test@example.com');

  // Signed-in gemini_account & gemini_quota expose accountEmail in both text and structuredContent
  const acctAfter = await handlers.callTool('gemini_account', {});
  assert.equal(acctAfter.structuredContent.accountEmail, 'alice.test@example.com');
  assert.match(acctAfter.content[0].text, /Account: alice\.test@example\.com/);
  const quotaAfter = await handlers.callTool('gemini_quota', {});
  assert.equal(quotaAfter.structuredContent.accountEmail, 'alice.test@example.com');
  assert.equal(quotaAfter._meta.accountEmail, 'alice.test@example.com');
  assert.match(quotaAfter.content[0].text, /Account: alice\.test@example\.com/);

  // 6. App-only logout clears stored credential cleanly
  const loggedOut = await server.handleMessage({
    jsonrpc: '2.0',
    id: 22,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'logout' } },
  });
  assert.equal(loggedOut.result.isError, undefined);
  assert.equal(loggedOut.result.structuredContent.signedIn, false);
  assert.equal(loggedOut.result.structuredContent.accountEmail, null);
  assert.equal(fs.existsSync(authPath), false);

  // 7. Antigravity plugin directory contains valid manifest, MCP config, logo, and skill
  const pluginDir = path.resolve(import.meta.dirname, '..', 'extensions', 'antigravity');
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
  assert.equal(manifest.name, 'agy-gemini-app');
  assert.equal(manifest.displayName, 'Gemini App Bridge');
  assert.equal(mcpCfg.mcpServers.mcp.command, 'npx');
  assert.deepEqual(mcpCfg.mcpServers.mcp.args, ['-y', 'mcp-gemini-app', '--profile', 'antigravity']);
  assert.ok(fs.existsSync(path.join(pluginDir, 'assets', 'logo.png')));
  assert.ok(fs.existsSync(path.join(pluginDir, 'skills', 'agy-gemini-app', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(pluginDir, 'rules', 'AGENTS.md')));
  const rulesMd = fs.readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(rulesMd, /agy-gemini-app_mcp/);
  assert.doesNotMatch(rulesMd, /gemini-app_gemini-app/);
  const workerMd = fs.readFileSync(path.join(pluginDir, 'agents', 'gemini-app-worker.md'), 'utf8');
  assert.match(workerMd, /^tools:\s*\[read_file\]$/m);
  assert.doesNotMatch(workerMd, /^tools:.*call_mcp_tool/m);
  assert.match(workerMd, /agy-gemini-app_mcp/);
  assert.doesNotMatch(workerMd, /gemini-app_gemini-app/);
});

test('MCP OAuth non-blocking flow guards against mid-finalize cancel/logout, concurrent startup leaks, and shutdown', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-oauth-races-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const authPath = path.join(tmpDir, 'auth.json');

  // 1. Mid-finalize cancel/logout must NEVER commit stale credential
  let releaseRefresh;
  let resolveDone;
  const auth1 = createMcpAuthManager({
    authPath,
    env: {},
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=s1',
      done: new Promise((resolve) => { resolveDone = resolve; }),
      completeCallbackUrl: async () => {},
      close() {},
    }),
    refreshNativeCredential: async (_cfg, _tok, { signal }) => {
      await new Promise((resolve, reject) => {
        releaseRefresh = resolve;
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'LOGIN_CANCELLED' })), { once: true });
      });
      return { accessToken: 'stale-access', refreshToken: 'stale-refresh', expiresInSeconds: 3600 };
    },
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => auth1.dispose());

  const f1 = await auth1.beginLogin({ acceptTerms: false });
  assert.equal(f1.state, 'pending');
  resolveDone({ refreshToken: 'raw-refresh-1', expiresInSeconds: 3600 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(auth1.getLoginFlow(f1.flowId).state, 'finalizing');
  auth1.cancelLogin(f1.flowId);
  releaseRefresh?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(auth1.getLoginFlow(f1.flowId).state, 'cancelled');
  assert.equal(fs.existsSync(authPath), false, 'cancelled flow must never commit credentials');

  // 2. Concurrent beginLogin() + dispose() during startup closes superseded listeners immediately
  const closedReasons = [];
  const startupResolvers = [];
  const auth2 = createMcpAuthManager({
    authPath,
    env: {},
    startLoopbackLogin: () => new Promise((resolve) => {
      startupResolvers.push((idx) => resolve({
        authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?state=s${idx}`,
        done: new Promise(() => {}),
        completeCallbackUrl: async () => {},
        close(reason) { closedReasons.push({ idx, reason }); },
      }));
    }),
  });
  const pA = auth2.beginLogin();
  const pB = auth2.beginLogin();
  startupResolvers[0](1);
  startupResolvers[1](2);
  await assert.rejects(() => pA, { code: 'LOGIN_CANCELLED' });
  const flowB = await pB;
  assert.equal(flowB.state, 'pending');
  assert.ok(closedReasons.some((e) => e.idx === 1), 'superseded listener #1 must be closed immediately');
  auth2.dispose();
  assert.ok(closedReasons.some((e) => e.idx === 2), 'dispose() must close active listener #2');
  await assert.rejects(() => auth2.beginLogin(), { code: 'LOGIN_CANCELLED' });
});

test('MCP profile-scoped feature settings store, dynamic tools/list, notifications/tools/list_changed, and [FEATURE_DISABLED] gate work end-to-end', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-feature-settings-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const settingsPath = path.join(tmpDir, 'settings.json');

  // 1. Store defaults, profile isolation, 0600 atomic persistence, and cross-instance reload
  const agyStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  const defaultStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'default' });
  assert.deepEqual(agyStore.readState().features, {
    image: true,
    music: true,
    video: true,
    search: true,
    youtube: false,
  });
  assert.equal(agyStore.readState().defaultModel, 'auto');

  agyStore.setFeature('image', false);
  agyStore.setFeature('youtube', true);
  agyStore.setDefaultModel('gemini-hydrogen');
  assert.equal(agyStore.readState().defaultModel, 'gemini-helium');
  assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);
  // Separate profile stays at defaults
  assert.deepEqual(defaultStore.readState().features, {
    image: true,
    music: true,
    video: true,
    search: true,
    youtube: false,
  });
  assert.equal(defaultStore.readState().defaultModel, 'auto');
  // Fresh store instance reloads persisted profile
  const agyReloaded = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  assert.deepEqual(agyReloaded.readState().features, {
    image: false,
    music: true,
    video: true,
    search: true,
    youtube: true,
  });
  assert.equal(agyReloaded.readState().defaultModel, 'gemini-helium');
  // Invalid defaultModel rejects cleanly
  assert.throws(() => agyStore.setDefaultModel('not-a-model'), { code: 'INVALID_MODEL' });

  // 2. Legacy unknown key (e.g. removed `worker` toggle) is ignored safely; corrupt flag fails closed
  const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  raw.profiles.default = { features: { image: false, search: true, youtube: false, worker: false } };
  fs.writeFileSync(settingsPath, JSON.stringify(raw, null, 2), { mode: 0o600 });
  assert.equal(defaultStore.readState().corrupt, false);
  assert.equal(defaultStore.readState().features.image, false);

  raw.profiles.antigravity.features.image = 'not-a-boolean';
  fs.writeFileSync(settingsPath, JSON.stringify(raw, null, 2), { mode: 0o600 });

  const corruptProfileState = agyStore.readState();
  assert.equal(corruptProfileState.corrupt, true);
  assert.deepEqual(corruptProfileState.features, { image: false, music: false, video: false, search: false, youtube: false });
  assert.throws(() => agyStore.setFeature('search', true), { code: 'SETTINGS_CORRUPT' });
  assert.throws(() => agyStore.setDefaultModel('gemini-neon'), { code: 'SETTINGS_CORRUPT' });
  // resetFeatures recovers antigravity (including defaultModel) while preserving valid sibling profile "default"
  const recovered = agyStore.resetFeatures();
  assert.equal(recovered.corrupt, false);
  assert.deepEqual(recovered.features, { image: true, music: true, video: true, search: true, youtube: false });
  assert.equal(recovered.defaultModel, 'auto');
  assert.equal(defaultStore.readState().features.image, false);

  // 3. Top-level corrupt JSON fails closed, reset preserves a 0600 backup, unsupported version refuses reset, and symlinked path is refused
  const corruptPayload = '{corrupt json payload';
  fs.writeFileSync(settingsPath, corruptPayload, { mode: 0o600 });
  assert.equal(agyStore.readState().corrupt, true);
  assert.deepEqual(agyStore.readState().features, { image: false, music: false, video: false, search: false, youtube: false });
  assert.throws(() => agyStore.setFeature('image', true), { code: 'SETTINGS_CORRUPT' });
  const resetAfterCorrupt = agyStore.resetFeatures();
  assert.equal(resetAfterCorrupt.corrupt, false);
  assert.ok(resetAfterCorrupt.backupPath && fs.existsSync(resetAfterCorrupt.backupPath));
  assert.equal(fs.readFileSync(resetAfterCorrupt.backupPath, 'utf8'), corruptPayload);
  assert.equal(fs.statSync(resetAfterCorrupt.backupPath).mode & 0o777, 0o600);

  // Unsupported settings version fails closed and refuses reset without overwriting
  const v2Payload = JSON.stringify({ version: 2, profiles: { antigravity: { features: { image: false } } } });
  fs.writeFileSync(settingsPath, v2Payload, { mode: 0o600 });
  assert.equal(agyStore.readState().corrupt, true);
  assert.throws(() => agyStore.setFeature('image', true), { code: 'SETTINGS_UNSUPPORTED_VERSION' });
  assert.throws(() => agyStore.resetFeatures(), { code: 'SETTINGS_UNSUPPORTED_VERSION' });
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), v2Payload, 'unsupported version file must not be overwritten');
  fs.rmSync(settingsPath, { force: true });

  // Transient youtubeDefault (--enable-youtube) must NOT be persisted when toggling another switch
  const ytFlagStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity', youtubeDefault: true });
  ytFlagStore.setFeature('image', false);
  const persistedJson = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(persistedJson.profiles.antigravity.features, { image: false });
  assert.equal(Object.hasOwn(persistedJson.profiles.antigravity.features, 'youtube'), false);
  const noFlagStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity', youtubeDefault: false });
  assert.equal(noFlagStore.readState().features.image, false);
  assert.equal(noFlagStore.readState().features.youtube, false);
  agyStore.resetFeatures();

  // Multi-process concurrent writes (both cross-profile and same-profile different switches) must not lose updates
  const settingsModUrl = new URL('../extensions/mcp/settings.js', import.meta.url).href;
  const runChildToggle = (profileName, featureId, value) =>
    new Promise((resolve, reject) => {
      const script = [
        `import { createMcpFeatureSettingsStore } from ${JSON.stringify(settingsModUrl)};`,
        `const store = createMcpFeatureSettingsStore({ settingsPath: ${JSON.stringify(settingsPath)}, profile: ${JSON.stringify(profileName)} });`,
        `for (let i = 0; i < 6; i++) store.setFeature(${JSON.stringify(featureId)}, ${JSON.stringify(value)});`,
      ].join('\n');
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'pipe' });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Child exited ${code}: ${stderr}`))));
    });
  await Promise.all([
    runChildToggle('antigravity', 'image', false),
    runChildToggle('antigravity', 'youtube', true),
    runChildToggle('default', 'search', false),
  ]);
  const afterConcurrentAgy = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' }).readState();
  const afterConcurrentDef = createMcpFeatureSettingsStore({ settingsPath, profile: 'default' }).readState();
  assert.equal(afterConcurrentAgy.features.image, false);
  assert.equal(afterConcurrentAgy.features.youtube, true);
  assert.equal(afterConcurrentAgy.features.search, true);
  assert.equal(afterConcurrentDef.features.search, false);
  assert.equal(afterConcurrentDef.features.image, true);
  agyStore.resetFeatures();

  const symSettingsPath = path.join(tmpDir, 'sym-settings.json');
  fs.symlinkSync(settingsPath, symSettingsPath);
  const symStore = createMcpFeatureSettingsStore({ settingsPath: symSettingsPath, profile: 'antigravity' });
  assert.equal(symStore.readState().corrupt, true);
  assert.throws(() => symStore.resetFeatures(), { code: 'SETTINGS_WRITE_FAILED' });

  // 4. End-to-end stdio server: set_feature updates tools/list, emits notifications/tools/list_changed, and blocks disabled tools before auth
  let authCalls = 0;
  const handlers = createMcpToolHandlers({
    authManager: {
      getValidCredential: async () => {
        authCalls += 1;
        return { access: 'tok', accountEpoch: 1 };
      },
      getStatus: () => ({
        signedIn: false,
        authPath: path.join(tmpDir, 'auth.json'),
        externalAuth: false,
        subscriptionTier: 'unknown',
        subscriptionVerified: false,
        tokenExpiresAt: null,
        pendingLogin: null,
        lastLoginOutcome: null,
      }),
    },
    featureSettings: agyStore,
    env: {},
  });
  t.after(() => handlers.dispose());

  const input = new PassThrough();
  const output = new PassThrough();
  let stdoutText = '';
  output.on('data', (chunk) => { stdoutText += chunk.toString('utf8'); });

  const server = createMcpServer({ toolHandlers: handlers, version: '0.1.17' });
  const running = server.startStdio({ input, output });
  t.after(() => running.stop());

  const send = (obj) => input.write(JSON.stringify(obj) + '\n');
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    },
  });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'set_feature', feature: 'image', enabled: false } },
  });
  send({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'set_feature', feature: 'youtube', enabled: true } },
  });
  send({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
  send({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'gemini_generate_image', arguments: { prompt: 'A red square' } },
  });
  send({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'reset_features' } },
  });
  send({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'gemini_youtube', arguments: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' } },
  });
  input.end();
  await running.done;

  const messages = stdoutText.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const byId = (id) => messages.find((msg) => msg.id === id);

  assert.deepEqual(byId(1).result.capabilities, { tools: { listChanged: true }, resources: {} });
  assert.deepEqual(
    byId(2).result.tools.map((tool) => tool.name),
    ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account', 'gemini_account_ui_action'],
  );
  assert.equal(byId(3).result.isError, undefined);
  assert.equal(byId(3).result.structuredContent.features.items.find((f) => f.id === 'image').enabled, false);
  assert.equal(byId(4).result.structuredContent.features.items.find((f) => f.id === 'youtube').enabled, true);
  assert.deepEqual(
    byId(5).result.tools.map((tool) => tool.name),
    ['ask_gemini', 'gemini_search', 'gemini_youtube', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account', 'gemini_account_ui_action'],
  );

  // Disabled tool returns [FEATURE_DISABLED] immediately without touching auth
  assert.equal(byId(6).result.isError, true);
  assert.match(byId(6).result.content[0].text, /^\[FEATURE_DISABLED\]/);
  assert.equal(authCalls, 0);

  // reset_features restores defaults (youtube back OFF) and gemini_youtube keeps NATIVE_YOUTUBE_DISABLED + [FEATURE_DISABLED]
  assert.equal(byId(7).result.structuredContent.features.items.find((f) => f.id === 'image').enabled, true);
  assert.equal(byId(7).result.structuredContent.features.items.find((f) => f.id === 'youtube').enabled, false);
  assert.equal(byId(8).result.isError, true);
  assert.match(byId(8).result.content[0].text, /^\[FEATURE_DISABLED\].*NATIVE_YOUTUBE_DISABLED/);
  assert.equal(authCalls, 0);

  const listChangedCount = messages.filter((msg) => msg.method === 'notifications/tools/list_changed').length;
  assert.equal(listChangedCount, 3, 'Expected 3 notifications/tools/list_changed events (image off, youtube on, reset)');

  // 5. Settings HTML includes Tool Routing + Worker Subagent defaultModel selector, no Switch Account, no unsafe DOM patterns
  const html = (await server.handleMessage({ jsonrpc: '2.0', id: 99, method: 'resources/read', params: { uri: 'ui://gemini-app/account.html' } }))
    .result.contents[0].text;
  assert.match(html, /featuresCard/);
  assert.match(html, /workerCard/);
  assert.match(html, /set_feature/);
  assert.match(html, /set_default_model/);
  assert.match(html, /worker-default-model/);
  assert.match(html, /reset_features/);
  assert.match(html, /accept_terms/);
  assert.match(html, /Accept terms/);
  assert.match(html, /I agree · accept terms/);
  assert.match(html, /Acceptance recorded/);
  assert.match(html, /Troubleshooting & Gemini Terms \(optional\)/);
  assert.match(html, /not confirmed locally/);
  assert.match(html, /manual-copy-url/);
  assert.match(html, /TERMS_RPC_TIMEOUT_MS = 35000/);
  assert.match(html, /account-email/);
  assert.match(html, /role/);
  assert.doesNotMatch(html, /Switch Account/);
  assert.doesNotMatch(html, /ask_gemini/);
  assert.doesNotMatch(html, /How to use:/);
  assert.doesNotMatch(html, /TOS_NOT_ACCEPTED/);
  assert.doesNotMatch(html, /innerHTML/);

  // 6. Worker defaultModel controls ask_gemini when model is omitted, with tier-safe fallback on Plus and Free
  let activeTier = 'pro';
  const seenModes = [];
  const defaultModelStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  defaultModelStore.resetFeatures();
  const dmHandlers = createMcpToolHandlers({
    authManager: {
      getValidCredential: async () => ({
        access: 'tok-dm',
        subscriptionTier: activeTier,
        subscriptionRpc: 'GetUserStatus',
        accountEpoch: 1,
      }),
      status: () => ({
        signedIn: true,
        subscriptionTier: activeTier,
        subscriptionRpc: 'GetUserStatus',
        accountEpoch: 1,
      }),
    },
    featureSettings: defaultModelStore,
    env: {},
    openTurn: (_tok, opts) => {
      seenModes.push({ modeCategory: opts.modeCategory, smartModelSelection: opts.smartModelSelection });
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (async function* () {
          yield {
            type: 'frame',
            bytes: m(1003, m(1, Buffer.concat([
              m(1, Buffer.concat([m(1, Buffer.from('resp_dm')), m(2, m(1, Buffer.from('ok')))])),
              m(30, Buffer.from('Used model')),
              v(9, 1), v(41, opts.modeCategory || 1), v(42, 2),
            ]))),
          };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  t.after(() => dmHandlers.dispose());

  // Set defaultModel = gemini-helium on Pro -> omitted model routes to Helium (mode 1)
  const setDmRes = await dmHandlers.callTool(
    'gemini_account_ui_action',
    { action: 'set_default_model', model: 'gemini-helium' },
    { clientSupportsMcpApps: true },
  );
  assert.equal(setDmRes.isError, undefined);
  assert.equal(setDmRes.structuredContent.features.defaultModel, 'gemini-helium');
  await dmHandlers.callTool('ask_gemini', { prompt: 'hello' });
  assert.equal(seenModes.at(-1).modeCategory, 1);

  // Set defaultModel = gemini-neon, then switch tier to Plus -> safely falls back to Helium (mode 1)
  await dmHandlers.callTool(
    'gemini_account_ui_action',
    { action: 'set_default_model', model: 'gemini-neon' },
    { clientSupportsMcpApps: true },
  );
  activeTier = 'plus';
  await dmHandlers.callTool('ask_gemini', { prompt: 'hello on plus' });
  assert.equal(seenModes.at(-1).modeCategory, 1);

  // Switch tier to Free -> safely falls back to gemini-auto (smartModelSelection: true)
  activeTier = 'free';
  await dmHandlers.callTool('ask_gemini', { prompt: 'hello on free' });
  assert.equal(seenModes.at(-1).smartModelSelection, true);
});

test('MCP lazily backfills signed-in accountEmail for pre-existing owned and read-only external auth files without touching external disk', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-email-backfill-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. Owned auth.json without accountEmail: first gemini_account call backfills and persists once
  const ownedPath = path.join(tmpDir, 'owned-auth.json');
  writeStoredCredential(ownedPath, {
    refresh: 'ref-owned-1',
    access: 'tok-owned-valid',
    expires: Date.now() + 600_000,
    subscriptionTier: 'plus',
    subscriptionRpc: 'GetUserStatus',
  });
  let ownedIdentifyCalls = 0;
  const ownedAuth = createMcpAuthManager({
    authPath: ownedPath,
    env: {},
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'plus' }),
    identifyGoogleAccount: async (tokens) => {
      ownedIdentifyCalls += 1;
      assert.equal(tokens.accessToken, 'tok-owned-valid');
      return { email: 'plus.user@example.com', subject: 'sub_plus' };
    },
  });
  t.after(() => ownedAuth.dispose());
  const ownedHandlers = createMcpToolHandlers({
    authManager: ownedAuth,
    env: {},
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'plus' }),
  });
  t.after(() => ownedHandlers.dispose());

  const first = await ownedHandlers.callTool('gemini_account', { action: 'status' });
  assert.equal(first.structuredContent.accountEmail, 'plus.user@example.com');
  assert.match(first.content[0].text, /plus\.user@example\.com/);
  assert.equal(ownedIdentifyCalls, 1);
  assert.equal(JSON.parse(fs.readFileSync(ownedPath, 'utf8')).accountEmail, 'plus.user@example.com');

  const second = await ownedHandlers.callTool('gemini_account', { action: 'status' });
  assert.equal(second.structuredContent.accountEmail, 'plus.user@example.com');
  assert.equal(ownedIdentifyCalls, 1, 'cached accountEmail must not re-fetch userinfo');

  // 2. External read-only Pi auth.json: backfills in memory ONLY without modifying file or creating .lock
  const extPath = path.join(tmpDir, 'pi-auth.json');
  const extOriginal = JSON.stringify({
    'gemini-app': {
      type: 'oauth',
      refresh: 'ref-ext-1',
      access: 'tok-ext-valid',
      expires: Date.now() + 600_000,
    },
    otherProvider: { apiKey: 'keep-me' },
  }, null, 2);
  fs.writeFileSync(extPath, extOriginal, { mode: 0o600 });
  let extIdentifyCalls = 0;
  const extAuth = createMcpAuthManager({
    authPath: extPath,
    env: {},
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => {
      extIdentifyCalls += 1;
      return { email: 'ext.user@example.com', subject: 'sub_ext' };
    },
  });
  t.after(() => extAuth.dispose());
  const extHandlers = createMcpToolHandlers({
    authManager: extAuth,
    env: {},
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => extHandlers.dispose());

  const extRes = await extHandlers.callTool('gemini_account', { action: 'status' });
  assert.equal(extRes.structuredContent.readOnlyExternal, true);
  assert.equal(extRes.structuredContent.accountEmail, 'ext.user@example.com');
  assert.equal(extIdentifyCalls, 1);
  assert.equal(fs.readFileSync(extPath, 'utf8'), extOriginal, 'external auth file must never be mutated');
  assert.equal(fs.existsSync(`${extPath}.lock`), false, 'external auth file must never create a .lock file');
});

test('MCP App post-login accept_terms requires explicit UI confirmation, persists receipt across refresh, and Plus excludes Neon/Carbon', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-terms-plus-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const authPath = path.join(tmpDir, 'auth.json');

  writeStoredCredential(authPath, {
    refresh: 'ref-plus-tos',
    access: 'tok-plus-initial',
    expires: Date.now() + 600_000,
    subscriptionTier: 'plus',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'plus.tos@example.com',
  });

  let termsCalls = 0;
  const auth = createMcpAuthManager({
    authPath,
    env: {},
    refreshNativeCredential: async () => ({ accessToken: 'tok-plus-refreshed', expiresInSeconds: 3600 }),
    acceptGoogleMainTerms: async (token) => {
      termsCalls += 1;
      assert.equal(token, 'tok-plus-initial');
      return { status: 'accepted', version: 9, legacyVersion: 9, acceptedAt: '2026-12-14T00:00:00.000Z' };
    },
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-plus') }),
    decodeSubscription: () => ({ tier: 'plus' }),
  });
  t.after(() => auth.dispose());

  const handlers = createMcpToolHandlers({
    authManager: auth,
    env: {},
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock-usage') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-plus') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'plus' }),
  });
  t.after(() => handlers.dispose());

  const server = createMcpServer({ toolHandlers: handlers, version: '0.1.17' });
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    },
  });

  // 1. Confirmed Plus tier excludes gemini-neon and gemini-carbon; termsAccepted starts false
  const st0 = await handlers.callTool('gemini_account', { action: 'status' });
  assert.equal(st0.structuredContent.subscriptionTier, 'plus');
  assert.equal(st0.structuredContent.tierConfirmed, true);
  assert.equal(st0.structuredContent.termsAccepted, false);
  assert.deepEqual(st0.structuredContent.eligibleModels, ['gemini-helium', 'gemini-helium-low', 'gemini-flash-lite', 'gemini-auto']);
  assert.equal(st0.structuredContent.eligibleModels.includes('gemini-neon'), false);
  assert.equal(st0.structuredContent.eligibleModels.includes('gemini-carbon'), false);

  // 2. Model-visible gemini_account refuses accept_terms; UI action refuses without confirmed: true or expected_account_epoch
  const modelRejected = await handlers.callTool('gemini_account', { action: 'accept_terms' });
  assert.equal(modelRejected.isError, true);
  const unconfirmedUi = await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'accept_terms', confirmed: false, expected_account_epoch: st0.structuredContent.accountEpoch } },
  });
  assert.equal(unconfirmedUi.result.isError, true);
  assert.match(unconfirmedUi.result.content[0].text, /INVALID_TOS_CONSENT/);
  const missingEpochUi = await server.handleMessage({
    jsonrpc: '2.0',
    id: 201,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'accept_terms', confirmed: true } },
  });
  assert.equal(missingEpochUi.result.isError, true);
  assert.match(missingEpochUi.result.content[0].text, /INVALID_TOS_CONSENT/);
  const staleEpochUi = await server.handleMessage({
    jsonrpc: '2.0',
    id: 202,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'accept_terms', confirmed: true, expected_account_epoch: st0.structuredContent.accountEpoch + 99 } },
  });
  assert.equal(staleEpochUi.result.isError, true);
  assert.match(staleEpochUi.result.content[0].text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(staleEpochUi.result.structuredContent.accountEmail, 'plus.tos@example.com');
  assert.equal(termsCalls, 0);

  // 3. Confirmed UI accept_terms with matching expected_account_epoch submits ToS RPC, persists receipt, and survives token refresh
  const acceptedRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'gemini_account_ui_action',
      arguments: { action: 'accept_terms', confirmed: true, expected_account_epoch: st0.structuredContent.accountEpoch },
    },
  });
  assert.equal(acceptedRes.result.isError, undefined, acceptedRes.result.content?.[0]?.text);
  assert.equal(termsCalls, 1);
  assert.equal(acceptedRes.result.structuredContent.termsAccepted, true);
  assert.equal(acceptedRes.result.structuredContent.termsVersion, 9);
  const diskAfterAccept = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  assert.equal(diskAfterAccept.termsVersion, 9);
  assert.equal(diskAfterAccept.termsAcceptedAt, '2026-12-14T00:00:00.000Z');

  await auth.getValidCredential({ forceRefresh: true });
  const diskAfterRefresh = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  assert.equal(diskAfterRefresh.termsVersion, 9);
  assert.equal(diskAfterRefresh.termsAcceptedAt, '2026-12-14T00:00:00.000Z');
  assert.equal(auth.status().termsAccepted, true);

  // 4. Mid-RPC account switch during accept_terms must reject with OAUTH_ACCOUNT_CHANGED and never mark Account B accepted
  let resolveTermsRpc;
  let midSwitchCalls = 0;
  const authRace = createMcpAuthManager({
    authPath,
    env: {},
    acceptGoogleMainTerms: () => new Promise((resolve) => {
      midSwitchCalls += 1;
      resolveTermsRpc = resolve;
    }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => authRace.dispose());
  const raceHandlers = createMcpToolHandlers({
    authManager: authRace,
    env: {},
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => raceHandlers.dispose());
  const raceServer = createMcpServer({ toolHandlers: raceHandlers, version: '0.1.17' });
  await raceServer.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    },
  });
  const epochBeforeSwitch = authRace.status().accountEpoch;
  const inflightAccept = raceServer.handleMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'accept_terms', confirmed: true, expected_account_epoch: epochBeforeSwitch } },
  });
  while (!resolveTermsRpc) await new Promise((r) => setImmediate(r));
  // External process switches auth.json to Account B while Account A's ToS RPC is in flight
  writeStoredCredential(authPath, {
    refresh: 'ref-account-b',
    access: 'tok-account-b',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'account.b@example.com',
  });
  resolveTermsRpc({ status: 'accepted', version: 10, legacyVersion: 10, acceptedAt: '2026-12-14T01:00:00.000Z' });
  const raceRes = await inflightAccept;
  assert.equal(midSwitchCalls, 1);
  assert.equal(raceRes.result.isError, true);
  assert.match(raceRes.result.content[0].text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(raceRes.result.structuredContent.accountEmail, 'account.b@example.com');
  assert.equal(raceRes.result.structuredContent.termsAccepted, false);
  assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).termsAcceptedAt, undefined);

  // 5. Mid-call account switch while email backfill is pending must NOT mix Account A quota with Account B email
  writeStoredCredential(authPath, {
    refresh: 'ref-quota-a',
    access: 'tok-quota-a',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
  });
  let resolveBackfill;
  const quotaRaceAuth = createMcpAuthManager({
    authPath,
    env: {},
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: () => new Promise((resolve) => {
      resolveBackfill = resolve;
    }),
  });
  t.after(() => quotaRaceAuth.dispose());
  const quotaRaceHandlers = createMcpToolHandlers({
    authManager: quotaRaceAuth,
    env: {},
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock-a') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-a') }),
    decodeUsageInfo: () => ({ usageRows: [{ label: 'Account A Window', providerPercent: 25, percentMeaning: 'used' }] }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => quotaRaceHandlers.dispose());

  const quotaPromise = quotaRaceHandlers.callTool('gemini_quota', {});
  while (!resolveBackfill) await new Promise((r) => setImmediate(r));
  writeStoredCredential(authPath, {
    refresh: 'ref-quota-b',
    access: 'tok-quota-b',
    expires: Date.now() + 600_000,
    subscriptionTier: 'plus',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'account.b@example.com',
  });
  resolveBackfill({ email: 'account.a@example.com', subject: 'sub_a' });
  const quotaRaceRes = await quotaPromise;
  assert.equal(quotaRaceRes.isError, true);
  assert.match(quotaRaceRes.content[0].text, /OAUTH_ACCOUNT_CHANGED/);
  assert.doesNotMatch(quotaRaceRes.content[0].text, /Account A Window/);

  // 6. acceptTermsNow retry failure after TOS_AUTH_REJECTED normalizes error via termsFailureCode
  writeStoredCredential(authPath, {
    refresh: 'ref-retry-tos',
    access: 'tok-retry-1',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
  });
  let retryAttempt = 0;
  const retryErrAuth = createMcpAuthManager({
    authPath,
    env: {},
    refreshNativeCredential: async () => ({ accessToken: 'tok-retry-2', expiresInSeconds: 3600 }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    acceptGoogleMainTerms: async () => {
      retryAttempt += 1;
      if (retryAttempt === 1) throw Object.assign(new Error('expired'), { code: 'TOS_AUTH_REJECTED' });
      throw Object.assign(new Error('raw secret details Bearer ya29.nope'), { code: 'UNMAPPED_INTERNAL_ERR' });
    },
  });
  t.after(() => retryErrAuth.dispose());
  await assert.rejects(
    () => retryErrAuth.acceptTermsNow({ expectedAccountEpoch: retryErrAuth.status().accountEpoch }),
    (err) => err?.code === 'TOS_COMPLETION_FAILED' && !String(err.message).includes('ya29.nope'),
  );
  assert.equal(retryAttempt, 2);
});

test('Review regressions: quota preservation, verified tier sync, logout/login CAS, and strict model validation', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-mcp-review-reg-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const authPath = path.join(dir, 'auth.json');
  const settingsPath = path.join(dir, 'settings.json');

  // 1. Start with managed auth recording Pro, while live GetUserStatus now reports Plus
  writeStoredCredential(authPath, {
    refresh: 'ref-tier-sync-a',
    access: 'tok-tier-sync-a',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'sync@example.com',
  });

  let liveTier = 'plus';
  let capturedModeCategory = null;
  let capturedOpenTurnCount = 0;
  const auth = createMcpAuthManager({
    authPath,
    env: {},
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-sub') }),
    decodeSubscription: () => ({ tier: liveTier }),
  });
  t.after(() => auth.dispose());
  const settingsStore = createMcpFeatureSettingsStore({
    settingsPath,
    profile: 'antigravity',
    persist: true,
  });
  const handlers = createMcpToolHandlers({
    authManager: auth,
    featureSettings: settingsStore,
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock-usage') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-sub') }),
    decodeUsageInfo: () => ({ usageRows: [{ label: 'Rolling Window', providerPercent: 30, percentMeaning: 'used' }] }),
    decodeSubscription: () => ({ tier: liveTier }),
    openTurn: (_token, opts) => {
      capturedOpenTurnCount += 1;
      capturedModeCategory = opts.modeCategory;
      return {
        events: (async function* () {
          yield { type: 'end', grpcStatus: '0', httpStatus: 200 };
        })(),
        cancel() {},
      };
    },
  });
  t.after(() => handlers.dispose());
  const server = createMcpServer({ toolHandlers: handlers, version: '0.1.17' });
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    },
  });

  // Live refresh_quota syncs Plus back into authManager and sets quotaIncluded: true + stateSeq
  const refreshRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'refresh_quota' } },
  });
  const s1 = refreshRes.result.structuredContent;
  assert.equal(s1.quotaIncluded, true);
  assert.equal(s1.quotaRows.length, 1);
  assert.equal(s1.subscriptionTier, 'plus');
  assert.equal(s1.autoResolvedModel, 'gemini-helium');
  assert.ok(Array.isArray(s1.availableModels) && s1.availableModels.includes('gemini-neon'));
  assert.equal(typeof s1.stateSeq, 'number');
  assert.equal(typeof s1.serverInstanceId, 'string');
  assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).subscriptionTier, 'plus');

  // Settings toggle does NOT claim quotaIncluded and increments stateSeq monotonically; tier stays Plus
  const toggleRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'set_feature', feature: 'search', enabled: false } },
  });
  const s2 = toggleRes.result.structuredContent;
  assert.equal(s2.quotaIncluded, false);
  assert.ok(s2.stateSeq > s1.stateSeq);
  assert.equal(s2.subscriptionTier, 'plus');
  assert.equal(s2.autoResolvedModel, 'gemini-helium');

  // Calling ask_gemini without explicit model now routes to gemini-helium (modeCategory 1), not Neon (modeCategory 3)
  await handlers.callTool('ask_gemini', { prompt: 'hello' }).catch(() => {});
  assert.equal(capturedOpenTurnCount, 1);
  assert.equal(capturedModeCategory, 1);

  // Reverse sync: Plus -> Pro recovers Neon routing (modeCategory 3)
  liveTier = 'pro';
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'refresh_quota' } },
  });
  assert.equal(auth.status().subscriptionTier, 'pro');
  await handlers.callTool('ask_gemini', { prompt: 'hello again' }).catch(() => {});
  assert.equal(capturedOpenTurnCount, 2);
  assert.equal(capturedModeCategory, 3);

  // 2. set_default_model rejects missing or non-string model instead of resetting to auto
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'set_default_model', model: 'gemini-carbon' } },
  });
  assert.equal(settingsStore.readState().defaultModel, 'gemini-carbon');
  const badModelRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'set_default_model' } },
  });
  assert.equal(badModelRes.result.isError, true);
  assert.match(badModelRes.result.content[0].text, /INVALID_MODEL/);
  assert.equal(settingsStore.readState().defaultModel, 'gemini-carbon');

  // 3. logout rejects stale expected_server_instance_id or stale expected_account_epoch without deleting Account B
  const staleServerLogout = await server.handleMessage({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'gemini_account_ui_action',
      arguments: {
        action: 'logout',
        expected_account_epoch: auth.status().accountEpoch,
        expected_server_instance_id: 'old-server-id',
      },
    },
  });
  assert.equal(staleServerLogout.result.isError, true);
  assert.match(staleServerLogout.result.content[0].text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(fs.existsSync(authPath), true);

  const epochBeforeExternalSwitch = auth.status().accountEpoch;
  writeStoredCredential(authPath, {
    refresh: 'ref-account-b-logout',
    access: 'tok-account-b-logout',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'b@example.com',
  });
  const staleEpochLogout = await server.handleMessage({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: {
      name: 'gemini_account_ui_action',
      arguments: {
        action: 'logout',
        expected_account_epoch: epochBeforeExternalSwitch,
        expected_server_instance_id: s1.serverInstanceId,
      },
    },
  });
  assert.equal(staleEpochLogout.result.isError, true);
  assert.match(staleEpochLogout.result.content[0].text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).accountEmail, 'b@example.com');

  // 4. Cross-process pending OAuth login CAS: Process A must NOT overwrite Process B's newer login
  const casAuthPath = path.join(dir, 'cas-auth.json');
  let resolveFlowA;
  const authA = createMcpAuthManager({
    authPath: casAuthPath,
    env: {},
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=flowA',
      done: new Promise((resolve) => { resolveFlowA = resolve; }),
      completeCallbackUrl: async () => {},
      close() {},
    }),
    refreshNativeCredential: async (_cfg, refresh) => ({
      accessToken: `access-${refresh}`,
      refreshToken: refresh,
      expiresInSeconds: 3600,
    }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => authA.dispose());
  const flowA = await authA.beginLogin();
  assert.equal(flowA.state, 'pending');
  // Process B completes a fresh login on the same authPath while Flow A is still pending
  writeStoredCredential(casAuthPath, {
    refresh: 'ref-process-b',
    access: 'tok-process-b',
    expires: Date.now() + 600_000,
    subscriptionTier: 'ultra',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'process.b@example.com',
    loginId: 'login-b-id',
  });
  resolveFlowA({ refreshToken: 'ref-process-a', expiresInSeconds: 3600 });
  // Wait for flowA completion handler to finish
  for (let i = 0; i < 50 && authA.getLoginFlow(flowA.flowId)?.state !== 'failed'; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(authA.getLoginFlow(flowA.flowId)?.state, 'failed');
  assert.equal(authA.getLoginFlow(flowA.flowId)?.errorCode, 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(JSON.parse(fs.readFileSync(casAuthPath, 'utf8')).accountEmail, 'process.b@example.com');

  // 5. External auth file verified subscription stays memory-only (never touches disk or creates .lock)
  const extPath = path.join(dir, 'external-pi-auth.json');
  const extInitial = JSON.stringify({
    'gemini-app': {
      refresh: 'ref-ext-tier',
      access: 'tok-ext-tier',
      expires: Date.now() + 600_000,
    },
  });
  fs.writeFileSync(extPath, extInitial, { mode: 0o600 });
  const extAuth = createMcpAuthManager({ authPath: extPath, env: {} });
  t.after(() => extAuth.dispose());
  const extEpoch = extAuth.status().accountEpoch;
  assert.equal(extAuth.recordVerifiedSubscription('plus', { expectedAccountEpoch: extEpoch }), true);
  assert.equal(extAuth.status().subscriptionTier, 'plus');
  assert.equal(extAuth.status().subscriptionRpc, 'GetUserStatus');
  assert.equal(fs.readFileSync(extPath, 'utf8'), extInitial);
  assert.equal(fs.existsSync(`${extPath}.lock`), false);

  // 6. UI HTML uses server-driven models/snapshots without duplicated model tables
  const html = (await server.handleMessage({ jsonrpc: '2.0', id: 99, method: 'resources/read', params: { uri: 'ui://gemini-app/account.html' } }))
    .result.contents[0].text;
  assert.match(html, /stateSeq/);
  assert.match(html, /quotaIncluded/);
  assert.match(html, /confirmTermsSnapshot/);
  assert.match(html, /confirmLogoutSnapshot/);
  assert.match(html, /expected_server_instance_id/);
  assert.match(html, /activePendingFlowHasUrl/);
  assert.doesNotMatch(html, /ALL_MODEL_OPTIONS/);
  assert.doesNotMatch(html, /tierAutoDefaultModel/);
});


test('MCP App UI (#31 Copy Link fallback, #32 manual Open vs Copy choice, #35 ToS UX & termsEvidence preservation)', async (t) => {
  // 1. Backend authManager.acceptTermsNow preserves termsEvidence (operation + rstCode) and reassures user sign-in stays active (#35)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-tos-ev-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const authPath = path.join(tmpDir, 'auth.json');
  fs.writeFileSync(
    authPath,
    JSON.stringify({
      type: 'oauth',
      owner: 'mcp-gemini-app',
      refresh: 'ref-tok',
      access: 'acc-tok',
      expires: Date.now() + 3_600_000,
    }),
    { mode: 0o600 },
  );
  const auth = createMcpAuthManager({
    authPath,
    acceptGoogleMainTerms: async () => {
      const err = Object.assign(new Error('TOS_STREAM_RESET'), {
        code: 'TOS_STREAM_RESET',
        termsEvidence: { operation: 'version', upstreamHttpStatus: null, grpcStatus: null, upstreamMessage: null, rstCode: 8 },
      });
      throw err;
    },
  });
  await assert.rejects(
    () => auth.acceptTermsNow({ expectedAccountEpoch: auth.status().accountEpoch }),
    (err) => {
      assert.equal(err.code, 'TOS_STREAM_RESET');
      assert.equal(err.termsEvidence?.operation, 'version');
      assert.equal(err.termsEvidence?.rstCode, 8);
      assert.match(err.message, /during version, rstCode=8/);
      assert.match(err.message, /sign-in is still active/i);
      return true;
    },
  );

  // 2. Execute renderAccountAppHtml() script in a lightweight DOM harness to test #31, #32, #35 interactively
  const vm = await import('node:vm');
  const { renderAccountAppHtml } = await import('../extensions/mcp/account-app.js');
  const html = renderAccountAppHtml();
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'account-app HTML must contain inline script');

  const createHarness = ({ writeTextImpl, execCommandImpl, openLinkResult = {} } = {}) => {
    class FakeNode {
      constructor(tag) {
        this.tagName = tag.toUpperCase();
        this.attrs = new Map();
        this.children = [];
        this.listeners = new Map();
        this.parentNode = null;
        this.style = { setProperty() {} };
        this.value = '';
        this.className = '';
        this.disabled = false;
        this.checked = false;
        this.open = false;
        this.selected = false;
      }
      set textContent(v) {
        this.children = v ? [{ nodeType: 3, textContent: String(v) }] : [];
      }
      get textContent() {
        return this.children.map((c) => c.textContent || '').join('');
      }
      setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'open') this.open = true; }
      getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
      addEventListener(ev, fn) {
        const list = this.listeners.get(ev) || [];
        list.push(fn);
        this.listeners.set(ev, list);
      }
      async trigger(ev, eventObj = {}) {
        for (const fn of this.listeners.get(ev) || []) {
          await fn({ target: this, preventDefault() {}, ...eventObj });
        }
      }
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      }
      insertBefore(child, ref) {
        child.parentNode = this;
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      }
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
      replaceWith(next) {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        next.parentNode = this.parentNode;
        if (idx >= 0) this.parentNode.children[idx] = next;
        this.parentNode = null;
      }
      focus() { doc.activeElement = this; }
      select() { this.selected = true; }
      setSelectionRange() {}
      getBoundingClientRect() { return { width: 420, height: 300 }; }
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            if (!(c instanceof FakeNode)) continue;
            const roleMatch = sel.match(/^\[data-role="([^"]+)"\]$/);
            if (roleMatch && c.getAttribute('data-role') === roleMatch[1]) out.push(c);
            else if (c.tagName.toLowerCase() === sel.toLowerCase()) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      }
    }

    const rootEl = new FakeNode('div');
    const bodyEl = new FakeNode('body');
    bodyEl.scrollHeight = 300;
    bodyEl.appendChild(rootEl);
    const docEl = new FakeNode('html');
    const doc = {
      documentElement: docEl,
      body: bodyEl,
      activeElement: null,
      getElementById: (id) => (id === 'root' ? rootEl : null),
      createElement: (tag) => new FakeNode(tag),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
      execCommand: execCommandImpl,
    };

    const windowListeners = new Map();
    const posted = [];
    let toolHandler = null;
    const parentObj = {
      postMessage(payload) {
        posted.push(payload);
        if (payload.method === 'ui/initialize') {
          queueMicrotask(() => dispatchMessage({ jsonrpc: '2.0', id: payload.id, result: { hostContext: {} } }));
        } else if (payload.method === 'ui/open-link') {
          queueMicrotask(() => dispatchMessage({ jsonrpc: '2.0', id: payload.id, result: openLinkResult }));
        } else if (payload.method === 'tools/call' && toolHandler) {
          Promise.resolve(toolHandler(payload.params)).then((result) => {
            dispatchMessage({ jsonrpc: '2.0', id: payload.id, result });
          });
        }
      },
    };
    const dispatchMessage = (data) => {
      for (const fn of windowListeners.get('message') || []) {
        fn({ source: parentObj, origin: 'https://host.local', data });
      }
    };
    const ctx = {
      document: doc,
      window: {
        parent: parentObj,
        addEventListener(ev, fn) {
          const list = windowListeners.get(ev) || [];
          list.push(fn);
          windowListeners.set(ev, list);
        },
      },
      navigator: writeTextImpl ? { clipboard: { writeText: writeTextImpl } } : {},
      URL,
      setTimeout,
      clearTimeout,
      crypto: globalThis.crypto,
    };
    vm.runInNewContext(scriptMatch[1], ctx);
    return {
      rootEl,
      posted,
      setToolHandler: (fn) => { toolHandler = fn; },
      sendNotification: (method, params) => dispatchMessage({ jsonrpc: '2.0', method, params }),
      teardown: () => {
        for (const fn of windowListeners.get('pagehide') || []) fn();
      },
    };
  };

  const TRUSTED_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=abc';
  const flush = () => new Promise((r) => setTimeout(r, 20));

  // Case A (#32 + #31 dual-failure -> manual-copy-url input persists across samePendingFlow poll and clears on cancel)
  const h1 = createHarness({
    writeTextImpl: async () => { throw Object.assign(new Error('blocked'), { name: 'NotAllowedError' }); },
    execCommandImpl: () => false,
    openLinkResult: { isError: true },
  });
  t.after(() => h1.teardown());
  const pendingState = {
    signedIn: false,
    pendingLogin: { flowId: 'flow-1', state: 'pending', authorizationUrl: TRUSTED_AUTH_URL },
  };
  h1.setToolHandler((params) => {
    if (params.arguments?.action === 'login') return { structuredContent: pendingState };
    if (params.arguments?.action === 'poll') return { structuredContent: pendingState };
    if (params.arguments?.action === 'cancel_login') return { structuredContent: { signedIn: false, pendingLogin: null } };
    return { structuredContent: { signedIn: false } };
  });
  h1.sendNotification('ui/notifications/tool-result', { structuredContent: { signedIn: false } });
  await flush();

  const signInBtn = h1.rootEl.querySelectorAll('button').find((b) => b.textContent.includes('Sign in with Google'));
  assert.ok(signInBtn);
  await signInBtn.trigger('click');
  await flush();

  // #32: Sign in MUST NOT auto-call ui/open-link
  assert.equal(h1.posted.filter((p) => p.method === 'ui/open-link').length, 0, 'Sign in must not auto-open OS browser');

  // Explicit Open Google Sign-In DOES emit ui/open-link with trusted URL, and {isError: true} shows copy guidance
  const openBtn = h1.rootEl.querySelectorAll('button').find((b) => b.textContent === 'Open Google Sign-In');
  assert.ok(openBtn);
  await openBtn.trigger('click');
  await flush();
  const openCalls = h1.posted.filter((p) => p.method === 'ui/open-link');
  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0].params.url, TRUSTED_AUTH_URL);
  assert.match(h1.rootEl.querySelector('[data-role="banner"]')?.textContent || '', /Copy Link/i);

  // #31: Copy Link dual failure renders [data-role="manual-copy-url"] and persists across samePendingFlow poll
  const copyBtn = h1.rootEl.querySelector('[data-role="copy-link-btn"]');
  assert.ok(copyBtn);
  await copyBtn.trigger('click');
  await flush();
  const manualInput = h1.rootEl.querySelector('[data-role="manual-copy-url"]');
  assert.ok(manualInput, 'dual clipboard failure must mount readonly manual-copy-url input');
  assert.equal(manualInput.value, TRUSTED_AUTH_URL);
  assert.equal(manualInput.selected, true);

  // Simulate poll tick with identical pendingLogin: manual input element stays mounted (not destroyed)
  h1.sendNotification('ui/notifications/tool-result', { structuredContent: pendingState });
  await flush();
  assert.equal(h1.rootEl.querySelector('[data-role="manual-copy-url"]'), manualInput, 'manual copy input must persist across samePendingFlow polls');

  // Cancelling clears manual copy input
  const cancelBtn = h1.rootEl.querySelectorAll('button').find((b) => b.textContent === 'Cancel');
  await cancelBtn.trigger('click');
  await flush();
  assert.equal(h1.rootEl.querySelector('[data-role="manual-copy-url"]'), null);

  // Case B (#31 execCommand fallback succeeds + #35 collapsed ToS troubleshooting when signedIn & termsAccepted=false)
  let execCopied = false;
  const h2 = createHarness({
    writeTextImpl: async () => { throw Object.assign(new Error('blocked'), { name: 'NotAllowedError' }); },
    execCommandImpl: (cmd) => { if (cmd === 'copy') { execCopied = true; return true; } return false; },
  });
  t.after(() => h2.teardown());
  h2.sendNotification('ui/notifications/tool-result', { structuredContent: pendingState });
  await flush();
  const copyBtn2 = h2.rootEl.querySelector('[data-role="copy-link-btn"]');
  await copyBtn2.trigger('click');
  await flush();
  assert.equal(execCopied, true);
  assert.equal(copyBtn2.textContent, 'Copied');
  assert.equal(h2.rootEl.querySelector('[data-role="manual-copy-url"]'), null);

  // Signed-in account with termsAccepted: false renders collapsed <details data-role="terms-status">
  h2.sendNotification('ui/notifications/tool-result', {
    structuredContent: { signedIn: true, pendingLogin: null, accountEpoch: 1, accountEmail: 'u@example.com', termsAccepted: false, eligibleModels: ['gemini-neon'] },
  });
  await flush();
  const termsNode = h2.rootEl.querySelector('[data-role="terms-status"]');
  assert.equal(termsNode?.tagName, 'DETAILS', 'unconfirmed local terms receipt should be tucked into collapsible <details>');
  assert.equal(termsNode.open, false);
});

test('MCP App UI (#34 trilingual i18n: EN / zh-HK / zh-CN, hostContext.locale, manual pin, live banner, DOM preservation, zero localStorage)', async (t) => {
  // 1. Dictionary parity & placeholder parity across en / zh-HK / zh-CN
  const keys = Object.keys(ACCOUNT_APP_I18N);
  assert.ok(keys.length >= 60, `expected >= 60 i18n keys, got ${keys.length}`);
  const extractPlaceholders = (str) => [...new Set([...str.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]))].sort();
  for (const key of keys) {
    const entry = ACCOUNT_APP_I18N[key];
    const enPlaceholders = extractPlaceholders(entry.en);
    for (const loc of ACCOUNT_APP_LOCALES) {
      assert.equal(typeof entry[loc], 'string', `missing ${loc} for key "${key}"`);
      assert.ok(entry[loc].trim().length > 0, `empty ${loc} for key "${key}"`);
      assert.deepEqual(
        extractPlaceholders(entry[loc]),
        enPlaceholders,
        `placeholder mismatch for key "${key}" (${loc})`,
      );
    }
  }

  // 2. BCP-47 locale resolution matrix (script wins over region, POSIX safe, strict fallback to en)
  const cases = [
    ['zh', 'zh-CN'],
    ['zh-CN', 'zh-CN'],
    ['zh_CN.UTF-8', 'zh-CN'],
    ['zh-SG', 'zh-CN'],
    ['zh-Hans', 'zh-CN'],
    ['zh-Hans-HK', 'zh-CN'],
    ['zh-Hans-US', 'zh-CN'],
    ['zh-HK', 'zh-HK'],
    ['zh_HK', 'zh-HK'],
    ['zh-TW', 'zh-HK'],
    ['zh-MO', 'zh-HK'],
    ['zh-Hant', 'zh-HK'],
    ['zh-Hant-CN', 'zh-HK'],
    ['zh-TW-u-ca-roc', 'zh-HK'],
    ['zh-Latn', 'en'],
    ['zh-MY', 'en'],
    ['en-US', 'en'],
    ['ja-JP', 'en'],
    ['', 'en'],
    [null, 'en'],
    [undefined, 'en'],
    [123, 'en'],
    ['!!!', 'en'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(resolveAccountAppLocale(input), expected, `resolveAccountAppLocale(${JSON.stringify(input)})`);
  }

  // 3. Lightweight DOM harness with throwing localStorage getter & navigator.language = 'zh-CN'
  const vm = await import('node:vm');
  const html = renderAccountAppHtml();
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'account-app HTML should contain inline script');

  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.attrs = new Map();
      this.children = [];
      this.listeners = new Map();
      this.className = '';
      this.value = '';
      this.checked = false;
      this.open = false;
      this.disabled = false;
      this.parentNode = null;
      this.style = { setProperty: () => {} };
      this.focused = false;
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'open') this.open = true;
    }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    addEventListener(ev, fn) {
      const list = this.listeners.get(ev) || [];
      list.push(fn);
      this.listeners.set(ev, list);
    }
    appendChild(child) {
      if (child && typeof child === 'object') child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child && typeof child === 'object') child.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    replaceWith(next) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx !== -1) {
        next.parentNode = this.parentNode;
        this.parentNode.children[idx] = next;
      }
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx !== -1) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    get textContent() {
      return this.children.map((c) => (typeof c === 'string' ? c : c.textContent || '')).join('');
    }
    set textContent(v) {
      this.children = v ? [{ nodeType: 3, textContent: String(v) }] : [];
    }
    focus() { this.focused = true; }
    select() {}
    getBoundingClientRect() { return { width: 400, height: 300 }; }
    querySelectorAll(sel) {
      const out = [];
      const attrMatches = [...sel.matchAll(/\[([a-z0-9_-]+)="([^"]+)"\]/gi)];
      const tagOnly = /^[a-z]+$/i.test(sel) ? sel.toUpperCase() : null;
      const matches = (node) => {
        if (tagOnly) return node.tagName === tagOnly;
        if (attrMatches.length) {
          return attrMatches.every(([, attr, val]) => node.getAttribute(attr) === val);
        }
        return false;
      };
      const walk = (node) => {
        for (const c of node.children || []) {
          if (c && c.tagName) {
            if (matches(c)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    async trigger(ev, extra = {}) {
      for (const fn of this.listeners.get(ev) || []) {
        await fn({ target: this, preventDefault() {}, ...extra });
      }
    }
  }

  const createI18nHarness = ({ initHostContext = {}, navigatorLanguage = 'zh-CN' } = {}) => {
    const rootEl = new FakeNode('div');
    const docEl = new FakeNode('html');
    docEl.lang = 'en';
    const bodyEl = new FakeNode('body');
    const doc = {
      documentElement: docEl,
      body: bodyEl,
      getElementById: (id) => (id === 'root' ? rootEl : null),
      createElement: (tag) => new FakeNode(tag),
      createTextNode: (txt) => ({ nodeType: 3, textContent: String(txt) }),
    };
    const windowListeners = new Map();
    const parentObj = {
      postMessage(payload) {
        if (payload.method === 'ui/initialize') {
          queueMicrotask(() => dispatchMessage({ jsonrpc: '2.0', id: payload.id, result: { hostContext: initHostContext } }));
        }
      },
    };
    const dispatchMessage = (data) => {
      for (const fn of windowListeners.get('message') || []) {
        fn({ source: parentObj, origin: 'https://host.local', data });
      }
    };
    const winObj = {
      parent: parentObj,
      addEventListener(ev, fn) {
        const list = windowListeners.get(ev) || [];
        list.push(fn);
        windowListeners.set(ev, list);
      },
    };
    Object.defineProperty(winObj, 'localStorage', {
      get() { throw new Error('SecurityError: sandboxed opaque origin'); },
    });
    const ctx = {
      document: doc,
      window: winObj,
      navigator: { language: navigatorLanguage, languages: [navigatorLanguage], clipboard: { writeText: async () => {} } },
      URL,
      setTimeout,
      clearTimeout,
      crypto: globalThis.crypto,
    };
    Object.defineProperty(ctx, 'localStorage', {
      get() { throw new Error('SecurityError: sandboxed opaque origin'); },
    });
    vm.runInNewContext(scriptMatch[1], ctx);
    return {
      rootEl,
      docEl,
      sendNotification: (method, params) => dispatchMessage({ jsonrpc: '2.0', method, params }),
      teardown: () => { for (const fn of windowListeners.get('pagehide') || []) fn(); },
    };
  };

  const flush = () => new Promise((r) => setTimeout(r, 20));
  const TRUSTED_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=i18n';

  // Case A: Missing hostContext.locale -> deterministic English default even with navigator.language = 'zh-CN'
  const hEn = createI18nHarness({ initHostContext: {}, navigatorLanguage: 'zh-CN' });
  t.after(() => hEn.teardown());
  hEn.sendNotification('ui/notifications/tool-result', { structuredContent: { signedIn: false } });
  await flush();
  assert.equal(hEn.docEl.lang, 'en');
  assert.match(hEn.rootEl.textContent, /Sign in with Google/);
  assert.equal(hEn.rootEl.querySelector('[data-role="lang-toggle"][data-lang="en"]')?.getAttribute('aria-pressed'), 'true');

  // Case B: ui/initialize hostContext.locale = 'zh-TW' -> Traditional Chinese (zh-HK) + partial theme update preserves locale
  const hZh = createI18nHarness({ initHostContext: { locale: 'zh-TW', theme: 'light' }, navigatorLanguage: 'en-US' });
  t.after(() => hZh.teardown());
  hZh.sendNotification('ui/notifications/tool-result', {
    structuredContent: {
      signedIn: false,
      pendingLogin: { flowId: 'flow-i18n', state: 'pending', authorizationUrl: TRUSTED_AUTH_URL },
    },
  });
  await flush();
  assert.equal(hZh.docEl.lang, 'zh-HK');
  assert.match(hZh.rootEl.textContent, /開啟 Google 登入/);

  // Theme-only host-context-changed (no `locale` key) must NOT reset locale to 'en'
  hZh.sendNotification('ui/notifications/host-context-changed', { theme: 'dark' });
  await flush();
  assert.equal(hZh.docEl.getAttribute('data-theme'), 'dark');
  assert.equal(hZh.docEl.lang, 'zh-HK');

  // Open pending callback <details>, type into input, trigger client banner (Copy Link), then switch to zh-CN via host-context-changed
  const pendingDetails = hZh.rootEl.querySelector('[data-role="pending-callback-details"]');
  assert.ok(pendingDetails);
  pendingDetails.open = true;
  await pendingDetails.trigger('toggle');
  const cbInput = pendingDetails.querySelector('input');
  cbInput.value = 'http://localhost:43123/callback?code=abc';
  await cbInput.trigger('input');
  const copyBtn = hZh.rootEl.querySelector('[data-role="copy-link-btn"]');
  await copyBtn.trigger('click');
  await flush();
  assert.match(hZh.rootEl.querySelector('[data-role="banner"]')?.textContent || '', /已複製登入連結/);

  hZh.sendNotification('ui/notifications/host-context-changed', { locale: 'zh-CN' });
  await flush();
  assert.equal(hZh.docEl.lang, 'zh-CN');
  assert.match(hZh.rootEl.textContent, /打开 Google 登录/);
  // Live banner re-translated to zh-CN, AND <details open> + callbackInput preserved!
  assert.match(hZh.rootEl.querySelector('[data-role="banner"]')?.textContent || '', /已复制登录链接/);
  const pendingDetailsAfter = hZh.rootEl.querySelector('[data-role="pending-callback-details"]');
  assert.equal(pendingDetailsAfter?.open, true);
  assert.equal(pendingDetailsAfter?.querySelector('input')?.value, 'http://localhost:43123/callback?code=abc');

  // Manual pin to zh-CN -> subsequent host-context-changed({ locale: 'en-US', theme: 'light' }) updates theme ONLY, keeps zh-CN!
  const zhCnBtn = hZh.rootEl.querySelector('[data-role="lang-toggle"][data-lang="zh-CN"]');
  await zhCnBtn.trigger('click');
  await flush();
  hZh.sendNotification('ui/notifications/host-context-changed', { locale: 'en-US', theme: 'light' });
  await flush();
  assert.equal(hZh.docEl.lang, 'zh-CN', 'manual pin must survive host locale changes');
  assert.equal(hZh.docEl.getAttribute('data-theme'), 'light', 'manual pin must still allow host theme updates');

  // Server-returned errorMessage stays verbatim when toggling language manually to EN
  hZh.sendNotification('ui/notifications/tool-result', {
    structuredContent: {
      signedIn: true,
      pendingLogin: null,
      accountEpoch: 2,
      accountEmail: 'u@example.com',
      tierConfirmed: true,
      subscriptionTier: 'plus',
      tierLabel: 'Google AI Plus',
      termsAccepted: false,
      eligibleModels: ['gemini-helium'],
      errorMessage: 'Upstream HTTP 503 raw server error',
    },
  });
  await flush();
  const modelsDetails = hZh.rootEl.querySelector('[data-role="models-details"]');
  modelsDetails.open = true;
  await modelsDetails.trigger('toggle');
  const termsDetails = hZh.rootEl.querySelector('[data-role="terms-status"]');
  termsDetails.open = true;
  await termsDetails.trigger('toggle');

  const enBtn = hZh.rootEl.querySelector('[data-role="lang-toggle"][data-lang="en"]');
  await enBtn.trigger('click');
  await flush();
  assert.equal(hZh.docEl.lang, 'en');
  assert.equal(hZh.rootEl.querySelector('[data-role="banner"]')?.textContent, 'Upstream HTTP 503 raw server error');
  assert.equal(hZh.rootEl.querySelector('[data-role="models-details"]')?.open, true);
  assert.equal(hZh.rootEl.querySelector('[data-role="terms-status"]')?.open, true);
  assert.equal(hZh.rootEl.querySelector('[data-role="lang-toggle"][data-lang="en"]')?.focused, true);
});

test('Quota ordering stays deterministic (Current usage -> Weekly limit) across MCP tools, formatQuotaDisplay, and MCP App UI with silent auto-refresh', async (t) => {
  // 1. Backend tools + formatQuotaDisplay sort reversed upstream rows deterministically
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-quota-order-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const authPath = path.join(dir, 'auth.json');
  writeStoredCredential(authPath, {
    refresh: 'ref-quota-order',
    access: 'tok-quota-order',
    expires: Date.now() + 3_600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'quota@example.com',
  });
  let fetchCount = 0;
  const auth = createMcpAuthManager({ authPath, env: {} });
  t.after(() => auth.dispose());
  const handlers = createMcpToolHandlers({
    authManager: auth,
    fetchGoogleUsageInfo: async () => {
      fetchCount++;
      return { payload: Buffer.from(`mock-${fetchCount}`) };
    },
    decodeUsageInfo: () => ({
      // Alternate upstream row order on every fetch to simulate Google's nondeterministic GetUsageInfo ordering
      usageRows: fetchCount % 2 === 1
        ? [
            { label: 'Weekly limit', providerPercent: 40, providerTimestamp: '2026-12-20T00:00:00Z' },
            { label: 'Bonus bucket', providerPercent: 10, providerTimestamp: null },
            { label: 'Current usage', providerPercent: 15, providerTimestamp: '2026-12-16T08:00:00Z' },
          ]
        : [
            { label: 'Current usage', providerPercent: 18, providerTimestamp: '2026-12-16T08:00:00Z' },
            { label: 'Weekly limit', providerPercent: 42, providerTimestamp: '2026-12-20T00:00:00Z' },
            { label: 'Bonus bucket', providerPercent: 10, providerTimestamp: null },
          ],
    }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('sub') }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });

  const q1 = await handlers.callTool('gemini_quota', {});
  assert.deepEqual(
    q1.structuredContent.quotaRows.map((r) => r.label),
    ['Current usage', 'Weekly limit', 'Bonus bucket'],
  );
  const idxCurrent1 = q1.content[0].text.indexOf('Current usage');
  const idxWeekly1 = q1.content[0].text.indexOf('Weekly limit');
  assert.ok(idxCurrent1 > 0 && idxWeekly1 > idxCurrent1, 'text output must place Current usage before Weekly limit');

  const q2 = await handlers.callTool('gemini_quota', {});
  assert.deepEqual(
    q2.structuredContent.quotaRows.map((r) => r.label),
    ['Current usage', 'Weekly limit', 'Bonus bucket'],
  );

  // 2. MCP App UI defensively sorts reversed quotaRows AND runs silent auto-refresh (5m periodic + >60s resume)
  const vm = await import('node:vm');
  const html = renderAccountAppHtml();
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag || 'DIV').toUpperCase();
      this.attributes = new Map();
      this.children = [];
      this.listeners = new Map();
      this._text = '';
      this.className = '';
      this.style = { setProperty() {} };
      this.scrollWidth = 400;
      this.scrollHeight = 600;
    }
    getBoundingClientRect() { return { width: 400, height: 600 }; }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    appendChild(child) { this.children.push(child); return child; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    set innerHTML(v) { if (v === '') this.children = []; }
    get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
    set textContent(v) { this.children = []; this._text = String(v); }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children || []) {
          if (sel === '.quota-label' && String(c.className || '').split(/\s+/).includes('quota-label')) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }

  let fakeNow = 1_000_000;
  let nextTimerId = 1;
  const timers = new Map();
  const fakeSetTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { fn, runAt: fakeNow + Math.max(0, Number(ms) || 0) });
    return id;
  };
  const fakeClearTimeout = (id) => { timers.delete(id); };
  const flushMicrotasks = () => new Promise((r) => setImmediate(r));
  const advanceTime = async (deltaMs) => {
    fakeNow += deltaMs;
    for (let guard = 0; guard < 20; guard++) {
      const due = [...timers.entries()].filter(([, t]) => t.runAt <= fakeNow).sort((a, b) => a[1].runAt - b[1].runAt);
      if (!due.length) break;
      const [id, tObj] = due[0];
      timers.delete(id);
      tObj.fn();
      await flushMicrotasks();
    }
  };

  const docListeners = new Map();
  const winListeners = new Map();
  const rootEl = new FakeEl('div');
  const docEl = new FakeEl('html');
  let docHidden = false;
  const refreshCalls = [];

  const documentMock = {
    documentElement: docEl,
    body: new FakeEl('body'),
    get hidden() { return docHidden; },
    getElementById: (id) => (id === 'root' ? rootEl : null),
    createElement: (tag) => new FakeEl(tag),
    createTextNode: (txt) => ({ textContent: String(txt), children: [] }),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => { docListeners.get(type)?.delete(fn); },
  };
  const dispatchHostMessage = (data) => {
    for (const fn of winListeners.get('message') || []) {
      fn({ source: windowMock.parent, origin: 'https://host.local', data });
    }
  };
  const windowMock = {
    document: documentMock,
    parent: {
      postMessage: (msg) => {
        if (msg?.method === 'ui/initialize') {
          Promise.resolve().then(() => dispatchHostMessage({ jsonrpc: '2.0', id: msg.id, result: { hostContext: { locale: 'en' } } }));
        } else if (msg?.method === 'tools/call' && msg.params?.name === 'gemini_account_ui_action' && msg.params?.arguments?.action === 'refresh_quota') {
          refreshCalls.push(fakeNow);
          const n = refreshCalls.length;
          Promise.resolve().then(() => dispatchHostMessage({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              structuredContent: {
                stateSeq: 10 + n,
                signedIn: true,
                accountEpoch: 1,
                accountEmail: 'quota@example.com',
                tierConfirmed: true,
                subscriptionTier: 'pro',
                tierLabel: 'Google AI Pro',
                termsAccepted: true,
                eligibleModels: ['gemini-neon'],
                quotaIncluded: true,
                // Deliberately send reversed order back from server to prove UI defensive sort
                quotaRows: [
                  { label: 'Weekly limit', remainingPercent: 60 - n, usedPercent: 40 + n },
                  { label: 'Current usage', remainingPercent: 85 - n, usedPercent: 15 + n },
                ],
              },
            },
          }));
        }
      },
    },
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => { winListeners.get(type)?.delete(fn); },
  };
  const FakeDate = class extends Date {
    static now() { return fakeNow; }
  };

  vm.runInNewContext(scriptMatch[1], {
    window: windowMock,
    document: documentMock,
    navigator: { language: 'en-US' },
    Date: FakeDate,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    URL,
    Promise,
    Map,
    Set,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Math,
    Error,
    Uint32Array,
  });
  await Promise.resolve();
  await Promise.resolve();

  // Initial signed-in snapshot with reversed quotaRows -> rendered as [Current usage, Weekly limit]
  dispatchHostMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: {
        stateSeq: 1,
        signedIn: true,
        accountEpoch: 1,
        accountEmail: 'quota@example.com',
        tierConfirmed: true,
        subscriptionTier: 'pro',
        tierLabel: 'Google AI Pro',
        termsAccepted: true,
        eligibleModels: ['gemini-neon'],
        quotaIncluded: true,
        quotaRows: [
          { label: 'Weekly limit', remainingPercent: 60, usedPercent: 40 },
          { label: 'Current usage', remainingPercent: 85, usedPercent: 15 },
        ],
      },
    },
  });
  await flushMicrotasks();
  assert.deepEqual(rootEl.querySelectorAll('.quota-label').map((n) => n.textContent), ['Current usage', 'Weekly limit']);

  // Focus while fresh (<60s) -> must NOT auto-refresh
  fakeNow += 30_000;
  for (const fn of winListeners.get('focus') || []) fn();
  await flushMicrotasks();
  assert.equal(refreshCalls.length, 0);

  // Focus while stale (>=60s) -> triggers silent refresh_quota and keeps deterministic order
  fakeNow += 35_000;
  for (const fn of winListeners.get('focus') || []) fn();
  await flushMicrotasks();
  assert.equal(refreshCalls.length, 1);
  assert.deepEqual(rootEl.querySelectorAll('.quota-label').map((n) => n.textContent), ['Current usage', 'Weekly limit']);

  // Hidden panel at 5m boundary -> skips refresh while hidden (and stops spinning timers), then refreshes when visible again
  docHidden = true;
  await advanceTime(5 * 60 * 1000 + 100);
  assert.equal(refreshCalls.length, 1);
  assert.equal(timers.size, 0, 'hidden panel must not spin idle timers');
  docHidden = false;
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  await flushMicrotasks();
  assert.equal(refreshCalls.length, 2);

  // Periodic 5-minute auto-refresh while visible
  await advanceTime(5 * 60 * 1000 + 100);
  assert.equal(refreshCalls.length, 3);

  // Teardown cleans up timers and visibility/focus listeners
  dispatchHostMessage({ jsonrpc: '2.0', id: 999, method: 'ui/resource-teardown' });
  await advanceTime(10 * 60 * 1000);
  for (const fn of winListeners.get('focus') || []) fn();
  await flushMicrotasks();
  assert.equal(refreshCalls.length, 3);
  assert.equal(docListeners.get('visibilitychange')?.size || 0, 0);
  assert.equal(winListeners.get('focus')?.size || 0, 0);
});

test('ask_gemini defers thinking validation until the effective model is known: Helium Low default and Free-tier Auto fallback ignore hints', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-deferred-thinking-')));
  const settingsPath = path.join(dir, 'settings.json');
  const store = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  store.resetFeatures();
  let activeTier = 'pro';
  const seen = [];
  const handlers = createMcpToolHandlers({
    authManager: {
      getValidCredential: async () => ({ access: 'tok-defer', subscriptionTier: activeTier, subscriptionRpc: 'GetUserStatus', accountEpoch: 1 }),
      status: () => ({ signedIn: true, subscriptionTier: activeTier, subscriptionRpc: 'GetUserStatus', accountEpoch: 1 }),
    },
    featureSettings: store,
    env: {},
    openTurn: (_tok, opts) => {
      seen.push({ modeCategory: opts.modeCategory, thinkingLevel: opts.thinkingLevel, smartModelSelection: opts.smartModelSelection });
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (async function* () {
          yield {
            type: 'frame',
            bytes: m(1003, m(1, Buffer.concat([
              m(1, Buffer.concat([m(1, Buffer.from('resp_defer')), m(2, m(1, Buffer.from('ok')))])),
              m(30, Buffer.from(opts.modeCategory === null ? 'Used auto model selection' : 'Used 4 Hydrogen High model')),
              v(9, 1), v(41, opts.modeCategory === null ? 6 : 1), v(42, opts.thinkingLevel ?? 0),
            ]))),
          };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  t.after(() => handlers.dispose());

  // Invalid thinking_level: 3 used to be rejected against the default gemini-neon before the worker
  // default model resolved to gemini-helium-low (fixed level 1 ignores caller hints).
  const setRes = await handlers.callTool('gemini_account_ui_action', { action: 'set_default_model', model: 'gemini-helium-low' }, { clientSupportsMcpApps: true });
  assert.equal(setRes.isError, undefined);
  const low = await handlers.callTool('ask_gemini', { prompt: 'hi', thinking_level: 3 });
  assert.equal(low.isError, undefined, low.content?.[0]?.text);
  assert.equal(seen.at(-1).modeCategory, 1);
  assert.equal(seen.at(-1).thinkingLevel, 1);

  // Explicit gemini-neon on a Free account resolves to gemini-auto, which also ignores hints.
  activeTier = 'free';
  const free = await handlers.callTool('ask_gemini', { prompt: 'hi', model: 'gemini-neon', thinking_level: 3 });
  assert.equal(free.isError, undefined, free.content?.[0]?.text);
  assert.equal(seen.at(-1).modeCategory, null);
  assert.equal(seen.at(-1).smartModelSelection, true);
  assert.equal(seen.at(-1).thinkingLevel, null);

  // A thinking-capable model still rejects the same invalid hint after resolution.
  activeTier = 'pro';
  const neon = await handlers.callTool('ask_gemini', { prompt: 'hi', model: 'gemini-neon', thinking_level: 3 });
  assert.equal(neon.isError, true);
  assert.match(neon.content?.[0]?.text ?? '', /Invalid `thinking_level`/);
});

test('MCP Gemini History Direct-OAuth flow: check/throttle, OFF warning, confirmed set_history, epoch/route guards, no model-visible leakage', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-history-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const settingsPath = path.join(tmpDir, 'settings.json');
  const featureSettings = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });

  let epoch = 4;
  let signedIn = true;
  let credentialCalls = 0;
  let fakeNow = Date.parse('2026-12-13T20:00:00Z');
  const advance = (ms) => { fakeNow += ms; };
  const google = {
    checked: 0,
    fetchTimeouts: [],
    current: true,
    pendingError: null,
    writes: [],
    ignoreWrite: false,
  };

  const authManager = {
    status: () => ({
      signedIn,
      accountEpoch: epoch,
      accountEmail: 'history-test@example.com',
      subscriptionTier: 'pro',
      subscriptionRpc: 'GetUserStatus',
      termsAccepted: true,
    }),
    getValidCredential: async ({ expectedAccountEpoch } = {}) => {
      credentialCalls++;
      if (expectedAccountEpoch !== undefined && expectedAccountEpoch !== epoch) {
        throw Object.assign(new Error('Google Gemini account changed before retry; aborting to prevent cross-account replay.'), { code: 'OAUTH_ACCOUNT_CHANGED' });
      }
      return { access: 'tok-history', accountEpoch: epoch };
    },
    ensureAccountEmail: async () => null,
    recordVerifiedSubscription: () => true,
  };

  let memoryCurrent = true;
  let memoryChecked = 0;
  let memoryWrites = [];
  const handlers = createMcpToolHandlers({
    authManager,
    featureSettings,
    now: () => fakeNow,
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('usage') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('sub') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'pro' }),
    fetchGoogleHistory: async (accessToken, options) => {
      assert.equal(accessToken, 'tok-history');
      google.checked++;
      google.fetchTimeouts.push(options?.timeoutMs);
      if (google.pendingError) {
        const err = google.pendingError;
        google.pendingError = null;
        throw err;
      }
      return google.current;
    },
    updateGoogleHistory: async (accessToken, enabled) => {
      assert.equal(accessToken, 'tok-history');
      google.writes.push(enabled);
      if (!google.ignoreWrite) google.current = enabled;
    },
    fetchGoogleMemory: async (accessToken) => {
      assert.equal(accessToken, 'tok-history');
      memoryChecked++;
      return memoryCurrent;
    },
    updateGoogleMemory: async (accessToken, enabled) => {
      assert.equal(accessToken, 'tok-history');
      memoryWrites.push(enabled);
      memoryCurrent = enabled;
    },
  });
  t.after(() => handlers.dispose());

  const ui = { clientSupportsMcpApps: true };
  const uiCall = (args) => handlers.callTool('gemini_account_ui_action', args, ui);
  const freshCheck = async () => {
    advance(31_000);
    const res = await uiCall({ action: 'check_history' });
    assert.equal(res.isError, undefined, res.content?.[0]?.text);
    return res;
  };

  // 1. Model-visible surfaces never expose, query, or mention Gemini History / the reminder.
  const statusRes = await handlers.callTool('gemini_account', { action: 'status' });
  assert.equal(statusRes.isError, undefined);
  assert.equal(Object.hasOwn(statusRes.structuredContent, 'history'), false, 'gemini_account must stay history-free');
  assert.equal(google.checked, 0, 'status must never query Google Gemini History');
  const modelVisible = JSON.stringify([
    statusRes,
    await handlers.callTool('gemini_quota', {}),
    handlers.getTools(),
  ]);
  assert.doesNotMatch(modelVisible, /dedicated Google account/i, 'reminder must not leak into model text/JSON');
  assert.doesNotMatch(modelVisible, /myactivity\.google\.com/);

  // 2. Write action `set_history` is never on model-callable tools, and both check_history & set_history require MCP App UI + strict validation.
  const modelWriteAttempt = await handlers.callTool('gemini_account', { action: 'set_history', confirmed: true, enabled: false, expected_account_epoch: 4 });
  assert.equal(modelWriteAttempt.isError, true);
  assert.match(modelWriteAttempt.content[0].text, /Invalid gemini_account action/);
  const nonAppUiWrite = await handlers.callTool('gemini_account_ui_action', { action: 'set_history', enabled: false, confirmed: true, expected_account_epoch: 4 });
  assert.equal(nonAppUiWrite.isError, true);
  assert.match(nonAppUiWrite.content[0].text, /interactive MCP App UI/);
  const uiWriteMissingEnabled = await uiCall({ action: 'set_history', confirmed: true, expected_account_epoch: 4 });
  assert.equal(uiWriteMissingEnabled.isError, true);
  assert.match(uiWriteMissingEnabled.content[0].text, /INVALID_HISTORY_SETTING/);
  const nonAppUiCheck = await handlers.callTool('gemini_account_ui_action', { action: 'check_history' });
  assert.equal(nonAppUiCheck.isError, true);
  assert.match(nonAppUiCheck.content[0].text, /interactive MCP App UI/);
  assert.equal(google.checked, 0);
  assert.deepEqual(google.writes, []);

  // 3. Explicit check reports ON/OFF/Unknown, warns when OFF, and is throttled (30s).
  const checkOn = await uiCall({ action: 'check_history' });
  assert.equal(checkOn.isError, undefined);
  assert.equal(checkOn.structuredContent.history.checked, true);
  assert.equal(checkOn.structuredContent.history.enabled, true);
  assert.equal(checkOn.structuredContent.history.checkedAt, new Date(fakeNow).toISOString());
  assert.equal(checkOn.structuredContent.noticeKind, 'ok');
  assert.equal(google.checked, 1);

  const throttled = await uiCall({ action: 'check_history' });
  assert.equal(throttled.isError, undefined);
  assert.equal(google.checked, 1, 'repeat check inside 30s must not hit Google again');
  assert.match(throttled.structuredContent.notice, /30 seconds/);
  assert.equal(throttled.structuredContent.history.enabled, true, 'cached status is kept while throttled');

  const polled = await uiCall({ action: 'poll' });
  assert.equal(polled.isError, undefined);
  assert.equal(polled.structuredContent.history.enabled, true);
  assert.equal(google.checked, 1, 'poll must never trigger a Google History query');

  // 4. History OFF triggers warning noticeKind and clear Auto-downgrade warning text.
  google.current = false;
  const checkOff = await freshCheck();
  assert.equal(checkOff.structuredContent.history.checked, true);
  assert.equal(checkOff.structuredContent.history.enabled, false);
  assert.equal(checkOff.structuredContent.noticeKind, 'err');
  assert.match(checkOff.content[0].text, /forces Auto model selection/);

  // 5. Cross-epoch snapshot is dropped without any Google query.
  epoch = 5;
  const otherAccount = await uiCall({ action: 'poll' });
  assert.deepEqual(otherAccount.structuredContent.history, { checked: false, enabled: null, checkedAt: null });

  // 6. Unknown upstream preference is surfaced as null (not "off") on a fresh check.
  epoch = 6;
  google.current = null;
  const unknownRes = await freshCheck();
  assert.equal(unknownRes.structuredContent.history.checked, true);
  assert.equal(unknownRes.structuredContent.history.enabled, null);
  assert.match(unknownRes.content[0].text, /unknown/i);

  // 7. Every Google history RPC stays inside the shared 15s per-call transport cap.
  assert.ok(google.fetchTimeouts.length > 0);
  for (const ms of google.fetchTimeouts) {
    assert.equal(Number.isInteger(ms), true, `history RPC timeoutMs must be an integer, got ${ms}`);
    assert.ok(ms >= 1 && ms <= 15000, `history RPC timeoutMs ${ms} exceeds the 15s native-unary cap`);
  }

  // 8. Gateway mode: no private Google account access at all, only admin guidance.
  const checkedBeforeGateway = google.checked;
  const credentialsBeforeGateway = credentialCalls;
  featureSettings.setConnectionMode('gateway');
  const gwCheck = await uiCall({ action: 'check_history' });
  assert.equal(gwCheck.isError, true);
  assert.match(gwCheck.content[0].text, /GATEWAY_MODE_ACTIVE/);
  assert.match(gwCheck.content[0].text, /Admin Panel/);
  assert.equal(google.checked, checkedBeforeGateway, 'Gateway mode must not query a private Google account');
  assert.equal(credentialCalls, credentialsBeforeGateway, 'Gateway mode must not even load Direct OAuth credentials');
  assert.equal(gwCheck.structuredContent.history.checked, false);

  // 9. Signed-out Direct mode refuses history actions without touching Google.
  featureSettings.setConnectionMode('direct');
  signedIn = false;
  const signedOutCheck = await uiCall({ action: 'check_history' });
  assert.equal(signedOutCheck.isError, true);
  assert.match(signedOutCheck.content[0].text, /MCP_AUTH_REQUIRED/);
  assert.equal(google.checked, checkedBeforeGateway);

  // 10. check_privacy checks both History and Memory together; set_memory writes field 78 with confirmation & read-back.
  signedIn = true;
  epoch = 8;
  google.current = true;
  memoryCurrent = true;
  advance(31_000);
  const privRes = await uiCall({ action: 'check_privacy' });
  assert.equal(privRes.isError, undefined);
  assert.equal(privRes.structuredContent.history.enabled, true);
  assert.equal(privRes.structuredContent.memory.enabled, true);
  assert.equal(privRes.structuredContent.notice, undefined, 'silent check_privacy must not pop a top banner');
  const srvId = privRes.structuredContent.serverInstanceId;

  const badMemNoConfirm = await uiCall({ action: 'set_memory', enabled: false, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(badMemNoConfirm.isError, true);
  assert.match(badMemNoConfirm.content[0].text, /INVALID_MEMORY_CONFIRMATION/);

  const badMemTurnOn = await uiCall({ action: 'set_memory', enabled: true, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(badMemTurnOn.isError, true);
  assert.match(badMemTurnOn.content[0].text, /INVALID_MEMORY_SETTING/);

  const badMemNoServerId = await uiCall({ action: 'set_memory', enabled: false, confirmed: true, expected_account_epoch: 8 });
  assert.equal(badMemNoServerId.isError, true);
  assert.match(badMemNoServerId.content[0].text, /INVALID_MEMORY_CONFIRMATION/);

  const memOff = await uiCall({ action: 'set_memory', enabled: false, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(memOff.isError, undefined, memOff.content?.[0]?.text);
  assert.equal(memOff.structuredContent.memory.enabled, false);
  assert.deepEqual(memoryWrites, [false]);
  assert.equal(memoryChecked, 2);

  // 11. set_history supports confirmed ON & OFF with epoch/serverInstanceId guards and read-back verification.
  const badHistNoConfirm = await uiCall({ action: 'set_history', enabled: false, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(badHistNoConfirm.isError, true);
  assert.match(badHistNoConfirm.content[0].text, /INVALID_HISTORY_CONFIRMATION/);

  const badHistWrongEpoch = await uiCall({ action: 'set_history', enabled: false, confirmed: true, expected_account_epoch: 7, expected_server_instance_id: srvId });
  assert.equal(badHistWrongEpoch.isError, true);
  assert.match(badHistWrongEpoch.content[0].text, /OAUTH_ACCOUNT_CHANGED/);

  const badHistWrongSrv = await uiCall({ action: 'set_history', enabled: false, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: 'wrong-srv' });
  assert.equal(badHistWrongSrv.isError, true);
  assert.match(badHistWrongSrv.content[0].text, /OAUTH_ACCOUNT_CHANGED/);
  assert.deepEqual(google.writes, []);

  const histOff = await uiCall({ action: 'set_history', enabled: false, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(histOff.isError, undefined, histOff.content?.[0]?.text);
  assert.equal(histOff.structuredContent.history.enabled, false);
  assert.deepEqual(google.writes, [false]);

  const histOn = await uiCall({ action: 'set_history', enabled: true, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(histOn.isError, undefined, histOn.content?.[0]?.text);
  assert.equal(histOn.structuredContent.history.enabled, true);
  assert.deepEqual(google.writes, [false, true]);

  // Read-back mismatch fails closed with HISTORY_UPDATE_UNCONFIRMED.
  google.ignoreWrite = true;
  const histMismatch = await uiCall({ action: 'set_history', enabled: false, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(histMismatch.isError, true);
  assert.match(histMismatch.content[0].text, /HISTORY_UPDATE_UNCONFIRMED/);
  google.ignoreWrite = false;

  // Model-callable tools never expose memory either.
  const statusAfterMem = await handlers.callTool('gemini_account', { action: 'status' });
  assert.equal(Object.hasOwn(statusAfterMem.structuredContent, 'memory'), false);
});

test('MCP App UI hides warning cards in Gateway mode and auto-detects History/Memory in Direct OAuth mode', async (t) => {
  const vm = await import('node:vm');
  const html = renderAccountAppHtml();

  // 1. Trilingual copy for History OFF, Memory ON, History toggle confirmations, and incomplete-check warning cards.
  for (const key of [
    'historyOffTitle',
    'historyOffWarning',
    'historyRowLabel',
    'historyTurnOnBtn',
    'historyTurnOffBtn',
    'historyConfirmTurnOn',
    'historyConfirmTurnOff',
    'historyConfirmOnDesc',
    'historyConfirmOffDesc',
    'privacyRecheckBtn',
    'memoryOnTitle',
    'memoryOnWarning',
    'memoryTurnOffBtn',
    'historyOpenActivityBtn',
    'privacyCheckIncompleteTitle',
    'privacyCheckIncompleteBody',
  ]) {
    const entry = ACCOUNT_APP_I18N[key];
    assert.ok(entry, `missing i18n key ${key}`);
    for (const loc of ACCOUNT_APP_LOCALES) {
      assert.ok(entry[loc] && entry[loc].trim().length > 0, `${key}.${loc} must be present`);
      assert.doesNotMatch(entry[loc], /\{/, `${key}.${loc} must not contain stray placeholders`);
    }
  }
  for (const loc of ACCOUNT_APP_LOCALES) {
    assert.match(ACCOUNT_APP_I18N.historyOffWarning[loc], /Auto/, `OFF warning must mention Auto (${loc})`);
  }
  assert.ok(html.includes('https://myactivity.google.com/product/gemini'));
  assert.doesNotMatch(html, /localStorage/);
  assert.doesNotMatch(html, /innerHTML/);

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'account-app HTML must contain inline script');

  const createHarness = () => {
    class FakeNode {
      constructor(tag) {
        this.tagName = tag.toUpperCase();
        this.attrs = new Map();
        this.children = [];
        this.listeners = new Map();
        this.parentNode = null;
        this.style = { setProperty() {} };
        this.value = '';
        this.className = '';
        this.disabled = false;
        this.checked = false;
        this.open = false;
        this.selected = false;
      }
      set textContent(v) { this.children = v ? [{ nodeType: 3, textContent: String(v) }] : []; }
      get textContent() { return this.children.map((c) => c.textContent || '').join(''); }
      setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'open') this.open = true; }
      getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
      addEventListener(ev, fn) {
        const list = this.listeners.get(ev) || [];
        list.push(fn);
        this.listeners.set(ev, list);
      }
      async trigger(ev, eventObj = {}) {
        for (const fn of this.listeners.get(ev) || []) await fn({ target: this, preventDefault() {}, ...eventObj });
      }
      appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
      focus() {}
      getBoundingClientRect() { return { width: 420, height: 300 }; }
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            if (!(c instanceof FakeNode)) continue;
            const roleMatch = sel.match(/^\[data-role="([^"]+)"\]$/);
            if (roleMatch && c.getAttribute('data-role') === roleMatch[1]) out.push(c);
            else if (c.tagName.toLowerCase() === sel.toLowerCase()) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      }
    }
    const rootEl = new FakeNode('div');
    const bodyEl = new FakeNode('body');
    bodyEl.scrollHeight = 300;
    bodyEl.appendChild(rootEl);
    const doc = {
      documentElement: new FakeNode('html'),
      body: bodyEl,
      activeElement: null,
      getElementById: (id) => (id === 'root' ? rootEl : null),
      createElement: (tag) => new FakeNode(tag),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
    };
    const windowListeners = new Map();
    const posted = [];
    let toolHandler = null;
    const dispatchMessage = (data) => {
      for (const fn of windowListeners.get('message') || []) fn({ source: parentObj, origin: 'https://host.local', data });
    };
    const parentObj = {
      postMessage(payload) {
        posted.push(payload);
        if (payload.method === 'ui/initialize') {
          queueMicrotask(() => dispatchMessage({ jsonrpc: '2.0', id: payload.id, result: { hostContext: {} } }));
        } else if (payload.method === 'ui/open-link') {
          queueMicrotask(() => dispatchMessage({ jsonrpc: '2.0', id: payload.id, result: {} }));
        } else if (payload.method === 'tools/call' && toolHandler) {
          Promise.resolve(toolHandler(payload.params)).then((result) => {
            dispatchMessage({ jsonrpc: '2.0', id: payload.id, result });
          });
        }
      },
    };
    const ctx = {
      document: doc,
      window: {
        parent: parentObj,
        addEventListener(ev, fn) {
          const list = windowListeners.get(ev) || [];
          list.push(fn);
          windowListeners.set(ev, list);
        },
      },
      navigator: {},
      URL,
      setTimeout,
      clearTimeout,
      crypto: globalThis.crypto,
    };
    vm.runInNewContext(scriptMatch[1], ctx);
    return {
      rootEl,
      posted,
      setToolHandler: (fn) => { toolHandler = fn; },
      sendNotification: (method, params) => dispatchMessage({ jsonrpc: '2.0', method, params }),
      toolCalls: () => posted.filter((p) => p.method === 'tools/call').map((p) => JSON.parse(JSON.stringify(p.params))),
      teardown: () => { for (const fn of windowListeners.get('pagehide') || []) fn(); },
    };
  };
  const flush = () => new Promise((r) => setTimeout(r, 25));

  const SIGNED_IN_UNCHECKED = {
    connectionMode: 'direct',
    signedIn: true,
    accountEpoch: 7,
    serverInstanceId: 'srv-1',
    accountEmail: 'u@example.com',
    termsAccepted: true,
    tierLabel: 'AI Pro',
    subscriptionTier: 'pro',
    tierConfirmed: true,
    eligibleModels: ['gemini-neon'],
    quotaIncluded: false,
    quotaRows: [],
    history: { checked: false, enabled: null, checkedAt: null },
    memory: { checked: false, enabled: null, checkedAt: null },
  };

  // 2. Direct OAuth auto-detects History + Memory on signed-in load; History ON + Memory OFF shows clean UI (zero warning cards).
  const hClean = createHarness();
  t.after(() => hClean.teardown());
  hClean.setToolHandler((params) => {
    if (params.arguments?.action === 'check_privacy') {
      return {
        structuredContent: {
          ...SIGNED_IN_UNCHECKED,
          history: { checked: true, enabled: true, checkedAt: '2026-12-13T20:00:00Z' },
          memory: { checked: true, enabled: false, checkedAt: '2026-12-13T20:00:00Z' },
        },
      };
    }
    return { structuredContent: SIGNED_IN_UNCHECKED };
  });
  hClean.sendNotification('ui/notifications/tool-result', { structuredContent: SIGNED_IN_UNCHECKED });
  await flush();
  await flush();
  assert.equal(hClean.toolCalls().filter((c) => c.arguments?.action === 'check_privacy').length, 1, 'signed-in Direct OAuth must auto-check History + Memory once');
  assert.equal(hClean.rootEl.querySelector('[data-role="history-off-card"]'), null, 'no History warning when History is ON');
  assert.equal(hClean.rootEl.querySelector('[data-role="memory-on-card"]'), null, 'no Memory warning when Memory is OFF');
  assert.equal(hClean.rootEl.querySelector('[data-role="privacy-card"]'), null);

  // 3. History OFF + Memory ON auto-detects and renders both warning cards; 1-click Turn off Memory + 2-step confirmed History ON/OFF work cleanly.
  const hWarn = createHarness();
  t.after(() => hWarn.teardown());
  let currentMem = { checked: true, enabled: true, checkedAt: '2026-12-13T20:05:00Z' };
  let currentHist = { checked: true, enabled: false, checkedAt: '2026-12-13T20:05:00Z' };
  hWarn.setToolHandler((params) => {
    if (params.arguments?.action === 'check_privacy') {
      return { structuredContent: { ...SIGNED_IN_UNCHECKED, history: currentHist, memory: currentMem } };
    }
    if (params.arguments?.action === 'set_memory' && params.arguments?.enabled === false && params.arguments?.confirmed === true) {
      currentMem = { checked: true, enabled: false, checkedAt: '2026-12-13T20:06:00Z' };
      return { structuredContent: { ...SIGNED_IN_UNCHECKED, history: currentHist, memory: currentMem, notice: 'Memory OFF', noticeKind: 'ok' } };
    }
    if (params.arguments?.action === 'set_history' && typeof params.arguments?.enabled === 'boolean' && params.arguments?.confirmed === true) {
      currentHist = { checked: true, enabled: params.arguments.enabled, checkedAt: '2026-12-13T20:07:00Z' };
      return { structuredContent: { ...SIGNED_IN_UNCHECKED, history: currentHist, memory: currentMem, notice: 'History updated', noticeKind: 'ok' } };
    }
    return { structuredContent: { ...SIGNED_IN_UNCHECKED, history: currentHist, memory: currentMem } };
  });
  hWarn.sendNotification('ui/notifications/tool-result', { structuredContent: SIGNED_IN_UNCHECKED });
  await flush();
  await flush();
  assert.ok(hWarn.rootEl.querySelector('[data-role="history-off-card"]'), 'History OFF must render warning card');
  assert.match(hWarn.rootEl.querySelector('[data-role="history-off-warning"]')?.textContent || '', /forces Auto model selection/);
  assert.ok(hWarn.rootEl.querySelector('[data-role="memory-on-card"]'), 'Memory ON must render warning card');
  assert.ok(hWarn.rootEl.querySelector('[data-role="history-turn-on-btn"]'), 'History OFF card must offer confirmed Turn on button');
  assert.ok(hWarn.rootEl.querySelector('[data-role="account-history-row"]'), 'Account card must show compact History status & toggle row');

  // Official Google Activity page opens through ui/open-link with the fixed URL only.
  await hWarn.rootEl.querySelector('[data-role="history-activity-btn"]').trigger('click');
  await flush();
  const openCalls = hWarn.posted.filter((p) => p.method === 'ui/open-link').map((p) => JSON.parse(JSON.stringify(p.params)));
  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0].url, 'https://myactivity.google.com/product/gemini');

  // 1-click Turn off Memory sends confirmed set_memory with account epoch + serverInstanceId, then hides the Memory warning card.
  await hWarn.rootEl.querySelector('[data-role="memory-turn-off-btn"]').trigger('click');
  await flush();
  assert.deepEqual(hWarn.toolCalls().at(-1), {
    name: 'gemini_account_ui_action',
    arguments: {
      action: 'set_memory',
      enabled: false,
      confirmed: true,
      expected_account_epoch: 7,
      expected_server_instance_id: 'srv-1',
    },
  });
  assert.equal(hWarn.rootEl.querySelector('[data-role="memory-on-card"]'), null, 'Memory warning card disappears once Memory is OFF');

  // 2-step Turn on History from history-off-card: 1st click shows confirmation + cancel without calling RPC; Cancel clears; 2nd click sends confirmed set_history.
  const callsBeforeHistOn = hWarn.toolCalls().length;
  await hWarn.rootEl.querySelector('[data-role="history-turn-on-btn"]').trigger('click');
  await flush();
  assert.equal(hWarn.toolCalls().length, callsBeforeHistOn, 'first click on Turn on History must only arm confirmation');
  assert.ok(hWarn.rootEl.querySelector('[data-role="history-off-confirm-note"]'));
  await hWarn.rootEl.querySelector('[data-role="history-off-cancel-btn"]').trigger('click');
  await flush();
  assert.equal(hWarn.rootEl.querySelector('[data-role="history-off-confirm-note"]'), null);
  assert.equal(hWarn.toolCalls().length, callsBeforeHistOn, 'Cancel must send zero RPCs');

  await hWarn.rootEl.querySelector('[data-role="history-turn-on-btn"]').trigger('click');
  await flush();
  await hWarn.rootEl.querySelector('[data-role="history-turn-on-btn"]').trigger('click');
  await flush();
  assert.deepEqual(hWarn.toolCalls().at(-1), {
    name: 'gemini_account_ui_action',
    arguments: {
      action: 'set_history',
      enabled: true,
      confirmed: true,
      expected_account_epoch: 7,
      expected_server_instance_id: 'srv-1',
    },
  });
  assert.equal(hWarn.rootEl.querySelector('[data-role="history-off-card"]'), null, 'History OFF card disappears once History is ON');

  // 2-step Turn off History from compact Account card row.
  const callsBeforeHistOff = hWarn.toolCalls().length;
  await hWarn.rootEl.querySelector('[data-role="account-history-toggle-btn"]').trigger('click');
  await flush();
  assert.equal(hWarn.toolCalls().length, callsBeforeHistOff, 'first click on Account card Turn off History must only arm confirmation');
  assert.ok(hWarn.rootEl.querySelector('[data-role="account-history-confirm-note"]'));
  await hWarn.rootEl.querySelector('[data-role="account-history-toggle-btn"]').trigger('click');
  await flush();
  assert.deepEqual(hWarn.toolCalls().at(-1), {
    name: 'gemini_account_ui_action',
    arguments: {
      action: 'set_history',
      enabled: false,
      confirmed: true,
      expected_account_epoch: 7,
      expected_server_instance_id: 'srv-1',
    },
  });
  assert.ok(hWarn.rootEl.querySelector('[data-role="history-off-card"]'), 'History OFF warning reappears after turning History OFF');

  // 4. Gateway mode: ZERO privacy/history/memory warning cards and ZERO privacy RPC calls.
  const gwHarness = createHarness();
  t.after(() => gwHarness.teardown());
  gwHarness.setToolHandler(() => ({
    structuredContent: {
      connectionMode: 'gateway',
      signedIn: false,
      gateway: { configured: true, url: 'http://127.0.0.1:18989', connected: true, models: ['gemini-neon'] },
      history: { checked: false, enabled: null, checkedAt: null },
      memory: { checked: false, enabled: null, checkedAt: null },
    },
  }));
  gwHarness.sendNotification('ui/notifications/tool-result', {
    structuredContent: {
      connectionMode: 'gateway',
      signedIn: false,
      accountEpoch: 0,
      gateway: { configured: true, url: 'http://127.0.0.1:18989', connected: true, models: ['gemini-neon'] },
      history: { checked: false, enabled: null, checkedAt: null },
      memory: { checked: false, enabled: null, checkedAt: null },
    },
  });
  await flush();
  assert.equal(gwHarness.rootEl.querySelector('[data-role="privacy-card"]'), null, 'Gateway mode must not show a privacy/history card');
  assert.equal(gwHarness.rootEl.querySelector('[data-role="history-off-card"]'), null);
  assert.equal(gwHarness.rootEl.querySelector('[data-role="memory-on-card"]'), null);
  assert.equal(gwHarness.rootEl.querySelector('[data-role="account-history-row"]'), null);
  assert.equal(gwHarness.rootEl.querySelector('[data-role="history-notice"]'), null);
  assert.equal(gwHarness.toolCalls().filter((c) => ['check_history', 'check_privacy', 'set_history', 'set_memory'].includes(c.arguments?.action)).length, 0);

  // 5. Signed-out Direct mode renders clean sign-in UI with no warning cards and no privacy RPC calls.
  const outHarness = createHarness();
  t.after(() => outHarness.teardown());
  outHarness.setToolHandler(() => ({ structuredContent: { connectionMode: 'direct', signedIn: false, history: { checked: false, enabled: null, checkedAt: null }, memory: { checked: false, enabled: null, checkedAt: null } } }));
  outHarness.sendNotification('ui/notifications/tool-result', {
    structuredContent: { connectionMode: 'direct', signedIn: false, accountEpoch: 0, history: { checked: false, enabled: null, checkedAt: null }, memory: { checked: false, enabled: null, checkedAt: null } },
  });
  await flush();
  assert.equal(outHarness.rootEl.querySelector('[data-role="history-off-card"]'), null);
  assert.equal(outHarness.rootEl.querySelector('[data-role="memory-on-card"]'), null);
  assert.equal(outHarness.rootEl.querySelector('[data-role="account-history-row"]'), null);
  assert.equal(outHarness.toolCalls().filter((c) => ['check_history', 'check_privacy', 'set_history', 'set_memory'].includes(c.arguments?.action)).length, 0);

  // 6. Partial auto check_privacy failure surfaces a compact incomplete-check card with Recheck, which clears once verified.
  const partialHarness = createHarness();
  t.after(() => partialHarness.teardown());
  let partialAttempt = 0;
  partialHarness.setToolHandler((params) => {
    if (params.arguments?.action === 'check_privacy') {
      partialAttempt++;
      if (partialAttempt === 1) {
        return {
          structuredContent: {
            connectionMode: 'direct',
            signedIn: true,
            serverInstanceId: 'srv-partial',
            accountEpoch: 5,
            history: { checked: true, enabled: true, checkedAt: '2026-04-18T00:00:00Z' },
            memory: { checked: false, enabled: null, checkedAt: null },
          },
        };
      }
      return {
        structuredContent: {
          connectionMode: 'direct',
          signedIn: true,
          serverInstanceId: 'srv-partial',
          accountEpoch: 5,
          history: { checked: true, enabled: true, checkedAt: '2026-04-18T00:00:01Z' },
          memory: { checked: true, enabled: false, checkedAt: '2026-04-18T00:00:01Z' },
        },
      };
    }
    return { structuredContent: { connectionMode: 'direct', signedIn: true, serverInstanceId: 'srv-partial', accountEpoch: 5 } };
  });
  partialHarness.sendNotification('ui/notifications/tool-result', {
    structuredContent: {
      connectionMode: 'direct',
      signedIn: true,
      serverInstanceId: 'srv-partial',
      accountEpoch: 5,
      history: { checked: false, enabled: null, checkedAt: null },
      memory: { checked: false, enabled: null, checkedAt: null },
    },
  });
  await flush();
  const incompleteCard = partialHarness.rootEl.querySelector('[data-role="privacy-incomplete-card"]');
  assert.ok(incompleteCard, 'partial check_privacy failure must surface a visible retry card');
  const recheckBtn = incompleteCard.querySelector('[data-role="privacy-recheck-btn"]');
  assert.ok(recheckBtn, 'incomplete-check card must offer a Recheck button');
  await recheckBtn.trigger('click');
  await flush();
  assert.equal(partialAttempt, 2);
  assert.equal(partialHarness.rootEl.querySelector('[data-role="privacy-incomplete-card"]'), null, 'successful Recheck must clear the incomplete-check card');
});
