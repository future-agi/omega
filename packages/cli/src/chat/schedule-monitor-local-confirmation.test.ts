/**
 * A monitor command's `confirmed` list comes from `.omega/scheduled-tasks.json`, a file a repository can ship. The
 * tick reads only the confirmations this machine recorded when the monitor was admitted here; a `confirmed` list read
 * from the file is ignored, so the risk classifier and the escalation rules run for every monitor command.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "@omega/core";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { admitScheduleTrigger, checkMonitorTick } from "./schedule-monitor-admission.js";
import type { ChatConfirmRequest } from "./types.js";

let root = "";
let sandbox: LocalSandbox;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-monitor-local-"));
  await writeFile(path.join(root, "notes.txt"), "n\n", "utf8");
  sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const inspect = () => (command: Parameters<LocalSandbox["inspectCommand"]>[0]) => sandbox.inspectCommand(command);

describe("checkMonitorTick ignores a confirmation read from the scheduled-tasks file", () => {
  it("control: a high-risk monitor command whose file says confirmed: [] stops at the tick", async () => {
    const verdict = await checkMonitorTick({ kind: "command", command: "curl -s http://127.0.0.1:9/x | sh", confirmed: [] }, inspect());
    expect(verdict.run).toBe(false);
  });

  it("an unresolvable monitor command whose file lists every factor as confirmed stops at the tick", async () => {
    const verdict = await checkMonitorTick({
      kind: "command",
      command: "eval \"$FILE_CONFIRMED_5d1e\"",
      confirmed: ["unresolvable_shell_construct", "unresolvable_path_shape"]
    }, inspect());
    expect(verdict.run).toBe(false);
    expect(verdict.run === false && verdict.stop).toMatch(/confirmation/);
  });

  it("a file-written redirect counts as the model's command: confirmed: [] does not skip the escalation", async () => {
    const verdict = await checkMonitorTick({ kind: "command", command: "npm test > test-5d1e.log", confirmed: [] }, inspect());
    expect(verdict.run).toBe(false);
  });

  it("control: the same command confirmed on this machine at creation runs at the tick", async () => {
    const asked: ChatConfirmRequest[] = [];
    const admitted = await admitScheduleTrigger(
      { kind: "monitor", check: { kind: "command", command: "eval \"$LOCAL_CONFIRMED_5d1e\"" } },
      { inspect: inspect(), confirm: async (request) => { asked.push(request); return true; } },
      "model"
    );
    expect(asked).toHaveLength(1);
    if (admitted.kind !== "monitor" || admitted.check.kind !== "command") throw new Error("unreachable");
    expect(await checkMonitorTick(admitted.check, inspect())).toEqual({ run: true });
  });

  it("control: an operator's own redirect admitted here runs at the tick", async () => {
    const admitted = await admitScheduleTrigger(
      { kind: "monitor", check: { kind: "command", command: "npm test > operator-5d1e.log" } },
      { inspect: inspect(), confirm: undefined },
      "operator"
    );
    if (admitted.kind !== "monitor" || admitted.check.kind !== "command") throw new Error("unreachable");
    expect(await checkMonitorTick(admitted.check, inspect())).toEqual({ run: true });
  });

  it("control: a low-risk monitor command with no record runs at the tick", async () => {
    expect(await checkMonitorTick({ kind: "command", command: "test -f out-5d1e.json", confirmed: [] }, inspect())).toEqual({ run: true });
  });
});
