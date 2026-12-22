import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import vm from 'node:vm';
import { deflateSync } from 'node:zlib';
import { lengthDelimited as m, varintField as v } from '../../native-wire/protobuf.mjs';
import { createAntigravityRoutingManager } from '../../extensions/mcp/antigravity-routing.js';
import { createMcpToolHandlers } from '../../extensions/mcp/tools.js';
import { createMcpServer } from '../../extensions/mcp/server.js';
import { runMcpCli } from '../../extensions/mcp/cli.js';
import { renderAccountAppHtml } from '../../extensions/mcp/account-app.js';

export function makeTinyPng() {
  const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let i = 0; i < 8; i++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
    return n >>> 0;
  });
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type);
    const len = Buffer.alloc(4);
    const crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export const TINY_PNG = makeTinyPng();
export const TINY_PNG_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
export const TINY_GIF = Buffer.from('R0lGODdhAQABAIEAAP8AAAAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw==', 'base64');
export const TINY_GIF_URL = `data:image/gif;base64,${TINY_GIF.toString('base64')}`;

export function createTempDir(t, prefix = 'mcp-ext-test-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function isolatedEnvFor(tmpDir, extra = {}) {
  return {
    HOME: tmpDir,
    GEMINI_HOME: path.join(tmpDir, '.gemini'),
    GEMINI_MCP_HOME: path.join(tmpDir, '.gemini-app2api-mcp'),
    ...extra,
  };
}

export function createIsolatedRoutingManager(tmpDir, extraEnv = {}) {
  const env = isolatedEnvFor(tmpDir, extraEnv);
  return createAntigravityRoutingManager({
    configPath: path.join(env.GEMINI_HOME, 'config', 'config.json'),
    statePath: path.join(env.GEMINI_MCP_HOME, 'antigravity-routing.json'),
    adminSettingsPath: path.join(tmpDir, 'admin_settings.json'),
    env,
  });
}

export function createIsolatedHandlers(t, tmpDir, opts = {}) {
  const env = opts.env ?? isolatedEnvFor(tmpDir);
  const antigravityRoutingManager = opts.antigravityRoutingManager ?? createIsolatedRoutingManager(tmpDir, env);
  const handlers = createMcpToolHandlers({
    ...opts,
    env,
    antigravityRoutingManager,
  });
  t.after(() => handlers.dispose());
  return handlers;
}

export function makeTurnFrame(text, {
  id = 'resp-1',
  mode = 3,
  thinking = 2,
  attribution = 'Used 4 Neon High model',
  search = false,
} = {}) {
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
    m(1, Buffer.concat([str(1, id), m(2, str(1, text)), ...modelExtra])),
    v(9, 1),
    str(30, attribution),
    v(41, mode),
    v(42, thinking),
    ...(search ? [m(8, m(2, Buffer.concat([str(1, 'google'), v(3, 4)])))] : []),
  ];
  return m(1003, m(1, Buffer.concat(inner)));
}

export function makeTurnResponse({ bytes, httpStatus = 200, grpcStatus = 0, grpcMessage } = {}) {
  return {
    cancel() {},
    getSafeStatus: () => ({
      httpStatus,
      grpcStatus,
      ...(grpcMessage !== undefined ? { grpcMessage } : {}),
      ended: true,
    }),
    events: (async function* () {
      if (bytes) yield { type: 'frame', bytes };
      yield { type: 'end', httpStatus, grpcStatus };
    })(),
  };
}

