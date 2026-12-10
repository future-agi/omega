import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// Build this package first: the child imports emitted JS, so Object.prototype pollution stays out of
// Vitest. Pollution starts at the end of the last beforeModel hook (after it has seen the original
// spec) and is restored as the first step of provider.generate, before any assertion runs. The
// wire projection of a disabled `memory.retrieval.selectionNoPad` happens inside that window.
const shapes = ["omitted", "own false", "accessor", "inherited true"] as const;

function runChild(shape: typeof shapes[number], key: "get" | "set", inherited: "undefined" | "function") {
  return spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { OmegaRuntime, ProviderRegistry, ToolRegistry, InMemoryTraceSink } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const shape = ${JSON.stringify(shape)};
    const key = ${JSON.stringify(key)};
    let getterRuns = 0;
    const base = { mode: "keyword", topK: 3 };
    const retrieval = shape === "omitted" ? { ...base }
      : shape === "own false" ? { ...base, selectionNoPad: false }
      : shape === "accessor" ? Object.defineProperty({ ...base }, "selectionNoPad", { enumerable: true,
          get: () => { getterRuns += 1; throw Error("selectionNoPad accessor ran"); } })
      : Object.assign(Object.create({ selectionNoPad: true }), base);
    const before = Object.getOwnPropertyDescriptors(retrieval);
    const memory = { enabled: false, scopes: ["session"], retrieval };
    const agent = { id: "snp-pollution", name: "SNP pollution", instructions: "fixture", model: "snp-model",
      sandbox: { mode: "none" }, memory };

    const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
    const define = Object.defineProperty;
    let polluted = false;
    const restore = () => {
      if (!polluted) return;
      polluted = false;
      delete Object.prototype[key];
      if (previous) define(Object.prototype, key, previous);
    };
    const pollute = () => {
      define(Object.prototype, key, Object.assign(Object.create(null), {
        value: ${inherited === "undefined" ? "undefined" : '() => { throw Error("inherited descriptor accessor ran"); }'},
        configurable: true
      }));
      polluted = true;
    };

    const seen = [];
    const sent = [];
    const middleware = [{ name: "watch", beforeModel: (request) => {
      seen.push({ agent: request.agent, memory: request.agent.memory, retrieval: request.agent.memory.retrieval,
        flag: Object.getOwnPropertyDescriptor(request.agent.memory.retrieval, "selectionNoPad") });
      pollute();
    } }];
    const provider = { id: "snp-model", supports: ["text"], async generate(request) {
      restore();
      sent.push(request);
      return { content: "Done." };
    } };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(), trace: new InMemoryTraceSink(), middleware });
    let output, failure;
    try {
      output = await runtime.run(agent, { input: "Hi" });
    } catch (error) {
      failure = error;
    } finally {
      restore();
    }
    assert.equal(failure, undefined, "run threw: " + (failure && failure.stack));
    assert.equal(output.content, "Done.");
    assert.equal(getterRuns, 0, "selectionNoPad getter ran");

    // Middleware saw the caller's original spec, flag untouched.
    assert.equal(seen.length, 1);
    assert.equal(seen[0].agent, agent);
    assert.equal(seen[0].memory, memory);
    assert.equal(seen[0].retrieval, retrieval);
    assert.deepEqual(seen[0].flag, before.selectionNoPad);
    assert.deepEqual(Object.getOwnPropertyDescriptors(retrieval), before);

    // The provider request carries no selectionNoPad key and every copied field is still plain data.
    assert.equal(sent.length, 1);
    const wire = sent[0].agent.memory.retrieval;
    assert.equal(Object.hasOwn(wire, "selectionNoPad"), false);
    assert.deepEqual(Reflect.ownKeys(wire), ["mode", "topK"]);
    for (const name of ["mode", "topK"]) {
      const descriptor = Object.getOwnPropertyDescriptor(wire, name);
      assert.equal(Object.hasOwn(descriptor, "value"), true, name + " became an accessor");
      assert.equal(descriptor.value, base[name]);
    }
    for (const name of ["id", "name", "instructions", "model"]) {
      assert.equal(Object.hasOwn(Object.getOwnPropertyDescriptor(sent[0].agent, name), "value"), true, name + " became an accessor");
    }
    assert.equal(sent[0].agent.memory.enabled, false);
    assert.equal(Object.getPrototypeOf(wire), Object.getPrototypeOf(retrieval));
  `], { encoding: "utf8", timeout: 30_000 });
}

describe("selectionNoPad wire projection under a polluted Object.prototype", () => {
  for (const key of ["get", "set"] as const) for (const inherited of ["undefined", "function"] as const) {
    for (const shape of shapes) {
      it(`${shape}: inherited descriptor ${key}=${inherited}`, () => {
        const child = runChild(shape, key, inherited);
        expect(child.error).toBeUndefined();
        expect(child.status, child.stderr || child.stdout).toBe(0);
      }, 40_000);
    }
  }
});
