// `omega help --all` lists every command family and subcommand that runs: nothing is left to an unlisted
// `--internal` view, which stays as an alias of `--all`.
import { describe, expect, it, vi } from "vitest";
import { publicHelpFamilies, unknownCommandHint } from "./help-public.js";
import { familyHelpFilter } from "./help-family-filter.js";
import { main } from "./index.js";

async function capture(args: string[]): Promise<string> {
  let output = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    output += chunk.toString();
    return true;
  });
  const exitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    await main(args);
  } finally {
    write.mockRestore();
    process.exitCode = exitCode;
  }
  return output;
}

const FORMERLY_INTERNAL = [
  "account", "agent-mailbox", "attribute", "bench", "blueprint", "code-worker", "delegated-work", "experiment", "first-run", "gaia", "learn",
  "living-agents", "orchestrate", "os", "personal", "portable", "prototype", "realtime", "runtime-session", "speech-provider", "worker-runtime", "workers"
];
const FORMERLY_DROPPED: readonly (readonly [string, string])[] = [
  ["context", "repair-optimize"], ["context", "repair-rehearse"], ["context", "repair-apply"], ["context", "repair-policy-promote"],
  ["schema", "agent-interaction-protocol"], ["schema", "runtime-adapter"],
  ["learning", "feedback-from-trace-trend"], ["learning", "runbook-list"], ["learning", "release-checklist-list"], ["learning", "skill-list"],
  ["release", "a2a-trust-remediation"], ["runtime-adapter", "review"], ["runtime-adapter", "invocation-update"],
  ["proof", "summary"], ["proof", "get"]
];

describe("omega help --all lists every command", () => {
  it("names each formerly internal family", async () => {
    const text = await capture(["help", "--all"]);
    const shown = new Set(text.split("\n").flatMap((line) => /^\s*omega ([a-z][a-z0-9-]*)/u.exec(line)?.[1] ?? []));
    expect(FORMERLY_INTERNAL.filter((family) => !shown.has(family))).toEqual([]);
    expect(FORMERLY_INTERNAL.filter((family) => !publicHelpFamilies().includes(family))).toEqual([]);
  });

  it("names each subcommand it used to drop from public families", async () => {
    const text = await capture(["help", "--all"]);
    const missing = FORMERLY_DROPPED.filter(([family, sub]) => !new RegExp(`^\\s*omega ${family} (?:[a-z-]+\\|)*${sub}(?:\\||\\s|$)`, "mu").test(text));
    expect(missing).toEqual([]);
  });

  it("says nothing about internal or experimental commands", async () => {
    const text = await capture(["help", "--all"]);
    expect(text).not.toMatch(/\b(internal|experimental) commands?\b/iu);
  });

  it("lists omega models and omega model list|catalog with a usage line", async () => {
    const text = await capture(["help", "--all"]);
    expect(text).toMatch(/^\s*omega models\b/mu);
    expect(text).toMatch(/^\s*omega model (?:list|catalog)\b/mu);
  });

  it("names omega --version and -v, which run (cli-main.ts) and have no family line", async () => {
    const text = await capture(["help", "--all"]);
    expect(text).toContain("omega --version (or -v)");
  });

  it("keeps --internal as an alias that prints exactly what --all prints", async () => {
    expect(await capture(["help", "--internal"])).toBe(await capture(["help", "--all"]));
  });

  it("shows a formerly dropped subcommand on its family's own --help, with or without --internal", async () => {
    const plain = await capture(["context", "--help"]);
    expect(plain).toContain("repair-apply");
    const alias = await capture(["context", "--help", "--internal"]);
    expect(alias).toContain("repair-apply");
    expect(familyHelpFilter("context")?.("  omega context repair-apply x\n") ?? "  omega context repair-apply x\n").toContain("repair-apply");
  });

  it("suggests a formerly internal family for a typo", () => {
    expect(unknownCommandHint("benhc")).toContain("omega bench");
    expect(unknownCommandHint("workrs")).toContain("omega workers");
  });
});
