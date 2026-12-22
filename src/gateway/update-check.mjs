// Public metadata only. Never use an account client, follow redirects or execute a release.
import { readFileSync } from 'node:fs';
import { fetchWithProxy } from './outbound-proxy.mjs';

const packages = Object.freeze({
  gateway: 'gemini-app2api', mcp: 'mcp-gemini-app', cli: 'gemini-app-cli',
  pi: 'pi-gemini-app', opencode: 'opencode-gemini-app', openclaw: 'openclaw-gemini-app',
});
const stable = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/;
const day = 86400000;

export function installedVersion(product) {
  if (!Object.hasOwn(packages, product)) return null;
  for (const path of ['../../package.json', `../../extensions/${product}/package.json`, `../../extensions/${product}/package-meta.json`]) {
    try {
      const meta = JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
      if (meta.name === packages[product] && typeof meta.version === 'string' && stable.test(meta.version)) return meta.version;
    } catch { /* development checkout or packaged extension */ }
  }
  return null;
}

async function latest(product, request) {
  const gateway = product === 'gateway';
  const url = gateway ? 'https://api.github.com/repos/ShawTim/gemini-app2api/releases/latest'
    : `https://registry.npmjs.org/${packages[product]}/latest`;
  const res = await request(url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(5000),
    headers: { accept: 'application/json', 'user-agent': 'gemini-app2api-update-check' } });
  if (!res.ok || res.status !== 200 || !res.body) { await res.body?.cancel(); throw Error(); }
  const chunks = [];
  let length = 0;
  for await (const part of res.body) {
    if ((length += part.length) > 256 * 1024) { await res.body.cancel(); throw Error(); }
    chunks.push(part);
  }
  const meta = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (gateway ? meta.draft !== false || meta.prerelease !== false : meta.name !== packages[product]) throw Error();
  const version = gateway ? meta.tag_name.replace(/^v/, '') : meta.version;
  if (typeof version !== 'string' || !stable.test(version)) throw Error();
  return version;
}

export function createUpdateChecker(product, { request = fetchWithProxy, now = Date.now, current = installedVersion(product) } = {}) {
  if (!Object.hasOwn(packages, product)) throw TypeError('Unknown package');
  let cached, pending;
  return async ({ manual = false } = {}) => {
    if (pending) return pending;
    if (cached && now() - cached.checkedAt < (manual ? 60000 : day)) return cached;
    pending = (async () => {
      let version = null;
      if (typeof current === 'string' && stable.test(current)) {
        try { version = await latest(product, request); } catch { /* offline is not up-to-date */ }
      }
      const local = current?.split('.').map(Number);
      const remote = version?.split('.').map(Number);
      const i = remote?.findIndex((n, index) => n !== local[index]);
      return { current, latest: version, available: version ? i >= 0 && remote[i] > local[i] : null, checkedAt: now() };
    })();
    try { cached = await pending; return cached; } finally { pending = null; }
  };
}

// Long-lived plugin hosts may opt in. Only use their own notification channel.
const checks = new Map();
export function notifyUpdate(product, notify, env = process.env) {
  if (env.GEMINI_APP_CHECK_UPDATES !== '1' || typeof notify !== 'function' || !Object.hasOwn(packages, product)) return;
  const last = checks.get(product);
  if (last && Date.now() - last < day) return;
  checks.set(product, Date.now());
  createUpdateChecker(product)().then(info => {
    if (info.available) return notify(`${packages[product]} ${info.latest} available. Update via your plugin manager.`);
  }).catch(() => {});
}
