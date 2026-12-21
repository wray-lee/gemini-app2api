import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGateway } from "../../src/gateway/app.mjs";
import { StateStore } from "../../src/gateway/state.mjs";
import { Accounts } from "../../src/gateway/accounts.mjs";
import {
  lengthDelimited as m,
  varintField as v,
} from "../../native-wire/protobuf.mjs";

export const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

export const str = (n, value) => m(n, Buffer.from(value));

export const citationMsg = ({ url, start, end, title } = {}) =>
  m(
    6,
    Buffer.concat([
      ...(start !== undefined ? [v(1, start)] : []),
      ...(end !== undefined ? [v(2, end)] : []),
      ...(url !== undefined ? [str(3, url)] : []),
      ...(title !== undefined ? [str(5, title)] : []),
    ]),
  );

export const webSourceMsg = ({ url, sourceTitle, attributionTitle, forceAccount } = {}) =>
  m(
    14,
    Buffer.concat([
      ...(attributionTitle !== undefined ? [str(3, attributionTitle)] : []),
      ...(sourceTitle !== undefined ? [str(5, sourceTitle)] : []),
      m(
        8,
        Buffer.concat([
          str(1, url),
          ...(forceAccount !== undefined ? [v(2, Number(forceAccount))] : []),
        ]),
      ),
    ]),
  );

export const thoughtSummaryStatus = (text) => {
  const buf = Buffer.from(text, "utf8");
  return m(8, Buffer.concat([m(1, buf), m(6, m(1, buf))]));
};

export const googleFinalStatus = m(
  8,
  m(2, Buffer.concat([str(1, "google"), v(3, 2)])),
);

export const frame = ({
  text = "Final source https://example.org/",
  tool = "google",
  complete = true,
  mode = 3,
  thinking = 2,
  attribution = undefined,
  id = "synthetic-response",
  modelExtra = [],
  clientExtra = [],
} = {}) => {
  const attrText =
    attribution !== undefined
      ? attribution
      : mode === 3
        ? "Used 4 Neon High model"
        : mode === 1
          ? "Used 4 Hydrogen model"
          : null;
  return {
    type: "frame",
    bytes: m(
      1003,
      m(
        1,
        Buffer.concat([
          m(
            1,
            Buffer.concat([
              ...(id === null ? [] : [str(1, id)]),
              ...(text === null ? [] : [m(2, str(1, text))]),
              ...modelExtra,
            ]),
          ),
          ...(attrText ? [str(30, attrText)] : []),
          v(9, Number(complete)),
          v(41, mode),
          ...(thinking === null ? [] : [v(42, thinking)]),
          ...(tool ? [m(8, m(2, Buffer.concat([str(1, tool), v(3, 4)])))] : []),
          ...clientExtra,
        ]),
      ),
    ),
  };
};

export const end = { type: "end", httpStatus: 200, grpcStatus: 0 };

export async function setupNativeSearchGateway(t, eventsOrOpts = [frame({ text: "draft" }), frame(), end]) {
  const opts = Array.isArray(eventsOrOpts) ? { events: eventsOrOpts } : eventsOrOpts;
  let currentEvents = opts.events ?? [frame({ text: "draft" }), frame(), end];
  let customOpenTurn = opts.openTurn ?? null;

  const directory = fs.mkdtempSync(
    path.join(
      process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()),
      "native-api-fixture-",
    ),
  );
  const store = new StateStore({
    directory,
    adminPassword: "synthetic-search-api-password",
  });
  store.data.profile = {
    clientId: "synthetic-client",
    clientSecret: "synthetic-secret",
    scopes: [],
  };
  store.data.accounts = opts.accounts ?? [
    {
      id: "acc-synthetic",
      enabled: true,
      status: "ready",
      refreshToken: "synthetic-refresh",
    },
  ];
  if (opts.allowRemoteImages !== undefined) {
    store.data.settings = { ...store.settings(), allowRemoteImages: opts.allowRemoteImages };
  }
  store.save();

  const seen = [];
  const app = createGateway({
    store,
    allowFailover: opts.allowFailover ?? false,
    allowQuotaFailover: opts.allowQuotaFailover ?? false,
    ...(opts.nativeSearchMaxPromptBytes !== undefined
      ? { nativeSearchMaxPromptBytes: opts.nativeSearchMaxPromptBytes }
      : {}),
    ...(opts.downloadImages ? { downloadImages: opts.downloadImages } : {}),
    ...(opts.uploadImages ? { uploadImages: opts.uploadImages } : {}),
    accounts: new Accounts(store, {
      refresh: async () => ({
        accessToken: "synthetic-token",
        expiresInSeconds: 3600,
      }),
    }),
    openTurn: (token, options) => {
      seen.push(options);
      if (customOpenTurn) return customOpenTurn(token, options);
      const snapshot = currentEvents;
      return {
        cancel() {},
        events: (async function* () {
          for (const event of snapshot) {
            if (event instanceof Error) throw event;
            yield event;
          }
        })(),
      };
    },
  });

  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const key = store.createKey("synthetic");
  t.after(async () => {
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const fetchRaw = (endpoint, payload) =>
    fetch(base + endpoint, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + key.key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

  return {
    seen,
    store,
    app,
    base,
    key,
    resetSeen: () => {
      seen.length = 0;
    },
    setEvents: (nextEvents) => {
      customOpenTurn = null;
      currentEvents = nextEvents;
    },
    setOpenTurn: (fn) => {
      customOpenTurn = fn;
    },
    fetchRaw,
    request: (api, payload) =>
      fetchRaw(api === "chat" ? "/v1/chat/completions" : "/v1/responses", payload),
  };
}

export const makeSearchBody = (api, stream = false, extra = {}) => ({
  model: "gemini-argon",
  thinking_level: 2,
  native_search: true,
  stream,
  ...(api === "chat"
    ? {
        messages: [
          { role: "system", content: "Keep source URLs." },
          { role: "user", content: "Find public sources." },
        ],
      }
    : { instructions: "Keep source URLs.", input: "Find public sources." }),
  ...extra,
});

export function parseSseEvents(raw) {
  return raw
    .split("\n")
    .filter((x) => x.startsWith("data: ") && x !== "data: [DONE]")
    .map((x) => JSON.parse(x.slice(6)));
}
