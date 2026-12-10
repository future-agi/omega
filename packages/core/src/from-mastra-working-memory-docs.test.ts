import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateAgentSpec } from "./schema.js";
import type { MemoryPolicy } from "./types.js";
import { effectiveWorkingMemory } from "./working-memory-policy.js";

// The Mastra guide's advice for working memory across a user's threads must give working memory to the
// guide's own `["session"]` policy: a `workingMemory` scope missing from `memory.scopes` turns it off.
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const lines = read("../../../docs/public-docs/get-started/migrate/from-mastra.md").split("\n");

/** The lines under the `## ` heading `heading`, up to the next `## ` heading. */
function section(heading: string): string[] {
  const start = lines.indexOf(heading);
  expect(start, `${heading} exists`).toBeGreaterThanOrEqual(0);
  const next = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return lines.slice(start + 1, next < 0 ? undefined : next);
}

/** Inline code spans of a line. */
const codeSpans = (line: string) => [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "");
/** A JavaScript object or array literal with bare keys, as JSON. */
const literal = (text: string): unknown => JSON.parse(text.replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, "$1\"$2\":"));
const scopeWarnings = (memory: MemoryPolicy) => (validateAgentSpec({
  id: "memory-agent", name: "Memory Agent", model: "fixture", instructions: "Reply.", tools: [], memory,
}).warnings ?? []).filter((warning) => warning.path === "$.memory.workingMemory");

describe("from-mastra working memory", () => {
  it("the advice for memory across a user's threads gives the guide's policy a user working-memory block", () => {
    const memory = section("## Memory");
    const guideScopes = memory.map((line) => /^\s*scopes: (\[.*\]),?$/.exec(line)?.[1]).find(Boolean);
    expect(guideScopes, "the guide's policy lists its scopes").toBeDefined();
    expect(literal(guideScopes ?? "")).toEqual(["session"]);

    const advice = memory.find((line) => line.includes("For memory across a user's threads"));
    expect(advice, "the advice paragraph").toBeDefined();
    const spans = codeSpans(advice ?? "");
    const workingMemory = spans.map((span) => /^workingMemory: (\{.*\})$/.exec(span)?.[1]).find(Boolean);
    expect(workingMemory, "the advice names a workingMemory setting").toBeDefined();
    const scopes = spans.map((span) => /^scopes: (\[.*\])$/.exec(span)?.[1]).find(Boolean) ?? guideScopes ?? "[]";

    const policy = {
      enabled: true,
      scopes: literal(scopes),
      workingMemory: literal(workingMemory ?? "false"),
    } as MemoryPolicy;
    expect(effectiveWorkingMemory(policy)).toEqual({ scope: "user" });
    expect(scopeWarnings(policy)).toEqual([]);
  });

  it("the concept-map row says a user block needs `user` in `scopes`", () => {
    const row = section("## Concept map").find((line) => line.startsWith("| `workingMemory` |"));
    expect(row, "the workingMemory row").toBeDefined();
    expect(row).toMatch(/`\{ scope: "user" \}`[^|]*`user` in `scopes`/);
    expect(row).toContain("`validateAgentSpec`");
  });

  it("the workingMemory JSDoc says its scope must be in `scopes`", () => {
    const source = read("../../memory/src/types.ts").split("\n");
    const field = source.findIndex((line) => line.trim().startsWith("readonly workingMemory?:"));
    expect(field, "the workingMemory field").toBeGreaterThan(0);
    const docStart = source.slice(0, field).findLastIndex((line) => line.trim().startsWith("/**"));
    const jsdoc = source.slice(docStart, field).join(" ");
    expect(jsdoc).toMatch(/`scope` must also be in `scopes`/);
    expect(jsdoc).toContain("`validateAgentSpec`");
  });

  it("documents that the scope warning requires enabled memory and an explicit working-memory object", () => {
    expect(scopeWarnings({ enabled: false, scopes: ["session"], workingMemory: { scope: "user" } })).toEqual([]);
    expect(scopeWarnings({ enabled: true, scopes: ["user"] })).toEqual([]);

    const row = section("## Concept map").find((line) => line.startsWith("| `workingMemory` |"));
    const guide = read("../../../docs/public-docs/memory/in-agents.md").split("\n")
      .find((line) => line.startsWith("The working-memory `scope`"));
    const source = read("../../memory/src/types.ts").split("\n");
    const field = source.findIndex((line) => line.trim().startsWith("readonly workingMemory?:"));
    const docStart = source.slice(0, field).findLastIndex((line) => line.trim().startsWith("/**"));
    const jsdoc = source.slice(docStart, field).join(" ");
    for (const [location, text] of [["Mastra concept map", row], ["working-memory guide", guide], ["workingMemory JSDoc", jsdoc]]) {
      expect(text, location).toMatch(/when memory is enabled and an explicit `workingMemory` object/);
    }
  });
});
