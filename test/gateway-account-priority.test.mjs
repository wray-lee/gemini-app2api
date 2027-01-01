import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DEFAULT_ACCOUNT_PRIORITY,
  MAX_ACCOUNT_PRIORITY,
  MIN_ACCOUNT_PRIORITY,
  normalizeAccountPriority,
} from '../src/gateway/routing-policy.mjs';
import { AccountPool } from '../src/gateway/pool.mjs';
import { fixture } from './gateway-fixture.mjs';

const chat = (model = 'gemini-helium') => ({
  model,
  messages: [{ role: 'user', content: 'Synthetic priority check' }],
});

const officialQuota = (usedPercent) => ({
  source: 'official',
  provider: 'google-robin',
  status: 'ok',
  updatedAt: new Date().toISOString(),
  usageRows: [
    {
      label: 'Current usage',
      providerPercent: usedPercent,
      percentMeaning: 'used',
      timestampMeaning: 'window_refresh',
      providerTimestamp: new Date(Date.now() + 3600_000).toISOString(),
    },
  ],
});

const officialSub = (tier) => ({
  source: 'official',
  rpc: 'GetUserStatus',
  status: 'ok',
  tier,
  updatedAt: new Date().toISOString(),
});

test('normalizeAccountPriority validates signed integers in [-100, 100] and fails closed on bad values', () => {
  assert.equal(MIN_ACCOUNT_PRIORITY, -100);
  assert.equal(MAX_ACCOUNT_PRIORITY, 100);
  assert.equal(DEFAULT_ACCOUNT_PRIORITY, 0);
  assert.equal(normalizeAccountPriority(undefined), 0);
  assert.equal(normalizeAccountPriority(-0), 0);
  assert.equal(Object.is(normalizeAccountPriority(-0), 0), true);
  assert.equal(normalizeAccountPriority(-100), -100);
  assert.equal(normalizeAccountPriority(100), 100);
  assert.equal(normalizeAccountPriority(null, { allowNull: true }), 0);
  assert.throws(() => normalizeAccountPriority(null), { code: 'INVALID_ACCOUNT_PRIORITY', status: 400 });
  for (const bad of [-101, 101, 1.5, -0.5, NaN, Infinity, -Infinity, '10', '0', true, false, {}, []]) {
    assert.throws(() => normalizeAccountPriority(bad), { code: 'INVALID_ACCOUNT_PRIORITY', status: 400 });
  }
});

test('PATCH /admin/api/accounts/:id validates priority atomically, persists across reload, and rejects corrupted disk priority', async (t) => {
  const f = await fixture({ accountCount: 2 });
  t.after(f.close);

  // Default priority is 0 and omitted from disk.
  let list = (await (await f.admin('accounts')).json()).accounts;
  assert.equal(list[0].priority, 0);
  assert.equal(Object.hasOwn(f.store.data.accounts[0], 'priority'), false);

  // Invalid priority rejects atomically without applying sibling fields.
  const badRes = await f.admin('accounts/acc-0', {
    method: 'PATCH',
    body: { enabled: false, priority: 101 },
  });
  assert.equal(badRes.status, 400);
  assert.equal((await badRes.json()).error.code, 'INVALID_ACCOUNT_PRIORITY');
  assert.equal(f.store.data.accounts[0].enabled, true);
  assert.equal(Object.hasOwn(f.store.data.accounts[0], 'priority'), false);

  // Non-integer / string priority also rejected.
  for (const bad of ['10', 1.5, -101, true]) {
    const r = await f.admin('accounts/acc-0', { method: 'PATCH', body: { priority: bad } });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.code, 'INVALID_ACCOUNT_PRIORITY');
  }

  // Valid priority persists to disk and survives store reload.
  let okRes = await f.admin('accounts/acc-0', { method: 'PATCH', body: { priority: 15 } });
  assert.equal(okRes.status, 200);
  okRes = await f.admin('accounts/acc-1', { method: 'PATCH', body: { priority: -10 } });
  assert.equal(okRes.status, 200);
  f.store.reload();
  list = (await (await f.admin('accounts')).json()).accounts;
  assert.equal(list.find((a) => a.id === 'acc-0').priority, 15);
  assert.equal(list.find((a) => a.id === 'acc-1').priority, -10);

  // Setting priority to null resets to 0 and cleans the disk property.
  okRes = await f.admin('accounts/acc-0', { method: 'PATCH', body: { priority: null } });
  assert.equal(okRes.status, 200);
  assert.equal(Object.hasOwn(f.store.data.accounts[0], 'priority'), false);
  f.store.reload();
  assert.equal(f.app.accounts.list().find((a) => a.id === 'acc-0').priority, 0);

  // Save failure rolls back in-memory mutation when stateCommitted is not set.
  const origSave = f.store.save.bind(f.store);
  f.store.save = () => { throw new Error('simulated disk full'); };
  try {
    assert.throws(() => f.app.accounts.update('acc-0', { priority: 42, enabled: false }), /simulated disk full/);
    assert.equal(f.store.data.accounts[0].enabled, true);
    assert.equal(Object.hasOwn(f.store.data.accounts[0], 'priority'), false);
  } finally {
    f.store.save = origSave;
  }

  // Corrupted priority on disk fails closed with INVALID_STATE.
  const raw = JSON.parse(fs.readFileSync(f.store.file, 'utf8'));
  raw.accounts[0].priority = 'high';
  fs.writeFileSync(f.store.file, JSON.stringify(raw), { mode: 0o600 });
  assert.throws(() => f.store.reload(), { code: 'INVALID_STATE', status: 503 });
});

