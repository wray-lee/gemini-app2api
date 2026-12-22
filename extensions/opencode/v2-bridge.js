import crypto from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';

export const BRIDGE_TOKEN_HEADER = 'x-gemini-app-bridge-token';
export const MAX_BRIDGE_BODY_BYTES = 64 * 1024 * 1024;
export const MAX_BRIDGE_TOTAL_BODY_BYTES = 128 * 1024 * 1024;
const BRIDGE_CANONICAL_CHAT_URL = 'http://127.0.0.1/v1/chat/completions';

export function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function readNodeRequestBody(req, { maxBytes, reserveBytes, releaseBytes }) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      if (total > 0) {
        releaseBytes(total);
        total = 0;
      }
      reject(err);
    };

    const onData = (chunk) => {
      if (settled) return;
      const nextTotal = total + chunk.length;
      if (nextTotal > maxBytes) {
        req.pause();
        fail(Object.assign(new Error('Request body too large'), { code: 'PAYLOAD_TOO_LARGE', status: 413 }));
        return;
      }
      if (!reserveBytes(chunk.length)) {
        req.pause();
        fail(
          Object.assign(new Error('Bridge request memory budget exceeded'), {
            code: 'PAYLOAD_TOO_LARGE',
            status: 413,
          }),
        );
        return;
      }
      total = nextTotal;
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const buffer = Buffer.concat(chunks);
      chunks.length = 0;
      resolve({ buffer, reserved: total });
    };

    const onError = (err) => fail(err);
    const onAborted = () => {
      fail(Object.assign(new Error('Client aborted request'), { code: 'CLIENT_ABORTED', status: 499 }));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

export function writeJsonError(req, res, status, code, message, { forceClose = false } = {}) {
  if (res.headersSent || res.writableEnded) return;
  const shouldClose = forceClose || !req.complete;
  const headers = {
    'content-type': 'application/json',
    ...(shouldClose ? { connection: 'close' } : {}),
  };
  res.writeHead(status, headers);
  res.end(
    JSON.stringify({
      error: {
        message,
        type: status === 401 ? 'authentication_error' : status >= 500 ? 'server_error' : 'invalid_request_error',
        code,
      },
    }),
  );
  if (shouldClose) {
    res.once('finish', () => {
      try { req.destroy(); } catch {}
    });
  }
}

export async function startOpenCodeV2Bridge({
  openCodeFetch,
  maxBodyBytes = MAX_BRIDGE_BODY_BYTES,
  maxTotalBodyBytes = Math.max(maxBodyBytes, MAX_BRIDGE_TOTAL_BODY_BYTES),
}) {
  const token = crypto.randomBytes(32).toString('hex');
  const activeControllers = new Set();
  let inflightBodyBytes = 0;

  const reserveBytes = (n) => {
    if (inflightBodyBytes + n > maxTotalBodyBytes) return false;
    inflightBodyBytes += n;
    return true;
  };
  const releaseBytes = (n) => {
    inflightBodyBytes = Math.max(0, inflightBodyBytes - n);
  };

  const server = http.createServer(async (req, res) => {
    const providedToken = typeof req.headers[BRIDGE_TOKEN_HEADER] === 'string'
      ? req.headers[BRIDGE_TOKEN_HEADER]
      : '';
    if (!timingSafeEqualString(providedToken, token)) {
      writeJsonError(req, res, 401, 'BRIDGE_UNAUTHORIZED', 'Missing or invalid bridge token', { forceClose: !req.complete });
      return;
    }

    let pathname = '';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      writeJsonError(req, res, 400, 'INVALID_URL', 'Invalid request URL', { forceClose: !req.complete });
      return;
    }

    if (req.method !== 'POST' || (pathname !== '/v1/chat/completions' && pathname !== '/chat/completions')) {
      writeJsonError(req, res, 404, 'NOT_FOUND', 'Unsupported bridge endpoint', { forceClose: !req.complete });
      return;
    }

    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      writeJsonError(req, res, 413, 'PAYLOAD_TOO_LARGE', 'Request body too large', { forceClose: true });
      return;
    }

    const abortController = new AbortController();
    activeControllers.add(abortController);
    const onDisconnect = () => {
      if (!res.writableEnded) {
        abortController.abort(new Error('OpenCode client disconnected'));
      }
    };
    req.on('aborted', onDisconnect);
    res.on('close', onDisconnect);

    let reservedBodyBytes = 0;
    const releaseReserved = () => {
      if (reservedBodyBytes > 0) {
        releaseBytes(reservedBodyBytes);
        reservedBodyBytes = 0;
      }
    };

    try {
      const { buffer: bodyBuffer, reserved } = await readNodeRequestBody(req, {
        maxBytes: maxBodyBytes,
        reserveBytes,
        releaseBytes,
      });
      reservedBodyBytes = reserved;

      // On Bun's node:http, pre-header client aborts after body completion fire a second 'close' on req
      // rather than req 'aborted' or res 'close'. Do NOT attach this on Node, where req 'close' fires
      // normally on body completion.
      if (process.versions?.bun) {
        req.on('close', onDisconnect);
      }

      const forwardHeaders = { 'content-type': req.headers['content-type'] || 'application/json' };
      const rawMagpieEffort = req.headers['x-magpie-effort'];
      const magpieEffort = Array.isArray(rawMagpieEffort) ? rawMagpieEffort[0] : rawMagpieEffort;
      if (typeof magpieEffort === 'string' && magpieEffort.trim()) {
        forwardHeaders['x-magpie-effort'] = magpieEffort.trim();
      }

      const fetchPromise = openCodeFetch(BRIDGE_CANONICAL_CHAT_URL, {
        method: 'POST',
        headers: forwardHeaders,
        body: bodyBuffer,
        signal: abortController.signal,
      });
      // Release body byte accounting once passed into openCodeFetch (which parses JSON immediately).
      releaseReserved();

      const response = await fetchPromise;

      if (res.writableEnded || res.destroyed || abortController.signal.aborted) {
        await response?.body?.cancel?.().catch(() => {});
        return;
      }

      const outHeaders = {};
      for (const [key, value] of response.headers.entries()) {
        const lower = key.toLowerCase();
        if (lower === 'transfer-encoding' || lower === 'content-length') continue;
        outHeaders[key] = value;
      }
      if (!outHeaders['content-type']) {
        outHeaders['content-type'] = 'application/json';
      }
      res.writeHead(response.status, outHeaders);
      res.flushHeaders?.();

      if (!response.body) {
        res.end();
        return;
      }

      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (res.writableEnded || res.destroyed || abortController.signal.aborted) {
            await reader.cancel().catch(() => {});
            break;
          }
          const ok = res.write(Buffer.from(value));
          if (!ok && !res.destroyed && !abortController.signal.aborted) {
            try {
              await once(res, 'drain', { signal: abortController.signal });
            } catch {
              await reader.cancel().catch(() => {});
              break;
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch (err) {
      releaseReserved();
      if (abortController.signal.aborted || res.destroyed) {
        if (!res.writableEnded) {
          try { res.end(); } catch {}
        }
        return;
      }
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 502;
      if (!res.headersSent) {
        writeJsonError(req, res, status, err?.code || 'BRIDGE_ERROR', err?.message || 'Bridge request failed', {
          forceClose: status === 413 || !req.complete,
        });
      } else if (!res.writableEnded) {
        // After SSE headers are sent, abort the socket rather than sending a clean EOF
        // so downstream clients observe a stream error instead of silent truncation.
        try {
          res.destroy(err instanceof Error ? err : new Error(String(err || 'Bridge stream error')));
        } catch {}
      }
    } finally {
      releaseReserved();
      activeControllers.delete(abortController);
      req.off('aborted', onDisconnect);
      req.off('close', onDisconnect);
      res.off('close', onDisconnect);
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
  server.unref?.();

  const address = server.address();
  if (!address || typeof address === 'string' || !Number.isInteger(address.port)) {
    server.close();
    throw new Error('Failed to bind OpenCode V2 loopback bridge port');
  }

  let closePromise = null;
  return {
    token,
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        for (const ctrl of [...activeControllers]) {
          try {
            ctrl.abort(new Error('OpenCode V2 bridge closing'));
          } catch {}
        }
        await new Promise((resolve) => {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(fallbackTimer);
            resolve();
          };
          const fallbackTimer = setTimeout(finish, 2000);
          fallbackTimer.unref?.();
          try {
            server.close(finish);
            server.closeIdleConnections?.();
            server.closeAllConnections?.();
          } catch {
            finish();
          }
        });
      })();
      return closePromise;
    },
  };
}
