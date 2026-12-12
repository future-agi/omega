import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink, closeFutureAgiTracing, runAgent } from "@omega/core";
import { main } from "./state.ts";

// Synthetic strings, never real credentials. All exporter requests use an injected fetch.
const keys = { FI_API_KEY: "fixture-api-value", FI_SECRET_KEY: "fixture-secret-value" };

test("configuration inspection distinguishes missing, disabled and content-off without printing values", async (t) => {
  const printed: string[] = [];
  t.mock.method(console, "log", (line: string) => { printed.push(line); });
  t.mock.method(globalThis, "fetch", () => { throw new Error("inspection must not make requests"); });
  assert.deepEqual(await main({}), {
    credentials: "missing: FI_API_KEY, FI_SECRET_KEY", automaticFutureAgi: "not configured", contentCapture: "not applicable"
  });
  for (const env of [{ FI_API_KEY: keys.FI_API_KEY }, { FI_SECRET_KEY: keys.FI_SECRET_KEY }, { ...keys, FI_API_KEY: " " }]) {
    assert.equal((await main(env)).automaticFutureAgi, "not configured");
  }
  for (const off of ["off", "FALSE", "0", "no", "disabled"]) {
    assert.equal((await main({ ...keys, OMEGA_FI_TRACING: off })).automaticFutureAgi, "not configured");
    assert.equal((await main({ ...keys, OMEGA_FI_CAPTURE_CONTENT: off })).contentCapture, "off");
  }
  assert.deepEqual(await main({ ...keys, FI_BASE_URL: "http://127.0.0.1:4318" }), {
    credentials: "both present (not validated)", automaticFutureAgi: "configured (delivery not checked)", contentCapture: "off"
  });
  assert.deepEqual(await main({ ...keys, FI_BASE_URL: "http://127.0.0.1:4318", OMEGA_FI_CAPTURE_CONTENT: "true" }), {
    credentials: "both present (not validated)", automaticFutureAgi: "configured (delivery not checked)", contentCapture: "on"
  });
  assert.equal(printed.join("\n").includes(keys.FI_API_KEY), false);
  assert.equal(printed.join("\n").includes(keys.FI_SECRET_KEY), false);
});

test("an explicit local sink keeps history with FI disabled; explicit FI enablement exports alongside it", async (t) => {
  const names = ["FI_API_KEY", "FI_SECRET_KEY", "FI_BASE_URL", "FI_PROJECT_NAME", "OMEGA_FI_TRACING", "OMEGA_FI_CAPTURE_CONTENT"] as const;
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const posts: Array<{ body: string; headers: Headers }> = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    assert.equal(String(url), "http://127.0.0.1:4318/tracer/v1/traces");
    posts.push({ body: String(init?.body ?? ""), headers: new Headers(init?.headers) });
    return new Response("{}", { status: 200 });
  });
  try {
    for (const name of names) delete process.env[name];
    const configurations: Array<Record<string, string>> = [
      {},
      { FI_API_KEY: keys.FI_API_KEY },
      { ...keys, OMEGA_FI_TRACING: "off" },
      { ...keys, OMEGA_FI_TRACING: "on", OMEGA_FI_CAPTURE_CONTENT: "false" }
    ];
    for (const env of configurations) {
      await closeFutureAgiTracing();
      for (const name of names) delete process.env[name];
      Object.assign(process.env, env, { FI_BASE_URL: "http://127.0.0.1:4318" });
      const local = new InMemoryTraceSink();
      const before = posts.length;
      const result = await runAgent({ name: "Trace state fixture", instructions: "Echo the synthetic input.", model: "echo" }, "Synthetic tracing question", { trace: local });
      await closeFutureAgiTracing();
      assert.ok((await local.list(result.traceId)).some((event) => event.kind === "run.finished"));
      if (env.OMEGA_FI_TRACING !== "on") {
        assert.equal(posts.length, before, "missing credentials or the off switch must not export");
      } else {
        assert.ok(posts.length > before, "explicit enablement adds export without losing local history");
        for (const post of posts.slice(before)) {
          assert.equal(post.headers.get("x-api-key"), keys.FI_API_KEY);
          assert.equal(post.headers.get("x-secret-key"), keys.FI_SECRET_KEY);
          assert.equal(post.body.includes("Synthetic tracing question"), false);
          assert.equal(post.body.includes("input.value"), false);
          assert.equal(post.body.includes(keys.FI_API_KEY), false);
          assert.equal(post.body.includes(keys.FI_SECRET_KEY), false);
        }
      }
    }
  } finally {
    await closeFutureAgiTracing();
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});
