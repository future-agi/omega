import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import type { SavedWorkflowDescriptor } from "./saved-workflows.js";
import { resolveTuiSlash } from "./tui/slash.js";
import { createWorkflowGuideSlashCommand, createWorkflowsSlashCommand, formatWorkflows } from "./workflow-guide-surface.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

async function run(line: string, savedWorkflows: readonly SavedWorkflowDescriptor[] = []): Promise<string> {
  const out = capture();
  const registry = new ChatSlashRegistry<undefined>();
  registry.register(createWorkflowsSlashCommand({ io: { stdout: out.stdout }, json: false, getSavedWorkflows: () => savedWorkflows }));
  await expect(registry.dispatch(line, undefined)).resolves.toBe(true);
  return out.text();
}

function digest(text: string): string {
  return `${createHash("sha256").update(text).digest("hex")} ${text.length}`;
}

const FIXTURE: SavedWorkflowDescriptor = {
  command: "/fixture-flow",
  name: "fixture-flow",
  summary: "workflow: Fixture fixture-flow (workspace)",
  scope: "workspace",
  path: "/work/.omega/workflows/fixture-flow.workflow.json",
  workflow: { id: "fixture-flow" } as unknown as AgentWorkflow
};

/**
 * The --json receipt of /workflows and /workflows help as CARRIED (e9bac2e0cb) printed it: the help rewrite is text-only,
 * so these bytes stay pinned (sha256 and length of the raw output, trailing newline included).
 */
const JSON_PINS = {
  empty: "5275af0ee5f5f3071a3cd1867dc4f0c45ec2b501f4ad46cd75bc0faa7d825f7d 4946",
  fixture: "f56587bb35bde3cef9b497ea82693188c33cdb4e3d92716b22df70cefbab64b4 5096"
} as const;

const DOCS_URL = "https://docs.futureagi.com/docs/omega/chat/background-tasks#save-and-fix-a-workflow";

describe("/workflows help leads with saved-workflow tasks", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([undefined, "1"])("prints save, run and fix first, then one setup pointer (OMEGA_MAINTAINER=%s)", async (maintainer) => {
    if (maintainer === undefined) vi.stubEnv("OMEGA_MAINTAINER", "");
    else vi.stubEnv("OMEGA_MAINTAINER", maintainer);
    const text = await run("/workflows help", [FIXTURE]);
    const lines = text.replace(/\n$/u, "").split("\n");

    expect(lines.length).toBeLessThan(20);
    for (const line of lines) {
      if (!line.trimStart().startsWith("https://")) expect(line.length, line).toBeLessThanOrEqual(80);
    }
    const filled = lines.filter((line) => line.trim().length > 0);

    // Leads with the saved-workflow tasks.
    expect(filled[0]).toBe("  Saved workflows: save, run and fix");
    const at = (needle: string): number => {
      const index = filled.findIndex((line) => line.includes(needle));
      expect(index, needle).toBeGreaterThan(0);
      return index;
    };
    // Save: both scopes the loader reads (saved-workflows.ts), the accepted format, and how to restart chat.
    const save = at(".omega/workflows/<name>.workflow.json");
    expect(filled[save]).toMatch(/^ {2}Save {5}\.omega\/workflows\/<name>\.workflow\.json/u);
    at("$OMEGA_HOME/workflows/<name>.workflow.json (default ~/.omega)");
    at("the JSON that `omega workflow run` accepts");
    at("/exit and start");
    // Run and follow: the slash command, what it prints, and the task commands saved-workflow-lane.ts names.
    const runLine = at("/<name> [input] prints \"Started background workflow bg-1: ...\"");
    at("/task bg-1 shows steps and errors");
    at("/tasks lists every task");
    // Approve: the one-wait form, how to reject, and --approval when several approvals wait (saved-workflow-lane.ts).
    const approve = at("/workflow-approve bg-1 [--reject --reason <why>] decides one wait");
    at("with several waits, /task bg-1 lists them: add --approval <id>");
    // Why it failed, and the fix: the inventory names a step only when one was recorded, a refusal from the
    // background runtime carries no hint, and the loader skips a wrong suffix without a note.
    const failed = at("\"bg-1 failed\" (plus \"at <step>\" when known)");
    at("\"Workflow not started: /<name> (<reason>)\"; most add a fix hint");
    const fix = at("omega workflow validate <file>");
    at("omega chat --no-tui prints startup skip notes");
    at("check the directory and the .workflow.json suffix");
    expect(save).toBeLessThan(runLine);
    expect(runLine).toBeLessThan(approve);
    expect(approve).toBeLessThan(failed);
    expect(failed).toBeLessThan(fix);

    // Exactly one pointer to the setup guides and the full receipt, after the tasks, and one docs link.
    const pointers = filled.filter((line) => line.includes("/workflows --json"));
    expect(pointers).toEqual(["  Setup guides: /recipe list; full receipt (JSON): /workflows --json"]);
    expect(filled.indexOf(pointers[0]!)).toBeGreaterThan(fix);
    expect(filled.filter((line) => line.includes("https://"))).toEqual([`  ${DOCS_URL}`]);

    // The generic receipt is not inlined.
    for (const gone of ["receipt        omega-chat-workflows/v0", "review loop    /diff", "    categories:", "first-run-setup"]) {
      expect(text).not.toContain(gone);
    }
    for (const word of [/\bnow\b/iu, /\bnever\b/iu, /\buntil\b/iu, /\byet\b/iu, /\balways\b/iu, /\bhosted\b/iu, /\bunchanged\b/iu, /\bremains\b/iu, /\bno longer\b/iu]) {
      expect(text).not.toMatch(word);
    }
  });

  it("points at /recipe list, which prints the setup guides as text in line mode and the full-screen terminal", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createWorkflowGuideSlashCommand({ io: { stdout: out.stdout }, json: false }));
    await expect(registry.dispatch("/recipe list", undefined)).resolves.toBe(true);
    expect(out.text()).toContain("  workflow guides:");
    expect(out.text()).toContain("/workflow context-diff");
    // The full-screen composer answers /workflow itself (the routing card) but passes /recipe through to this command.
    expect(resolveTuiSlash("/recipe list")).toEqual({ kind: "passthrough", text: "/recipe list" });
  });

  it("keeps the /workflows --json and /workflows help --json bytes", async () => {
    const empty = await run("/workflows --json");
    expect(await run("/workflows help --json")).toBe(empty);
    expect(digest(empty)).toBe(JSON_PINS.empty);
    expect(formatWorkflows(true, undefined, [], { help: true })).toBe(empty);

    const fixture = await run("/workflows --json", [FIXTURE]);
    expect(await run("/workflows help --json", [FIXTURE])).toBe(fixture);
    expect(digest(fixture)).toBe(JSON_PINS.fixture);
  });
});
