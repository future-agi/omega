import assert from "node:assert/strict";
import { test } from "node:test";
import { TAB1_STUDIO_MANIFEST, tab1AgentSource } from "./studio-tab1-docker-smoke.mjs";

test("studio.mdx Tab 1 fixture preserves verbatim @future-agi/omega-core import and omega.studio.json shape", () => {
  const src = tab1AgentSource({ offlineStub: true });
  assert.match(src, /from "@future-agi\/omega-core"/);
  assert.match(src, /export const supportAgent = agent\(/);
  assert.match(src, /export const app = \(studio: Record<string, unknown>\)/);
  assert.match(src, /name: "lookup_order"/);

  const liveSrc = tab1AgentSource({ offlineStub: false });
  assert.match(liveSrc, /createProviderFromModel\("openai:gpt-4o-mini"\)/);

  assert.equal(TAB1_STUDIO_MANIFEST.name, "order-support");
  assert.equal(TAB1_STUDIO_MANIFEST.entries.length, 1);
  assert.deepEqual(TAB1_STUDIO_MANIFEST.entries[0], {
    id: "support",
    kind: "agent",
    module: "./agent.ts",
    export: "supportAgent",
    label: "Order Support"
  });
});
