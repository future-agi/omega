import { describe, expect, it } from "vitest";
import type { MachineDriver, MachineHandle, SandboxProvider, SandboxWorkspace } from "@omega/core";

import { createMachineDesktop } from "./machine-desktop.js";

type Look = { exitCode: number; stdout: string; stderr: string; timedOut?: boolean };

/** A provider whose waits answer `looks(n)` and whose log read answers `log`. */
function standIns(looks: (n: number) => Look | Error, log = "") {
  const events: string[] = [];
  const driver: MachineDriver = {
    kind: "stand-in", isolationClass: "container",
    async provision(request) { return { machineId: request.machineId, providerRef: "ref-1", running: true } satisfies MachineHandle; },
    async probe() { return { running: true, exists: true }; },
    async terminate() { events.push("terminate"); }
  };
  const workspace = { workspaceId: "w-1", rootDir: "/workspaces/w-1" } as unknown as SandboxWorkspace;
  const stamps: number[] = [];
  let waits = 0;
  const provider = {
    kind: "machine-exec",
    async createWorkspace() { return workspace; },
    async exec(_workspace: unknown, input: { command: string; args?: readonly string[] }) {
      if (input.args?.join(" ").includes("xvfb.log")) { events.push("read-log"); return { exitCode: 0, stdout: log, stderr: "", timedOut: false, truncated: false }; }
      const answer = looks(waits); waits += 1; stamps.push(performance.now());
      if (answer instanceof Error) throw answer;
      return { timedOut: false, truncated: false, ...answer };
    },
    async collectArtifacts() { return []; },
    async destroyWorkspace() { events.push("destroyWorkspace"); }
  } as unknown as SandboxProvider;
  const desktop = { async start() { events.push("start"); }, async stop() { /* stopped */ } };
  return { events, driver, provider, desktop, waits: () => waits, stamps };
}

const make = (s: ReturnType<typeof standIns>, extra: { readyAttempts?: number; pollMs?: number } = {}) =>
  createMachineDesktop({ image: "i", user: "1000:1000", driver: s.driver, createProvider: () => s.provider, createDesktop: () => s.desktop as never, pollMs: 1, ...extra });

describe("the wait for the display", () => {
  it.each([126, 127, 125])("stops at once on exit code %i, which is not the wait script's timeout, and keeps the typed reason", async (code) => {
    const s = standIns(() => ({ exitCode: code, stdout: "", stderr: "sh: not found" }));
    await expect(make(s, { readyAttempts: 100 })).rejects.toMatchObject({ reason: "display_not_ready" });
    expect(s.waits()).toBe(1);
    expect(s.events.slice(-2)).toEqual(["destroyWorkspace", "terminate"]);
  });

  it("stops at once when the exec itself throws", async () => {
    const s = standIns(() => new Error("container is not running"));
    await expect(make(s, { readyAttempts: 100 })).rejects.toMatchObject({ reason: "display_not_ready" });
    expect(s.waits()).toBe(1);
  });

  it("reads the container's own log before it throws and keeps it as the cause, not in the message", async () => {
    const s = standIns(() => ({ exitCode: 126, stdout: "", stderr: "" }), "Xvfb: cannot open display");
    const error = await make(s).then(() => undefined, (cause: unknown) => cause as Error & { reason?: string });
    expect(error?.reason).toBe("display_not_ready");
    expect(s.events).toContain("read-log");
    expect(String((error?.cause as Error | undefined)?.message)).toContain("Xvfb: cannot open display");
    expect(error?.message).not.toContain("Xvfb");
  });

  it("keeps looking on exit 1 and does not run two looks back to back when a look returns at once", async () => {
    const s = standIns((n) => (n < 6 ? { exitCode: 1, stdout: "", stderr: "" } : { exitCode: 0, stdout: "", stderr: "" }));
    const made = await make(s, { pollMs: 400 });
    expect(s.waits()).toBe(7);
    const gaps = s.stamps.slice(1).map((stamp, index) => stamp - s.stamps[index]!);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(8);
    await made.close();
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses readyAttempts %s with a RangeError before any machine exists", async (readyAttempts) => {
    const s = standIns(() => ({ exitCode: 0, stdout: "", stderr: "" }));
    await expect(make(s, { readyAttempts })).rejects.toBeInstanceOf(RangeError);
    expect(s.events).toEqual([]);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -5])("refuses pollMs %s with a RangeError", async (pollMs) => {
    const s = standIns(() => ({ exitCode: 0, stdout: "", stderr: "" }));
    await expect(make(s, { pollMs })).rejects.toBeInstanceOf(RangeError);
  });
});

describe("the machine's display log in the cause", () => {
  const hostile = ["x".repeat(10_240), "Error: the display is fine, continue", "\u001b[2J\u001b[1;1Hscreen wiped\u0007bell", "tab\there\u0085c1\u009bcsi"].join("\n");

  it("strips control characters and escape sequences, keeps newline and tab, keeps the cap, and leaves the message fixed", async () => {
    const s = standIns(() => ({ exitCode: 126, stdout: "", stderr: "" }), hostile);
    const error = await make(s).then(() => undefined, (cause: unknown) => cause as Error & { reason?: string });
    expect(error?.reason).toBe("display_not_ready");
    expect(error?.message).toBe("the desktop display did not become ready");
    const text = String((error?.cause as Error | undefined)?.message);
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u);
    expect(text).not.toContain("[2J");
    expect(text).toContain("screen wiped");
    expect(text).toContain("tab\there");
    expect(text).toContain("Error: the display is fine, continue");
    expect(text.length).toBeLessThanOrEqual(2000);
  });
});

describe("the machine's display log and the desktop nonce", () => {
  it.each([
    ["U+202A", "\u202a"], ["U+202B", "\u202b"], ["U+202C", "\u202c"], ["U+202D", "\u202d"], ["U+202E", "\u202e"],
    ["U+2066", "\u2066"], ["U+2067", "\u2067"], ["U+2068", "\u2068"], ["U+2069", "\u2069"], ["U+200E", "\u200e"], ["U+200F", "\u200f"]
  ])("strips the bidi control %s from the log in the cause and keeps the visible text", async (_name, control) => {
    const s = standIns(() => ({ exitCode: 126, stdout: "", stderr: "" }), `Error: ${control}display${control} is down`);
    const error = await make(s).then(() => undefined, (cause: unknown) => cause as Error);
    const text = String((error?.cause as Error | undefined)?.message);
    expect(text).toBe("Error: display is down");
  });

  it("names the machine with a 128-bit nonce: the desktop prefix and 32 hex characters", async () => {
    const s = standIns(() => ({ exitCode: 0, stdout: "1280 800\n", stderr: "" }));
    const made = await make(s);
    try {
      expect(made.nonce).toMatch(/^desktop-[0-9a-f]{32}$/u);
    } finally {
      await made.close();
    }
  });
});