export function makeSyntheticOAuthFetch({
  accessToken = 'initial-flex',
  refreshToken = 'refresh-mcp-1',
  scopedPrefix = 'scoped-token',
} = {}) {
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    const bodyText = String(init?.body ?? '');
    fetchCalls.push({ url: String(url), bodyText });
    if (bodyText.includes('grant_type=authorization_code')) {
      return new Response(
        JSON.stringify({ access_token: accessToken, refresh_token: refreshToken, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (bodyText.includes('grant_type=refresh_token')) {
      return new Response(
        JSON.stringify({ access_token: `${scopedPrefix}-${fetchCalls.length}`, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };
  return { fetchCalls, fetchImpl };
}

export async function initAppServer(toolHandlers, { version = '0.1.17', ui = true } = {}) {
  const server = createMcpServer({ toolHandlers, version });
  const initRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      ...(ui ? { capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } } } : {}),
    },
  });
  return {
    server,
    initRes,
    callUi: (id, args) =>
      server.handleMessage({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'gemini_account_ui_action', arguments: args },
      }),
  };
}

export async function runCli(argv, { env = {}, authManager, antigravityRoutingManager } = {}) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = '';
  let err = '';
  stdout.on('data', (c) => { out += c.toString('utf8'); });
  stderr.on('data', (c) => { err += c.toString('utf8'); });
  const code = await runMcpCli(argv, {
    stdout,
    stderr,
    env,
    ...(authManager ? { authManager } : {}),
    ...(antigravityRoutingManager ? { antigravityRoutingManager } : {}),
  });
  return { code, out, err };
}