test('highest priority band wins over tier conservation and official quota top-band while equal priorities round-robin', async () => {
  const accountsList = [
    { id: 'acc-free-normal', enabled: true, status: 'ready', priority: 0, subscription: officialSub('free'), quota: officialQuota(5) },
    { id: 'acc-pro-high-a', enabled: true, status: 'ready', priority: 10, subscription: officialSub('pro'), quota: officialQuota(80) },
    { id: 'acc-pro-high-b', enabled: true, status: 'ready', priority: 10, subscription: officialSub('pro'), quota: officialQuota(82) },
    { id: 'acc-pro-backup', enabled: true, status: 'ready', priority: -10, subscription: officialSub('pro'), quota: officialQuota(1) },
  ];
  const pool = new AccountPool({ list: () => accountsList });

  // For gemini-auto (normally prefers Free over Pro), priority +10 Pro accounts win and round-robin within their band.
  const picked = [];
  for (let i = 0; i < 4; i++) {
    const res = await pool.run({ owner: 'k1', sessionId: `s-${i}`, model: 'gemini-auto' }, async (id) => id);
    picked.push(res.accountId);
  }
  assert.deepEqual(picked, ['acc-pro-high-a', 'acc-pro-high-b', 'acc-pro-high-a', 'acc-pro-high-b']);

  // When both +10 accounts are saturated (inFlight === 2), traffic falls through to 0 before -10.
  pool.stats('acc-pro-high-a').inFlight = 2;
  pool.stats('acc-pro-high-b').inFlight = 2;
  const fallbackNormal = await pool.run({ owner: 'k1', sessionId: 's-sat-1', model: 'gemini-auto' }, async (id) => id);
  assert.equal(fallbackNormal.accountId, 'acc-free-normal');

  // When 0 is also saturated, traffic falls through to -10 backup.
  pool.stats('acc-free-normal').inFlight = 2;
  const fallbackBackup = await pool.run({ owner: 'k1', sessionId: 's-sat-2', model: 'gemini-auto' }, async (id) => id);
  assert.equal(fallbackBackup.accountId, 'acc-pro-backup');
});

test('active sticky sessions retain their assigned lower-priority account while new sessions pick highest priority', async () => {
  const accountsList = [
    { id: 'acc-primary', enabled: true, status: 'ready', priority: 10 },
    { id: 'acc-backup', enabled: true, status: 'ready', priority: -10 },
  ];
  const pool = new AccountPool({ list: () => accountsList });

  // Primary saturated -> session binds to backup.
  pool.stats('acc-primary').inFlight = 2;
  const turn1 = await pool.run({ owner: 'k1', sessionId: 'sticky-1', model: 'gemini-helium' }, async (id) => id);
  assert.equal(turn1.accountId, 'acc-backup');

  // Primary becomes free -> existing sticky session stays on backup, new session uses primary.
  pool.stats('acc-primary').inFlight = 0;
  const turn2 = await pool.run({ owner: 'k1', sessionId: 'sticky-1', model: 'gemini-helium' }, async (id) => id);
  assert.equal(turn2.accountId, 'acc-backup');
  const fresh = await pool.run({ owner: 'k1', sessionId: 'fresh-1', model: 'gemini-helium' }, async (id) => id);
  assert.equal(fresh.accountId, 'acc-primary');
});

test('pre-output failover traverses priority bands in descending order (+10 -> 0 -> -10)', async (t) => {
  const f = await fixture({
    accountCount: 3,
    allowQuotaFailover: true,
    turns: [
      Object.assign(Error('quota on primary'), { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429 }),
      Object.assign(Error('quota on normal'), { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429 }),
      'Backup served',
    ],
  });
  t.after(f.close);

  // Assign distinct priorities out of list order: acc-2 (+10), acc-0 (0), acc-1 (-10).
  await f.admin('accounts/acc-2', { method: 'PATCH', body: { priority: 10 } });
  await f.admin('accounts/acc-1', { method: 'PATCH', body: { priority: -10 } });

  const attempted = [];
  const origToken = f.app.accounts.getValidAccessToken.bind(f.app.accounts);
  f.app.accounts.getValidAccessToken = async (id) => {
    attempted.push(id);
    return origToken(id);
  };

  const res = await f.api('/v1/chat/completions', { method: 'POST', body: chat('gemini-helium') });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.choices[0].message.content, 'Backup served');
  assert.deepEqual(attempted, ['acc-2', 'acc-0', 'acc-1']);
});

test('hard deployment and per-key allowlists override high priority (excluded +100 account is never used)', async (t) => {
  const f = await fixture({ accountCount: 3, routingAccountIds: ['acc-0', 'acc-1'] });
  t.after(f.close);

  // acc-2 has +100 but is excluded by deployment allowlist; acc-0 has +50; acc-1 has -10.
  await f.admin('accounts/acc-2', { method: 'PATCH', body: { priority: 100 } });
  await f.admin('accounts/acc-0', { method: 'PATCH', body: { priority: 50 } });
  await f.admin('accounts/acc-1', { method: 'PATCH', body: { priority: -10 } });

  // Unrestricted key picks acc-0 (+50), never acc-2 (+100).
  let r = await f.api('/v1/chat/completions', { method: 'POST', body: chat('gemini-helium') });
  assert.equal(r.status, 200);
  await r.text();
  assert.equal(f.app.overview().requests[0].accountId, 'acc-0');

  // Key scoped strictly to acc-1 picks acc-1 (-10), never acc-0 (+50) or acc-2 (+100).
  const createdKey = await (await f.admin('keys', {
    method: 'POST',
    body: { label: 'Backup-only key', allowedAccountIds: ['acc-1'] },
  })).json();
  r = await fetch(`${f.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${createdKey.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(chat('gemini-helium')),
  });
  assert.equal(r.status, 200);
  await r.text();
  assert.equal(f.app.overview().requests[0].accountId, 'acc-1');
});
