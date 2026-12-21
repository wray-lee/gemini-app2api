import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { lengthDelimited as m, varintField as v } from '../../native-wire/protobuf.mjs';
import { frameGrpcMessage } from '../../native-wire/robin-current.mjs';
import { StateStore } from '../../src/gateway/state.mjs';
import { Accounts } from '../../src/gateway/accounts.mjs';
import { createGateway } from '../../src/gateway/app.mjs';

export const tmpDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

export const bufSink = () => {
  let out = '';
  const stream = new Writable({ write(c, _e, cb) { out += c.toString('utf8'); cb(); } });
  return { stream, text: () => out };
};

export const fakeH2Connect = (handler) => () => {
  const client = new EventEmitter();
  client.destroy = () => {};
  client.request = (headers) => {
    const req = new EventEmitter();
    req.rstCode = 0;
    req.close = () => {};
    const chunks = [];
    req.on('data', () => {});
    req.write = (c) => chunks.push(Buffer.from(c));
    req.end = (c) => {
      if (c) chunks.push(Buffer.from(c));
      const body = Buffer.concat(chunks);
      queueMicrotask(async () => {
        try {
          const res = await handler({ path: headers[':path'], body });
          if (res.closeEarly) { req.emit('close'); return; }
          req.emit('response', { ':status': String(res.httpStatus ?? 200) });
          if (res.frame) req.emit('data', frameGrpcMessage(res.frame));
          req.emit('trailers', { 'grpc-status': String(res.grpcStatus ?? 0) });
          req.emit('end');
        } catch {
          req.emit('error', new Error('mock h2 error'));
        }
      });
    };
    return req;
  };
  return client;
};

export const encodeListResp = (items, nextToken = null) => Buffer.concat([
  ...items.map(({ id, ts, secretTitle }) => m(1, Buffer.concat([
    m(1, Buffer.from(id)),
    ...(secretTitle ? [m(2, Buffer.from(secretTitle)), m(3, Buffer.from('Secret snippet'))] : []),
    ...(ts !== undefined ? [m(6, v(1, ts))] : []),
  ]))),
  ...(nextToken ? [m(2, Buffer.from(nextToken))] : []),
]);

export const makeFrame1014 = (convId, tok = 'tok1') => ({
  type: 'frame',
  bytes: m(1014, m(1, Buffer.concat([m(1, Buffer.from(convId)), m(2, Buffer.from(tok))]))),
});

export const makeFrame1003 = (text, convId, { mode = 3, attribution = 'Used 4 Neon High model' } = {}) => ({
  type: 'frame',
  bytes: m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([m(1, Buffer.from('r1')), m(2, m(1, Buffer.from(text)))])),
    m(2, Buffer.concat([m(1, Buffer.from(convId)), m(2, Buffer.from('req1'))])),
    v(9, 1),
    ...(attribution ? [m(30, Buffer.from(attribution))] : []),
    v(41, mode),
    v(42, 2),
  ]))),
});

export function createMcpAuthMock(getEpoch = () => 2, emailPrefix = 'u') {
  return {
    status: () => {
      const epoch = getEpoch();
      return {
        signedIn: true,
        accountEpoch: epoch,
        accountEmail: `${emailPrefix}${emailPrefix === 'u' ? '' : epoch}@example.com`,
        subscriptionTier: 'pro',
        subscriptionRpc: 'GetUserStatus',
        termsAccepted: true,
      };
    },
    getValidCredential: async () => {
      const epoch = getEpoch();
      return {
        access: `tok_human_${epoch}`,
        accountEpoch: epoch,
        subscriptionTier: 'pro',
        subscriptionRpc: 'GetUserStatus',
      };
    },
    ensureAccountEmail: async () => null,
    recordVerifiedSubscription: () => true,
  };
}

export async function createGatewayCleanupHarness(t, {
  prefix = 'gw-conv-cleanup-',
  accountIds = ['acc-0'],
  openTurn,
  listAllConversations,
  clearAllConversations,
} = {}) {
  const dir = tmpDir(t, prefix);
  const store = new StateStore({ directory: dir, adminPassword: 'synthetic-admin-password-only' });
  store.data.profile = { context: 2, enableFst: true, clientId: 'cid', clientSecret: 'sec', scopes: ['s'] };
  accountIds.forEach((id, idx) => {
    store.data.accounts.push({
      id,
      label: `A${idx}`,
      enabled: true,
      status: 'ready',
      refreshToken: `rt${idx}`,
      createdAt: Date.now(),
    });
  });
  store.save();
  const accounts = new Accounts(store, {
    identify: async () => ({ email: 'a0@example.invalid', subject: 's0' }),
    refresh: async (_cfg, rt) => ({ accessToken: `tok-${rt}`, expiresInSeconds: 3600 }),
    quotaFetch: async () => ({ payload: Buffer.alloc(0), observedAt: new Date().toISOString() }),
    subscriptionFetch: async () => ({ payload: Buffer.alloc(0), observedAt: new Date().toISOString() }),
  });
  const app = createGateway({
    store,
    accounts,
    openTurn,
    listAllConversations,
    clearAllConversations,
  });
  t.after(() => app.close());
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const apiKey = store.createKey('k1').key;
  const loginRes = await fetch(`${base}/admin/api/login`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'synthetic-admin-password-only' }),
  });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const { csrf } = await loginRes.json();
  const admin = (p, method = 'GET', body, withCsrf = true) => fetch(`${base}/admin/api/${p}`, {
    method,
    headers: {
      Cookie: cookie,
      Origin: base,
      ...(withCsrf ? { 'X-CSRF-Token': csrf } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const chat = (body = { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }) =>
    fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  return { store, accounts, app, base, apiKey, cookie, csrf, admin, chat };
}

export class TestPiStream {
  constructor() {
    this.events = [];
    this.ended = false;
    this._waiters = [];
    this._res = new Promise((r) => { this._resolve = r; });
  }
  push(ev) {
    if (this.ended) return;
    this.events.push(ev);
    if (ev.type === 'done') this._resolve(ev.message);
    if (ev.type === 'error') this._resolve(ev.error);
    this._waiters.shift()?.({ value: ev, done: false });
  }
  end() {
    if (this.ended) return;
    this.ended = true;
    while (this._waiters.length) this._waiters.shift()({ value: undefined, done: true });
  }
  result() { return this._res; }
  async *[Symbol.asyncIterator]() {
    let i = 0;
    while (true) {
      if (i < this.events.length) { yield this.events[i++]; continue; }
      if (this.ended) return;
      const n = await new Promise((r) => this._waiters.push(r));
      if (n.done) return;
      yield n.value;
      i++;
    }
  }
}
