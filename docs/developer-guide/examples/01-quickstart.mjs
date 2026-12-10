// 1 · Quickstart — a running agent in 20 lines.
//   node docs/developer-guide/examples/01-quickstart.mjs
import { strict as assert } from "node:assert";
import { createOmega, InMemoryMemoryStore, EchoModelProvider } from "@omega/core";

const agent = { id: "helper", name: "helper", instructions: "You are a helper.", model: "echo" };

const app = createOmega({
  providers: [new EchoModelProvider()],
  memory: new InMemoryMemoryStore(),
  agents: [agent],
  defaultAgent: "helper"
});

// NOTE the shape: run(agent, input) — the agent is POSITIONAL, not a field on an options object.
const out = await app.runtime.run(agent, { input: "hello" });
console.log("content:", out.content);
console.log("receipts:", Object.keys(out).join(", "));

// The app has its own run(): it looks the agent up by id, or uses defaultAgent when you give none.
const viaApp = await app.run("hello");
const byId = await app.run("helper", { input: "hello", sessionId: "s1" });
assert.equal(viaApp.content, out.content);
console.log("app.run(input)     ->", viaApp.content, "| app.run(id, input) sessionId:", byId.sessionId);

// The WRONG shape: an options object with an agentId. It is not an overload of runtime.run.
let wrongShape;
try {
  await app.runtime.run({ agentId: "helper", input: "hello" });
} catch (error) {
  wrongShape = error;
}
assert.ok(wrongShape instanceof TypeError, "runtime.run({ agentId, input }) must throw");
console.log("runtime.run({ agentId, input }) ->", `${wrongShape.name}: ${wrongShape.message}`);
