import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { expect, it, onTestFinished, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { captureOutput, parseJsonLines, scriptedLines } from "./organism-acceptance-fixtures/io.js";

const fault = vi.hoisted(() => ({ target: "", attempts: 0 }));
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (from: Parameters<typeof actual.renameSync>[0], to: Parameters<typeof actual.renameSync>[1]) => {
      if (to === fault.target) {
        fault.attempts += 1;
        throw Object.assign(new Error("fixture preferences rename failed"), { code: "EIO" });
      }
      return actual.renameSync(from, to);
    }
  };
});

it.each([
  ["missing", "status", "text"],
  ["missing", "status", "json"],
  ["empty", "status", "text"],
  ["empty", "status", "json"],
  ["missing", "on", "text"],
  ["missing", "on", "json"],
  ["empty", "off", "text"],
  ["empty", "off", "json"]
] as const)("line-mode --no-auto-compact with %s preferences: /compact --auto %s (%s)", async (prefs, action, format) => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-compact-auto-line-"));
  onTestFinished(() => {
    fault.target = "";
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  vi.stubEnv("OMEGA_TUI_AUTO_COMPACT", undefined);
  const omegaHome = path.join(root, "omega-home");
  const workspace = path.join(root, "workspace");
  const storePath = path.join(omegaHome, "tui-preferences.json");
  vi.stubEnv("OMEGA_HOME", omegaHome);
  mkdirSync(workspace);
  mkdirSync(omegaHome);
  if (prefs === "empty") writeFileSync(storePath, "{}", { mode: 0o600 });
  fault.target = storePath;
  fault.attempts = 0;

  const output = captureOutput();
  const generate = vi.fn(async () => ({ content: "fixture" }));
  const code = await chatCommand(["--no-tui", "--no-auto-compact", "--model", "fixture-compact", "--session", "compact-auto-line"], {
    stdout: output.stdout,
    stdin: scriptedLines([`/compact --auto ${action}${format === "json" ? " --json" : ""}`, "/exit"]),
    isTty: false,
    workspace,
    env: { HOME: root, OMEGA_HOME: omegaHome, OMEGA_BRAIN_DIR: path.join(root, "brain") },
    provider: { id: "fixture-compact", supports: ["text"], generate },
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore()
  });

  expect(code, output.text()).toBe(0);
  expect(generate).not.toHaveBeenCalled();
  expect(fault.attempts).toBe(action === "status" ? 0 : 1);
  if (prefs === "empty") expect(readFileSync(storePath, "utf8")).toBe("{}");
  else expect(existsSync(storePath)).toBe(false);

  if (format === "json") {
    expect(parseJsonLines(output.text(), '{"autoCompact":')).toEqual([{ autoCompact: {
      protocol: "omega-chat-auto-compact/v1", action, available: true, optedIn: false, effective: false, disabledForInvocation: true,
      ...(action === "status" ? {} : { saved: false }), storePath
    } }]);
  } else {
    const receipt = {
      status: `auto-compact: off for this session (--no-auto-compact overrides the saved opt-in) — 90% context pressure asks "compact now?" (answer with /compact) · saved preference: off (${storePath})`,
      on: `couldn't save the auto-compact opt-in (write to ${storePath} failed) — the TUI keeps asking at 90%.`,
      off: `couldn't update ${storePath} — the saved opt-in is unchanged.`
    }[action];
    expect(output.text()).toContain(`\n  ${receipt}\n`);
  }
}, 30_000);

it("on a 32k window a third of a chat is not taken for a full one: tools that are not sent are not counted", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-compact-auto-line-"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const omegaHome = path.join(root, "omega-home");
  vi.stubEnv("OMEGA_HOME", omegaHome);
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const output = captureOutput();
  const code = await chatCommand(["--no-tui", "--model", "fixture-compact", "--session", "compact-small-window"], {
    stdout: output.stdout,
    stdin: scriptedLines([...Array.from({ length: 6 }, (_, turn) => `${turn}: ${"some words to read ".repeat(170)}`), "/exit"]),
    isTty: false,
    workspace,
    env: { HOME: root, OMEGA_HOME: omegaHome, OMEGA_BRAIN_DIR: path.join(root, "brain") },
    provider: { id: "fixture-compact", supports: ["text"], limits: { contextTokens: { value: 32_768, source: "probe" } }, generate: async () => ({ content: "fixture" }) },
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore()
  });
  expect(code, output.text()).toBe(0);
  expect(output.text()).toContain("fixture");
  expect(output.text()).not.toMatch(/auto-compacting|context \d+% full/u);
}, 60_000);
