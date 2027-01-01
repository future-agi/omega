import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cooldownsIn, waitCeilingMs, waitChoice } from "./limit-wait.js";
import { resolveExplicitRetryWindowMs } from "./retry-policy.js";

const NOW = new Date(2026, 5, 15, 12, 10).getTime(),
  MINUTE = 60_000,
  HOUR = 60 * MINUTE,
  DAY = 24 * HOUR;
let folder = "",
  file = "";
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "omega-cooldowns-"));
  file = path.join(folder, "deeper", "limits.json");
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("limits that still last", () => {
  it("holds one model back and lets the others of its provider through", () => {
    cooldownsIn(file).note({ vendor: "anthropic", model: "opus", until: NOW + HOUR }, NOW);
    const later = cooldownsIn(file); // another turn, another window
    expect(later.until("anthropic", "opus", NOW)).toBe(NOW + HOUR);
    expect(later.until("anthropic", "haiku", NOW)).toBeUndefined();
    expect(later.until("openai", "opus", NOW)).toBeUndefined();
  });

  it("holds all models back when the provider itself is used up, until the later of both ends", () => {
    const limits = cooldownsIn(file);
    limits.note({ vendor: "anthropic", until: NOW + HOUR }, NOW);
    limits.note({ vendor: "anthropic", model: "opus", until: NOW + 3 * HOUR }, NOW);
    expect(limits.until("anthropic", "haiku", NOW)).toBe(NOW + HOUR);
    expect(limits.until("anthropic", "opus", NOW)).toBe(NOW + 3 * HOUR);
    expect(limits.until("anthropic", "opus", NOW + 2 * HOUR)).toBe(NOW + 3 * HOUR);
    expect(limits.until("anthropic", "haiku", NOW + HOUR)).toBeUndefined();
  });

  it("takes the newest time that the provider named, also an earlier one", () => {
    const limits = cooldownsIn(file);
    limits.note({ vendor: "openai", model: "gpt", until: NOW + 5 * HOUR }, NOW);
    limits.note({ vendor: "openai", model: "gpt", until: NOW + MINUTE }, NOW);
    expect(limits.until("openai", "gpt", NOW)).toBe(NOW + MINUTE);
  });

  it("forgets a limit as soon as the model answers, and keeps that of another model", () => {
    const limits = cooldownsIn(file);
    for (const model of [undefined, "opus", "haiku"])
      limits.note(
        { vendor: "anthropic", ...(model === undefined ? {} : { model }), until: NOW + HOUR },
        NOW,
      );
    limits.answered("anthropic", "opus", NOW);
    expect(limits.until("anthropic", "opus", NOW)).toBeUndefined();
    expect(limits.until("anthropic", "haiku", NOW)).toBe(NOW + HOUR);
  });

  it("reads a file that is broken, foreign or full of nonsense as no limit", () => {
    const limits = cooldownsIn(file);
    limits.note({ vendor: "openai", until: NOW + HOUR }, NOW);
    for (const text of [
      "{",
      "{}",
      "null",
      JSON.stringify([
        null,
        5,
        { vendor: "openai" },
        { vendor: "openai", until: "soon" },
        { vendor: "openai", until: NOW + 400 * DAY },
        { vendor: "openai", until: NOW - 1 },
      ]),
    ]) {
      writeFileSync(file, text);
      expect(limits.until("openai", "gpt", NOW), text).toBeUndefined();
    }
    limits.note({ vendor: "openai", until: NOW + HOUR }, NOW);
    expect(limits.until("openai", "gpt", NOW)).toBe(NOW + HOUR);
  });

  it("writes names and times only, for the person alone, and stays small", () => {
    const limits = cooldownsIn(file);
    for (let index = 0; index < 130; index += 1)
      limits.note({ vendor: "gateway", model: `m${index}`, until: NOW + HOUR }, NOW);
    const listed = JSON.parse(readFileSync(file, "utf8")) as object[];
    expect(listed).toHaveLength(100);
    expect(listed.at(-1)).toEqual({ vendor: "gateway", model: "m129", until: NOW + HOUR });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
  });

  it("goes on without a disk that takes a note", () => {
    writeFileSync(path.join(folder, "deeper"), "a file where the folder would be");
    const limits = cooldownsIn(file);
    expect(() => limits.note({ vendor: "openai", until: NOW + HOUR }, NOW)).not.toThrow();
    expect(limits.until("openai", "gpt", NOW)).toBeUndefined();
  });
});

describe("how long the chat waits by itself", () => {
  const work = { isCutOff: true, isOnPlan: true, needsPerson: false },
    plan = (until: number) => ({ why: "plan used up" as const, until });

  it("is what --retry-window says, else the setting, else nothing that anybody said", () => {
    const flag = (...value: string[]) => resolveExplicitRetryWindowMs(["--retry-window", ...value]);
    expect(waitCeilingMs(flag("7200"), 60)).toBe(2 * HOUR);
    expect(waitCeilingMs(flag("0"), 60)).toBe(0);
    expect(waitCeilingMs(resolveExplicitRetryWindowMs([]), 3 * 24 * 3600)).toBe(3 * DAY);
    expect(waitCeilingMs(undefined, 9e9)).toBe(8 * DAY);
    for (const setting of [undefined, null, "60", -1, Number.NaN])
      expect(waitCeilingMs(undefined, setting)).toBeUndefined();
  });

  it("bounds what happens alone, and leaves a longer wait to the person", () => {
    expect(waitChoice(plan(NOW + 2 * HOUR), { ...work, ceilingMs: HOUR }, NOW)).toEqual({
      kind: "wait",
      label: "Go on by itself at 14:10",
      until: NOW + 2 * HOUR,
    });
    expect(waitChoice(plan(NOW + HOUR), { ...work, ceilingMs: HOUR }, NOW)).toMatchObject({
      marked: true,
      byItself: true,
    });
    expect(waitChoice(plan(NOW + MINUTE), { ...work, ceilingMs: 0 }, NOW)).not.toHaveProperty(
      "byItself",
    );
    expect(waitChoice(plan(NOW + 2 * DAY), { ...work, ceilingMs: 3 * DAY }, NOW)).toMatchObject({
      marked: true,
      byItself: true,
    });
    expect(waitChoice(plan(NOW + 2 * HOUR), { ...work, ceilingMs: undefined }, NOW)).toMatchObject({
      byItself: true,
    });
  });
});

it("brings nothing but node's own modules and small ones of the chat to the first screen, which loads it", async () => {
  const seen = new Set<string>(),
    queue = [new URL("./limit-wait.ts", import.meta.url).pathname];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, from = ""] of readFileSync(file, "utf8").matchAll(
      /^(?:import|export) (?!type\b)[^;]*?from "([^"]+)";/gmu,
    )) {
      expect(from, `${path.basename(file)} loads ${from}`).not.toMatch(/^@omega\//u);
      if (from.startsWith("."))
        queue.push(path.resolve(path.dirname(file), from.replace(/\.js$/u, ".ts")));
    }
  }
  expect(seen.size).toBeGreaterThan(1);
});
