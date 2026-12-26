// Run in a fresh process: only the first case gets Omega's witnessed default dispatcher.
import { channel } from "node:diagnostics_channel";
import { createModelHttpFetch } from "../src/model-http-fetch.ts";
import { createRetryingModelProvider } from "../src/model-retry.ts";
import { ChatCompletionsCompatibleProvider } from "../src/models.ts";

const results = [];
for (const mode of ["direct", "native", "hang-up", "native-hang-up", "headers", "composite", "composed", "custom-dispatcher"]) {
  // Exercise the contradiction veto on a genuine connector rejection, not just an unbranded error.
  const failures = channel("undici:client:connectError");
  const decorate = ({ error }) => {
    if (mode.endsWith("hang-up")) error.message = "connection reset by peer";
    if (mode === "headers") error.response = { headers: new Headers() };
  };
  failures.subscribe(decorate);
  const key = Symbol.for("undici.globalDispatcher.1");
  const previous = globalThis[key];
  // What undici's `compose` returns: a Proxy of the Agent, with a dispatch of its own.
  if (mode === "composed") globalThis[key] = new Proxy(previous, { get: (agent, name) => name === "dispatch" ? (...args) => agent.dispatch(...args) : agent[name] });
  if (mode === "custom-dispatcher") {
    globalThis[key] = { dispatch: (...args) => previous.dispatch(...args) };
  }
  let calls = 0;
  const waits = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id: "fixture", model: "fixture", baseUrl: process.argv[2],
    fetch: mode.startsWith("native") ? globalThis.fetch : createModelHttpFetch(),
    token: async () => { calls++; return "fixture"; }
  });
  const composite = { id: "composite", supports: provider.supports, async generate(request) {
    await (await fetch(process.argv[3], { method: "POST", body: "accepted" })).text();
    return provider.generate(request);
  } };
  const wrapped = createRetryingModelProvider(mode === "composite" ? composite : provider, {
    totalRetryBudgetMs: 500, sleep: async (ms) => { waits.push(ms); }
  });
  try { await wrapped.generate({ messages: [], tools: [] }); }
  catch (error) { results.push({ code: error.cause?.code, calls, waits }); }
  finally { failures.unsubscribe(decorate); globalThis[key] = previous; }
}
console.log(JSON.stringify(results));
