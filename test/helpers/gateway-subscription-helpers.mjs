import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parse, varintField as v } from '../../native-wire/protobuf.mjs';
import { frameGrpcMessage } from '../../native-wire/robin-current.mjs';
import { buildSubscriptionRequest } from '../../src/gateway/subscription.mjs';
import { SUBSCRIPTION_ORIGIN, SUBSCRIPTION_RPC } from '../../src/gateway/subscription-transport.mjs';

export const snapshot = (tier = 2) => v(21, tier);
export const observedAt = '2026-10-28T12:00:00.000Z';
export const query = (f, id = 'acc-0') => f.admin(`accounts/${id}/subscription`, { method: 'POST', body: {} });

export const officialSub = (nativeTier, updatedAt = '2026-11-20T12:00:00.000Z', extra = {}) => ({
  source: 'official',
  provider: 'google-robin',
  rpc: 'GetUserStatus',
  status: 'ok',
  nativeTier,
  updatedAt,
  ...extra,
});

export function replyPrefConnect(bytes, { rpcExpected, onSend } = {}) {
  return {
    connect: () => {
      const client = new EventEmitter();
      client.destroy = () => {};
      client.close = () => client.emit('close');
      client.request = (headers) => {
        if (rpcExpected) assert.equal(headers[':path'], rpcExpected);
        const req = new EventEmitter();
        req.rstCode = 0;
        req.close = () => {};
        req.end = (payload) => {
          onSend?.({ path: headers[':path'], fields: parse(payload.subarray(5)) });
          queueMicrotask(() => {
            req.emit('response', { ':status': 200 });
            req.emit('data', frameGrpcMessage(bytes));
            req.emit('trailers', { 'grpc-status': '0' });
            req.emit('end');
          });
        };
        return req;
      };
      return client;
    },
  };
}

export function statusTransport(emit, expectedUa = 'node') {
  const state = { connects: 0, requests: 0, cancelled: 0 };
  const request = new EventEmitter();
  request.rstCode = 0;
  request.close = () => state.cancelled++;
  request.end = (bytes) => {
    assert.deepEqual(bytes, frameGrpcMessage(buildSubscriptionRequest()));
    queueMicrotask(() => emit(request));
  };
  const client = new EventEmitter();
  client.destroy = () => {};
  client.close = () => client.emit('close');
  client.request = (headers) => {
    state.requests++;
    assert.equal(headers[':method'], 'POST');
    assert.equal(headers[':path'], SUBSCRIPTION_RPC);
    assert.equal(headers.authorization, 'Bearer synthetic-token');
    assert.equal(headers['user-agent'], expectedUa);
    return request;
  };
  return { state, connect: (origin) => { state.connects++; assert.equal(origin, SUBSCRIPTION_ORIGIN); return client; } };
}
