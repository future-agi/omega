// What each BuildOrgansOptions field changes in the modules buildOrgans returns.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildOrgans, leanProfile } from "@omega/agent-harness";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { main } from "./modules.ts";

function skepticModel() {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "local-model",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      return { content: "VERDICT: CORRECT" };
    }
  };
  return { provider, requests };
}

function recordingFetch() {
  const urls: string[] = [];
  const fetchImpl = async (input: string) => {
    urls.push(input);
    return { ok: true, status: 200, json: async () => ({ results: [] }), text: async () => "" };
  };
  return { fetchImpl, urls };
}

test("organs picks the modules; provider and agentIds shape the skeptic's model calls", async () => {
  const model = skepticModel();
  const web = recordingFetch();
  const { modules, verdict } = await main(model.provider, web.fetchImpl);
  assert.deepEqual(modules.sort(), ["adversarialVerify", "foraging", "sideCalls"]);
  // The skeptic ran on the provider passed in, under the id given in agentIds.
  assert.equal(model.requests.length, 1);
  assert.equal(model.requests[0]?.agent.id, "support-skeptic");
  assert.equal(model.requests[0]?.agent.model, "local-model");
  assert.deepEqual([verdict?.verdict, verdict?.accept], ["likely_correct", true]);
});

test("env picks the search engine, and fetchImpl carries its request", async () => {
  const model = skepticModel();
  const web = recordingFetch();
  const { forage } = await main(model.provider, web.fetchImpl);
  assert.equal(web.urls.length, 1);
  assert.match(web.urls[0]!, /^http:\/\/127\.0\.0\.1:8888\/search\?q=refund\+window/);
  assert.deepEqual([forage?.researched, forage?.reason], [true, "foraged: no results"]);
});

test("with no search settings in env, research falls back to the keyless engine", async () => {
  const web = recordingFetch();
  const organs = { ...leanProfile().organs, foraging: { maxForagesPerRun: 1, relevanceJudge: false } };
  const wiring = buildOrgans({ organs, provider: skepticModel().provider, env: {}, fetchImpl: web.fetchImpl });
  await wiring.foraging?.forageIfNeeded({ turn: 1, goal: "g", fok: 0, query: "refund window" });
  assert.ok(web.urls.some((url) => url.startsWith("https://api.duckduckgo.com/")));
});

test("a restated isolation policy must match the declared one", async () => {
  const { restated, refused } = await main(skepticModel().provider, recordingFetch().fetchImpl);
  const verify = restated.adversarialVerify;
  assert.ok(verify !== undefined && "mode" in verify && verify.mode === "executed_spec");
  assert.equal(verify.isolationUnavailable, "block");
  assert.equal(refused, 'executed-verification isolation policy is declared "block"; refusing a contradicting "abstain"');
});
