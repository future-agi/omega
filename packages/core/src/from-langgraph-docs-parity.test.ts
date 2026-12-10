import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as core from "./index.js";

// The LangGraph migration guide must not list a capability as missing when @omega/core exports it.
const page = readFileSync(
  fileURLToPath(new URL("../../../docs/public-docs/get-started/migrate/from-langgraph.md", import.meta.url)),
  "utf8"
);
const lines = page.split("\n");

/** The lines under the `## ` heading `heading`, up to the next `## ` heading. */
function section(heading: string): string[] {
  const start = lines.indexOf(heading);
  expect(start, `${heading} exists`).toBeGreaterThanOrEqual(0);
  const next = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return lines.slice(start + 1, next < 0 ? undefined : next);
}

const exported = (name: string) => Object.hasOwn(core, name) && typeof Reflect.get(core, name) === "function";
const names = (text: string, list: readonly string[]) => list.filter((name) => text.includes(`\`${name}\``));
const conceptRows = () => section("## Concept map").filter((line) => line.startsWith("| "));
const conceptRow = (first: string) => {
  const row = conceptRows().find((line) => line.startsWith(`| ${first} |`));
  expect(row, `concept-map row ${first}`).toBeDefined();
  return row ?? "";
};
/** Each "What has no equivalent" bullet's label: its first line up to the first ": ". */
const missingLabels = () => section("## What has no equivalent")
  .filter((line) => line.startsWith("> - "))
  .map((line) => line.slice(4).split(": ")[0] ?? "");

describe("from-langgraph migration guide", () => {
  it("from-langgraph names no-equivalent only for capabilities absent from core exports", () => {
    const shipped = ["entrypoint", "task", "updateWorkflowState", "streamWorkflow", "createSwarm"] as const;
    expect(shipped.filter((name) => !exported(name))).toEqual([]);

    const noEquivalentRows = conceptRows().filter((row) =>
      row.split(" | ").slice(1).some((cell) => /^no equivalent\b/i.test(cell.trim())));
    expect(noEquivalentRows.flatMap((row) => names(row, shipped))).toEqual([]);
    expect(missingLabels().flatMap((label) => names(label, shipped))).toEqual([]);
  });

  it("from-langgraph maps state channels, Send, loops, streaming, updateState and the functional API to core exports", () => {
    expect(["workflowLoopEdge", "workflowStateHistory", "interrupt"].filter((name) => !exported(name))).toEqual([]);

    expect(conceptRow("`StateSchema`, channels and reducers")).toContain("inputFrom: \"state\"");
    expect(conceptRow("`Send`")).toContain("`omegaCommand.send`");
    expect(conceptRow("`graph.stream`, `streamMode`")).toContain("`streamWorkflow");
    expect(conceptRow("`updateState`")).toContain("`updateWorkflowState");
    expect(conceptRow("`entrypoint`, `task`")).toContain("`interrupt");

    const labels = missingLabels();
    expect(labels.filter((label) => /^cycles\b/i.test(label))).toEqual([]);
    expect(labels.filter((label) => label.includes("updateState"))).toEqual([]);
    expect(labels.filter((label) => label.includes("swarm that remembers its active agent"))).toEqual([]);
    expect(page).toContain("`loop.until`");
    expect(page).toContain("`loop.maxPasses`");
  });
});

// The migration skill ships the same "What has no equivalent" list as the guide, so it must agree with it.
const skill = readFileSync(
  fileURLToPath(new URL("../../../skills/omega-migrate-from-langgraph/SKILL.md", import.meta.url)),
  "utf8"
);

describe("omega-migrate-from-langgraph skill", () => {
  it("the skill names no shipped functional API export as missing and says the functional interrupt pauses mid-function", () => {
    const skillLines = skill.split("\n");
    const start = skillLines.indexOf("## What has no equivalent");
    expect(start, "the skill has a What has no equivalent section").toBeGreaterThanOrEqual(0);
    const next = skillLines.findIndex((line, index) => index > start && line.startsWith("## "));
    const bullets = skillLines.slice(start + 1, next < 0 ? undefined : next).filter((line) => line.startsWith("- "));
    expect(["entrypoint", "task"].filter((name) => !exported(name))).toEqual([]);
    // A bullet may name entrypoint and task only as the replacement ("or use the functional API"), never as missing.
    const missing = bullets.filter((line) => !/use the functional API/.test(line));
    expect(missing.flatMap((line) => names(line, ["entrypoint", "task"]))).toEqual([]);
    const interruptBullet = bullets.find((line) => line.includes("`interrupt()`")) ?? "";
    expect(interruptBullet).toContain("functional API");
  });
});
