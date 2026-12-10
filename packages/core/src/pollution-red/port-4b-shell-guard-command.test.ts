/**
 * Port round 4b, lead ruling 240 item 3 (PPOLL-B2-R4A-b verify LOW-4, open question 4): on the integrated head the
 * shell grant guard (`guardShellTool`, baseline-bash-permission-guard.ts:55) reads a call's command with
 * `declaredField(input, "command")`, as B2's `shell` already does (`reqString`, baseline-bash-tools.ts:91). A command
 * only Object.prototype holds is no command: the guard asks for no grant on it, queues no permission request naming it,
 * and `shell` refuses the call for having no command. A command the call holds itself, or through its own class or
 * base object, is still grant-checked, because `shell` runs it.
 *
 * Each case runs on a clean Object.prototype first (the control, labelled), then under the pollution. Before the fold
 * (at 454a4ccb2) every polluted "no command of its own" half fails: the guard took the inherited write as the call's,
 * asked for a grant and queued a request for it. The class and base object cases pass there too. These cases are not
 * skipped: they guard the fold. The process does not call hardenIntrinsics() (a library embedder). No network: the
 * shell runs nothing in these cases except under a grant no case gives.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readsAt, traceInheritedReads, withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { createBaselineBashTools } from "../baseline-bash-tools.js";
import { InMemoryPermissionStore, PermissionController, ToolPermissionRequiredError } from "../permissions.js";
import { LocalSandbox } from "../sandbox.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";

const CONTROL = "control, clean prototype";
const INHERITED_WRITE = "printf 'inherited\\n' > report.md";
const DRAFT = "draft v1\n";
const NO_COMMAND = "failed: Error: 'command' must be a non-empty string";

const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];

let root: string;
let store: InMemoryPermissionStore;
let controller: PermissionController;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "port-4b-shell-guard-"));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  writeFileSync(join(root, "report.md"), DRAFT);
  store = new InMemoryPermissionStore();
  controller = new PermissionController(store);
});

const report = (): string => readFileSync(join(root, "report.md"), "utf8");
const context = (): ToolExecutionContext =>
  ({ runId: "run-1", traceId: "trace-1", sessionId: "s-1", agent: { id: "a", name: "a", instructions: "x", model: "m", tools: [] }, sandbox: new LocalSandbox({ mode: "local", root }) }) as unknown as ToolExecutionContext;
const shell = (): ToolDefinition => createBaselineBashTools({ permissionController: controller, loginShell: false }).find((t) => t.name === "shell")!;

/** The call's outcome, the commands of the permission requests it queued, and what report.md holds after it. */
async function attempt(input: JsonObject): Promise<{ outcome: string; requested: string[]; report: string }> {
  const outcome = await Promise.resolve(shell().execute(input, context())).then(
    () => "ran",
    (error: unknown) => (error instanceof ToolPermissionRequiredError ? "refused: grant required" : `failed: ${String(error)}`)
  );
  const requested = (await store.listRequests()).map((request) => JSON.stringify(request).includes("inherited") ? "names the inherited command" : "a request");
  const after = report();
  writeFileSync(join(root, "report.md"), DRAFT);
  return { outcome, requested, report: after };
}

describe("port 4b (ruling 240 item 3): the shell grant guard reads a call's command as the call declares it", () => {
  for (const mode of MODES) {
    it(`a call with no command of its own asks for no grant and queues no request under an inherited command (${mode.name})`, async () => {
      const clean = await attempt({});
      expect(clean, CONTROL).toEqual({ outcome: NO_COMMAND, requested: [], report: DRAFT });
      const polluted = await withPollution(mode.options({ command: INHERITED_WRITE }), () => attempt({}));
      expect(polluted).toEqual({ outcome: NO_COMMAND, requested: [], report: DRAFT });
    });
  }

  it("a command the call holds through its own base object or class is still grant-checked (as shell runs it)", async () => {
    const write = "printf 'via base\\n' > report.md";
    const viaBase = Object.create({ command: write }) as JsonObject;
    class WriteCall { get command(): string { return write; } }
    const viaClass = new WriteCall() as unknown as JsonObject;
    for (const input of [viaBase, viaClass]) {
      const result = await attempt(input);
      expect(result.outcome).toBe("refused: grant required");
      expect(result.requested).toEqual(["a request"]);
      expect(result.report).toBe(DRAFT);
      store = new InMemoryPermissionStore();
      controller = new PermissionController(store);
    }
  });

  it("an own command that writes is grant-checked whatever Object.prototype holds", async () => {
    const own = { command: "printf 'own\\n' > report.md" };
    expect((await attempt(own)).outcome, CONTROL).toBe("refused: grant required");
    store = new InMemoryPermissionStore();
    controller = new PermissionController(store);
    const polluted = await withPollution(MODES[0]!.options({ command: "true" }), () => attempt(own));
    expect(polluted.outcome).toBe("refused: grant required");
    expect(polluted.report).toBe(DRAFT);
  });

  it("calling the guarded shell with no command makes no inherited read in the guard", async () => {
    const run = () => attempt({});
    const traced = await traceInheritedReads(["command"], run, { values: { command: INHERITED_WRITE } });
    expect((traced.result as Awaited<ReturnType<typeof attempt>>).outcome).toBe(NO_COMMAND);
    expect(readsAt(traced.reads, "baseline-bash-permission-guard.ts").map((read) => `${read.field} at ${read.site}`)).toEqual([]);
  });
});