export function createAccountAppDomHarness(t, {
  initHostContext = {},
  navigatorLanguage,
  writeTextImpl,
  execCommandImpl,
  openLinkResult = {},
  useFakeClock = false,
  initialNow = 1_000_000,
} = {}) {
  const html = renderAccountAppHtml();
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'account-app HTML must contain inline script');

  let docRef = null;
  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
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
      this.focused = false;
      this.scrollWidth = 400;
      this.scrollHeight = 600;
    }
    _detachChildren() {
      const detach = (node) => {
        if (!node || typeof node !== 'object') return;
        if (docRef && docRef.activeElement === node) docRef.activeElement = null;
        node.parentNode = null;
        if (Array.isArray(node.children)) {
          for (const c of node.children) detach(c);
        }
      };
      for (const c of this.children) detach(c);
    }
    set innerHTML(v) {
      if (v === '') {
        this._detachChildren();
        this.children = [];
      }
    }
    set textContent(v) {
      this._detachChildren();
      this.children = v ? [{ nodeType: 3, textContent: String(v) }] : [];
    }
    get textContent() {
      return this.children.map((c) => (typeof c === 'string' ? c : c.textContent || '')).join('');
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'open') this.open = true;
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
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
      if (child && typeof child === 'object') child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child && typeof child === 'object') child.parentNode = this;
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
    focus() {
      this.focused = true;
      if (docRef) docRef.activeElement = this;
    }
    select() {
      this.selected = true;
    }
    setSelectionRange() {}
    getBoundingClientRect() {
      return { width: 420, height: 300 };
    }
    querySelectorAll(sel) {
      const out = [];
      const attrMatches = [...sel.matchAll(/\[([a-z0-9_-]+)="([^"]+)"\]/gi)];
      const classMatch = sel.match(/^\.([a-z0-9_-]+)$/i);
      const tagOnly = /^[a-z]+$/i.test(sel) ? sel.toUpperCase() : null;
      const matches = (node) => {
        if (tagOnly) return node.tagName === tagOnly;
        if (classMatch) return String(node.className || '').split(/\s+/).includes(classMatch[1]);
        if (attrMatches.length) return attrMatches.every(([, attr, val]) => node.getAttribute(attr) === val);
        return false;
      };
      const walk = (n) => {
        for (const c of n.children || []) {
          if (!(c instanceof FakeNode)) continue;
          if (matches(c)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  let fakeNow = initialNow;
  let nextTimerId = 1;
  const timers = new Map();
  const timerSet = useFakeClock
    ? (fn, ms) => {
        const id = nextTimerId++;
        timers.set(id, { fn, runAt: fakeNow + Math.max(0, Number(ms) || 0) });
        return id;
      }
    : setTimeout;
  const timerClear = useFakeClock ? (id) => { timers.delete(id); } : clearTimeout;
  const flushMicrotasks = () => new Promise((r) => setImmediate(r));
  const advanceTime = async (deltaMs) => {
    fakeNow += deltaMs;
    for (let guard = 0; guard < 20; guard++) {
      const due = [...timers.entries()].filter(([, entry]) => entry.runAt <= fakeNow).sort((a, b) => a[1].runAt - b[1].runAt);
      if (!due.length) break;
      const [id, tObj] = due[0];
      timers.delete(id);
      tObj.fn();
      await flushMicrotasks();
    }
  };

  const docListeners = new Map();
  const winListeners = new Map();
  const rootEl = new FakeNode('div');
  const bodyEl = new FakeNode('body');
  bodyEl.scrollHeight = 300;
  bodyEl.appendChild(rootEl);
  const docEl = new FakeNode('html');
  docEl.lang = 'en';
  let docHidden = false;

  const doc = {
    documentElement: docEl,
    body: bodyEl,
    activeElement: null,
    get hidden() { return docHidden; },
    getElementById: (id) => (id === 'root' ? rootEl : null),
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (txt) => ({ nodeType: 3, textContent: String(txt), children: [] }),
    execCommand: execCommandImpl,
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      docListeners.get(type)?.delete(fn);
    },
  };
  docRef = doc;

  const posted = [];
  let toolHandler = null;
  const dispatchMessage = (data) => {
    for (const fn of winListeners.get('message') || []) {
      fn({ source: parentObj, origin: 'https://host.local', data });
    }
  };
  const parentObj = {
    postMessage(payload) {
      posted.push(payload);
      if (payload.method === 'ui/initialize') {
        queueMicrotask(() => dispatchMessage({ jsonrpc: '2.0', id: payload.id, result: { hostContext: initHostContext } }));
      } else if (payload.method === 'ui/open-link') {
        queueMicrotask(() => dispatchMessage({ jsonrpc: '2.0', id: payload.id, result: openLinkResult }));
      } else if (payload.method === 'tools/call' && toolHandler) {
        Promise.resolve(toolHandler(payload.params)).then((result) => {
          dispatchMessage({ jsonrpc: '2.0', id: payload.id, result });
        });
      }
    },
  };

  const winObj = {
    document: doc,
    parent: parentObj,
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, new Set());
      winListeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) {
      winListeners.get(ev)?.delete(fn);
    },
  };
  Object.defineProperty(winObj, 'localStorage', {
    get() { throw new Error('SecurityError: sandboxed opaque origin'); },
  });

  const nav = {};
  if (navigatorLanguage) {
    nav.language = navigatorLanguage;
    nav.languages = [navigatorLanguage];
  }
  if (writeTextImpl) {
    nav.clipboard = { writeText: writeTextImpl };
  }

  const FakeDate = class extends Date {
    static now() { return fakeNow; }
  };

  const ctx = {
    document: doc,
    window: winObj,
    navigator: nav,
    URL,
    setTimeout: timerSet,
    clearTimeout: timerClear,
    crypto: globalThis.crypto,
    ...(useFakeClock ? { Date: FakeDate, Promise, Map, Set, Object, Array, String, Number, Boolean, Math, Error, Uint32Array } : {}),
  };
  Object.defineProperty(ctx, 'localStorage', {
    get() { throw new Error('SecurityError: sandboxed opaque origin'); },
  });
  vm.runInNewContext(scriptMatch[1], ctx);

  const teardown = () => {
    for (const fn of winListeners.get('pagehide') || []) fn();
    timers.clear();
  };
  t.after(() => {
    for (const fn of winListeners.get('pagehide') || []) fn();
    timers.clear();
  });

  return {
    rootEl,
    docEl,
    posted,
    docListeners,
    winListeners,
    timers,
    setToolHandler: (fn) => { toolHandler = fn; },
    sendNotification: (method, params) => dispatchMessage({ jsonrpc: '2.0', method, params }),
    dispatchMessage,
    toolCalls: () => posted.filter((p) => p.method === 'tools/call').map((p) => JSON.parse(JSON.stringify(p.params))),
    setDocHidden: (hidden) => { docHidden = hidden; },
    getNow: () => fakeNow,
    advanceNow: (ms) => { fakeNow += ms; },
    advanceTime,
    flushMicrotasks,
    teardown,
  };
}
