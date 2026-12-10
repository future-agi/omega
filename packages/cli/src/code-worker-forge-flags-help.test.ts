/**
 * Lead ruling 155, R-3: `omega code-worker --help` lists every forge flag the worker reads, through the help
 * inventory (family-inventories/code-worker.ts, which `omega help --internal` renders too). The flags are not a hand
 * list: each run below drives `runCodeWorkerChatRuntime` with an argument list that records every string the runtime
 * looks up in it (`includes`, `indexOf`, `lastIndexOf`), once with the governed forge and once without, so a forge
 * flag the runtime starts reading without a help entry turns this red. A flag read with `indexOf` (as `valueAfter`
 * reads a flag's value) is never taken as the task. Deterministic and offline: a model that answers "done" at once.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it, vi } from "vitest";
import { VersionedFileForgedToolStore, type AgentSpec, type ModelProvider, type ModelResponse } from "@omega/core";
import { codeWorkerTaskFromArgs } from "./code-worker-chat-setup.js";
import { runCodeWorkerChatRuntime } from "./code-worker-chat-runtime.js";
import { codeWorkerCommand } from "./code-worker-command.js";
import { CODE_WORKER_COMMANDS, renderFamilyReference } from "./family-command-lines.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";

const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

interface Lookups {
  readonly lookedUp: Set<string>;
  /** Looked up with `indexOf` or `lastIndexOf`: the way a flag's value is read. */
  readonly byIndex: Set<string>;
}

/** The argument list, recording every string looked up in it. */
function recordingArgs(args: readonly string[], seen: Lookups): readonly string[] {
  return new Proxy([...args], {
    get(target, key, receiver) {
      if (key === "includes" || key === "indexOf" || key === "lastIndexOf") {
        return (value: unknown, from?: number): unknown => {
          if (typeof value === "string") {
            seen.lookedUp.add(value);
            if (key !== "includes") seen.byIndex.add(value);
          }
          return (target[key] as (value: unknown, from?: number) => unknown).call(target, value, from);
        };
      }
      return Reflect.get(target, key, receiver) as unknown;
    }
  });
}

const done: ModelProvider = {
  id: "scripted",
  supports: ["text"],
  async generate(): Promise<ModelResponse> {
    return { content: "done" };
  }
};
const agent: AgentSpec = { id: "member-b", name: "B", instructions: "Do the task.", model: "scripted" };
const ORGANS_OFF = ["adversarial-verify", "context-rot", "curiosity", "deep-context", "embodiment", "memory", "pressure", "spend", "tool-skill"].map((organ) => `--no-${organ}`);

/** True when `text` has `flag` as a whole option word (so `--forge-governed` is not found inside `--no-forge-governed`). */
function listsFlag(text: string, flag: string): boolean {
  return new RegExp(`(^|[\\s\\[|])${flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=[\\s\\]|]|$)`, "m").test(text);
}

describe("omega code-worker --help lists the forge flags the worker reads (lead ruling 155, R-3)", () => {
  it("every forge flag runCodeWorkerChatRuntime looks up is in the help inventory and in omega code-worker --help", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const seen: Lookups = { lookedUp: new Set(), byIndex: new Set() };
    const dir = mkdtempSync(join(tmpdir(), "omega-cw-forge-help-"));
    tmpDirs.push(dir);
    const trustedHome = mkdtempSync(join(tmpdir(), "omega-cw-forge-help-home-"));
    tmpDirs.push(trustedHome);
    recordDirectoryTrustDecision({ workspaceRoot: dir, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: trustedHome } });
    const storePath = join(dir, "forged-tools.json");
    new VersionedFileForgedToolStore(storePath).save([]);
    for (const args of [[...ORGANS_OFF, "--forged-tool-store", storePath, "--forge-governed"], [...ORGANS_OFF]]) {
      await runCodeWorkerChatRuntime({
        args: recordingArgs(args, seen),
        task: "Say done.",
        sandboxRoot: dir,
        provider: done,
        agent,
        // The operator trusted the directory: a directory with no decision is reduced, and the forge is not built.
        env: { OMEGA_OFFLINE: "1", OMEGA_HOME: trustedHome },
        terminal: { stdin: new PassThrough(), stdout: new PassThrough() }
      });
    }
    const forgeFlags = [...seen.lookedUp].filter((flag) => flag.startsWith("--") && flag.includes("forge")).sort();
    expect(forgeFlags).toEqual(["--forge-governed", "--forge-tools-in-process", "--forged-tool-store", "--no-forge-governed", "--no-forge-tools"]);

    let help = "";
    expect(await codeWorkerCommand(["--help"], { stdout: { write: (chunk: string | Uint8Array) => ((help += String(chunk)), true) } })).toBe(0);
    const inventory = renderFamilyReference(CODE_WORKER_COMMANDS);
    const chatLine = CODE_WORKER_COMMANDS.lines.find((line) => line.usage.startsWith("omega code-worker chat "))?.usage ?? "";
    for (const flag of forgeFlags) {
      expect({ flag, inChatUsage: listsFlag(chatLine, flag), inInventory: listsFlag(inventory, flag), inHelp: listsFlag(help, flag) }).toEqual({
        flag,
        inChatUsage: true,
        inInventory: true,
        inHelp: true
      });
    }

    // A forge flag read for its value is never the task.
    const valueFlags = forgeFlags.filter((flag) => seen.byIndex.has(flag));
    expect(valueFlags).toEqual(["--forged-tool-store"]);
    for (const flag of valueFlags) {
      expect(await codeWorkerTaskFromArgs([flag, "value.json", "the task"], {}), flag).toBe("the task");
    }
  }, 120_000);

  it("the help lists no forge-related flag the worker does not read: --permission-store and --forge-tools stay out", async () => {
    let help = "";
    await codeWorkerCommand(["--help"], { stdout: { write: (chunk: string | Uint8Array) => ((help += String(chunk)), true) } });
    // omega code-worker reads no permission store (the forged-tool approver reads no grant), and its forge is on by
    // default, so `--forge-tools` (an `omega chat` flag) does nothing here.
    expect(listsFlag(help, "--permission-store")).toBe(false);
    expect(listsFlag(help, "--forge-tools")).toBe(false);
  });
});
