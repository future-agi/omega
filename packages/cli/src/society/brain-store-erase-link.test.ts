/**
 * An erase does not take a link for the brain file where the system cannot refuse to follow it (Windows has no O_NOFOLLOW): the
 * new file would replace the link, and what the link leads to would keep the entry that is reported as erased.
 */
import { lstatSync } from "node:fs";
import { mkdtemp, readFile, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MemoryRecord } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFileBrain, eraseRememberedCopies, findBrainTraces } from "./brain-store.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, constants: { ...fs.constants, O_NOFOLLOW: undefined } };
});

let dir = "",
  file = "",
  target = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-brain-erase-link-"));
  [file, target] = [path.join(dir, "insights-brain.json"), path.join(dir, "elsewhere.json")];
  await createFileBrain(dir, false).contribute({
    goal: "user-stated fact",
    artifact: FACT.content,
    insight: FACT.content,
    executionVerified: false,
    provenance: { source: "assistant-remember-tool", sessionId: "s1", memoryId: FACT.id },
  });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const FACT = {
  id: "memory-1",
  scope: "workspace",
  content: "the build uses the fast flag",
  metadata: { origin: "assistant-remember-tool", sessionId: "s1" },
} as unknown as MemoryRecord & { readonly content: string };

it("names a linked brain file as not readable and leaves the link and its target as they are", async () => {
  await rename(file, target);
  await symlink(target, file);
  const before = await readFile(target, "utf8");
  const traces = await findBrainTraces([dir], { facts: [FACT], said: [], sessionIds: ["s1"] });
  expect(traces.failed).toEqual([{ file, code: "ELOOP" }]);
  expect(await eraseRememberedCopies(dir, [FACT])).toMatchObject({ file, memoryIds: [FACT.id] });
  expect(lstatSync(file).isSymbolicLink()).toBe(true);
  expect(await readFile(target, "utf8")).toBe(before);
});

it("still erases from a file that is no link", async () => {
  const traces = await findBrainTraces([dir], { facts: [FACT], said: [], sessionIds: ["s1"] });
  expect(traces).toMatchObject({ failed: [], matched: 1 });
  expect(await eraseRememberedCopies(dir, [FACT])).toBeUndefined();
  expect(await readFile(file, "utf8")).not.toContain(FACT.content);
});
