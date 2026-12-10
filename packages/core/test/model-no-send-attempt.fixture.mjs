// Fresh process, closed loopback port, no provider credentials. No HTTP request is accepted.
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { createServer } from "node:net";

const mode = process.argv[2];
const v1 = Symbol.for("undici.globalDispatcher.1");
const v2 = Symbol.for("undici.globalDispatcher.2");

// Node 22 has only the v1 slot. In that runtime model Node 26's topology at lazy
// initialization, using the *real* Agent and forwarding its dispatch unchanged.
// On Node 26 leave the native wrapper and backing Agent in place.
if (mode === "backing" && Number(process.versions.node.split(".")[0]) < 26) {
  const NativeHeaders = globalThis.Headers;
  void new NativeHeaders();
  const agent = globalThis[v1];
  class Dispatcher1Wrapper {
    dispatch(options, handler) { return agent.dispatch(options, handler); }
  }
  globalThis[v1] = undefined;
  globalThis.Headers = class extends NativeHeaders {
    constructor(...args) {
      super(...args);
      globalThis[v2] = agent;
      globalThis[v1] = new Dispatcher1Wrapper();
      globalThis.Headers = NativeHeaders;
    }
  };
}

const { createModelHttpFetch } = await import("../src/model-http-fetch.ts");
const { createRetryingModelProvider } = await import("../src/model-retry.ts");
const { ChatCompletionsCompatibleProvider } = await import("../src/models.ts");
const { maskModelRequestForProvider } = await import("../src/provider-secret-mask.ts");
const closed = createServer();
await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${closed.address().port}`;
await new Promise((resolve, reject) => closed.close((err) => err ? reject(err) : resolve()));

let backingCalls = 0;
if (mode === "backing") {
  void new Headers(); // Initialize the pair even when the transport did not access global Headers on import.
  const backing = globalThis[v2];
  assert.ok(backing && backing !== globalThis[v1], "fixture requires a distinct backing Agent");
  const dispatch = backing.dispatch;
  backing.dispatch = function (...args) {
    backingCalls++;
    return dispatch.apply(this, args);
  };
}

let decorated = 0;
const diagnostics = channel("undici:client:connectError");
const decorate = ({ error }) => {
  // Add evidence only to this one refused connection, never to a shared prototype.
  const inherited = { timeout: ["name", "TimeoutError"], status: ["status", 503], aggregate: ["errors", [new Error("fixture")]] }[mode];
  if (inherited) {
    const [key, value] = inherited;
    assert.ok(!Object.hasOwn(error, key));
    Object.setPrototypeOf(error, Object.create(Object.getPrototypeOf(error), { [key]: { value } }));
    decorated++;
  }
  // The first physical attempt can retry independently of its no-send evidence.
  if (mode === "second") error.replaySafe = true;
};
diagnostics.subscribe(decorate);
try {
  let calls = 0;
  let retained;
  let retries = 0;
  const provider = new ChatCompletionsCompatibleProvider({
    id: "fixture", model: "fixture", baseUrl, fetch: createModelHttpFetch(),
    token: async () => { calls++; if (retained !== undefined) throw retained; }
  });
  // No protected content or media: repeated masking/projection of this request
  // leaves its identity alone. Use the same provider and unmodified method, too.
  const request = maskModelRequestForProvider({ messages: [], tools: [] });
  if (mode === "outside") {
    retained = await provider.generate(request).then(assert.fail, error => error);
    assert.equal(retained.cause.code, "ECONNREFUSED");
    calls = 0; // only count subsequent attempts made inside the wrapper
  }
  const wrapped = createRetryingModelProvider(provider, {
    maxRetries: 2, sleep: async () => {},
    onRetry({ error }) {
      retries++;
      if (mode === "second" && retries === 1) {
        assert.equal(error.cause.replaySafe, true);
        delete error.cause.replaySafe;
        retained = error;
        return;
      }
      throw error; // Observe the decision, but never perform an unexpected dispatch.
    }
  });
  const error = await wrapped.generate(request).then(assert.fail, failure => failure);
  if (retained !== undefined) assert.equal(error, retained);
  console.log(JSON.stringify({ code: error.cause?.code, calls, retries, decorated, backingCalls }));
} finally {
  diagnostics.unsubscribe(decorate);
}
