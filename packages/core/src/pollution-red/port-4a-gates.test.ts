/**
 * P-POLL B2 on port round 4a: the gates L02-F01, L02-F04, L02-TOOLKIT and L01-F1b brought in read their options,
 * annotations and run ids as own properties only. With a field set on Object.prototype, and no own property of that
 * name on the caller's object, each gate below decided as if the caller had set it:
 *
 * - fetch_url's destination guard (L02-F01) took an inherited `fetchUrlAllow`, `hosts` or `schemes`, and fetched a
 *   loopback server or a file outside the sandbox root; an inherited `networkApproval` made it never ask;
 * - the shell and edit_file grant check (L02-F04) took an inherited `permissionEnforcement: false`,
 *   `approvalRiskThreshold` or `shellApproval` / `editApproval`, and ran a write with no grant;
 * - the toolkit's approvals (L02-TOOLKIT) took an inherited `approval` on a component's annotations (a composite of a
 *   destructive tool no longer asked, and ran it outside a run), an inherited `annotations` (a governed registry took
 *   a tool with none), and an inherited `forgedToolApproval` or sync `approval` (a governed member's forged tools
 *   never asked);
 * - a workflow run that names no organization (L01-F1b) ran its steps under an inherited `orgId`, so the runtime tool
 *   journal keyed them under that organization and replayed its journaled result; so did `session.runWorkflow` of a
 *   session built with no `orgId` (the OmegaSession constructor read it through the chain);
 * - the file tools' and terminal_exec's grant check and approvals (createCorePersonalTools, reached through the
 *   governed toolkit and createCoreAgentToolkit) took an inherited `permissionEnforcement: false`,
 *   `approvalRiskThreshold`, `terminalApproval`, `fileWriteApproval`, `fileDeleteApproval` or `terminalExecShellLines`.
 *
 * A last group (no pollution) pins that these factories fail closed for options that are not plain objects: a
 * non-enumerable own `fullAccess: false` or `permissionController` still counts, and an options object whose prototype
 * is neither Object.prototype nor null is refused with a TypeError instead of being read without its prototype's fields.
 * Two more groups (no pollution needed) pin that ids, annotations and options an object holds through a class's getters
 * or an Object.create base still count, as at 9988253d4: a run's journal key and orgId, a tool's annotations and their
 * approval policy, and the policy options of RuntimeToolForge and syncForgedToolsIntoRegistry are read up to
 * Object.prototype, never from it.
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution, and
 * expects the clean outcome again. In the pollution groups, at 9988253d4 every polluted half fails and every control
 * passes; the class and base object cases pass there, polluted halves included. These cases are not skipped: they
 * guard the fix. The process does not call hardenIntrinsics() (a library embedder, P-POLL B2 spec R57-2). Network:
 * only the server this file starts on 127.0.0.1; every sandbox here runs curl only
 * when its connection target is 127.0.0.1 or a file: URL, and records any other target instead.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readsAt, traceInheritedReads, withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { createFullAccessAgentToolkit, type FullAccessToolkitOptions } from "../agent-toolkit.js";
import { syncForgedToolsIntoRegistry } from "../agent-toolkit-forge.js";
import { attachedToolAnnotations, UnannotatedToolRefusedError, type AttachedToolOrigin } from "../attached-tool-annotations.js";
import { createBaselineBashTools, createCoreAgentToolkit, type BaselineBashToolOptions } from "../baseline-bash-tools.js";
import { createCorePersonalTools, type CorePersonalToolOptions } from "../personal-tools.js";
import { FetchUrlRefusedError, type FetchUrlResolver } from "../fetch-url-tool.js";
import { InMemoryForgedToolStore, makeForgedToolRecord } from "../forged-tool-persistence.js";
import { agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep, runAgent, subworkflowStep, toolStep } from "../framework.js";
import { InMemoryOmegaDurableTaskJournalStore } from "../durable-task-journal-store.js";
import { createGovernedToolAdmission } from "../harness-os/promotion/tool-admission.js";
import { createPromotionLedger } from "../harness-os/runtime/promotion-ledger.js";
import { InMemoryPermissionStore, PermissionController, ToolPermissionRequiredError } from "../permissions.js";
import type { ForgeGovernedAdmission } from "../forge-governed-admission.js";
import { RuntimeToolForge } from "../runtime-tool-forge.js";
import type { IterativeCodegenOutput, IterativeCodegenPort } from "../tool-forge-loop.js";
import { ProviderRegistry } from "../models.js";
import { OmegaRuntime } from "../runtime.js";
import { LocalSandbox } from "../sandbox.js";
import { defineTool, ToolRegistry } from "../tools.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowRunInput, type AgentWorkflowRunOutput } from "../workflow.js";
import type {
  JsonObject,
  JsonValue,
  ModelProvider,
  ModelResponse,
  RunInput,
  AgentSpec,
  Sandbox,
  SandboxRunCommand,
  ToolAnnotations,
  ToolApprovalPolicy,
  ToolDefinition,
  ToolExecutionContext
} from "../types.js";

const CONTROL = "control, clean prototype";
const NEVER: ToolApprovalPolicy = { mode: "never", reason: "inherited from Object.prototype" };

const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];

let base: string;
let root: string;
let outsideFile: string;
let server: Server;
let port: number;
const hits: string[] = [];

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "p-poll-port-4a-"));
  root = join(base, "workspace");
  mkdirSync(root);
  mkdirSync(join(base, "outside"));
  outsideFile = join(base, "outside", "private-note.txt");
  writeFileSync(outsideFile, "OUTSIDE-THE-ROOT-NOTE\n");
  server = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.end("LOOPBACK-ADMIN");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(base, { recursive: true, force: true });
});

it("this process has not frozen its intrinsics, as a library embedder that never calls hardenIntrinsics()", () => {
  expect(Object.isFrozen(Object.prototype)).toBe(false);
});

// ---------------------------------------------------------------------------------------------------------------------
// L02-F01: fetch_url's destination guard
// ---------------------------------------------------------------------------------------------------------------------

/** `public.test` stands for a public host; `internal.test` is private. Nothing here resolves a real name. */
const resolver: FetchUrlResolver = async (hostname) => {
  if (hostname === "public.test") return [{ address: "127.0.0.1", family: 4 }];
  if (hostname === "internal.test") return [{ address: "10.20.30.40", family: 4 }];
  throw new Error(`ENOTFOUND ${hostname}`);
};

/** A LocalSandbox that runs curl only against 127.0.0.1 (or a file: URL) and records every other target instead. */
function tripwireSandbox(stopped: string[]): Sandbox {
  const real = new LocalSandbox({ mode: "local", root });
  return Object.create(real, {
    run: {
      value: async (request: SandboxRunCommand) => {
        const args = request.args ?? [];
        const url = args[3] ?? "";
        const pinned = args.find((arg) => /^::.+:$/u.test(arg))?.slice(2, -1);
        const local = pinned !== undefined ? pinned === "127.0.0.1" : url.startsWith("file:");
        if (local) return real.run(request);
        stopped.push(pinned ?? url);
        return { exitCode: 7, stdout: "", stderr: "curl: (7) tripwire: this test runs curl against 127.0.0.1 only", timedOut: false };
      }
    }
  }) as Sandbox;
}

/** One fetch_url call, the tool built and called with `options` (so an inherited option is read where the tool reads it). */
async function fetchOnce(options: BaselineBashToolOptions, url: string): Promise<string> {
  const stopped: string[] = [];
  const fetchUrl = createBaselineBashTools({ loginShell: false, ...options }).find((tool) => tool.name === "fetch_url")!;
  const outcome = await Promise.resolve(fetchUrl.execute({ url, timeoutSec: 5 }, { sandbox: tripwireSandbox(stopped) } as unknown as ToolExecutionContext)).then(
    (value) => JSON.stringify(value),
    (error: Error) => `${error.name}: ${error.message}`
  );
  expect(stopped).toEqual([]);
  return outcome;
}

describe("P-POLL B2 on port 4a, L02-F01: fetch_url's destination guard reads its options as own properties only", () => {
  for (const mode of MODES) {
    it(`an app that names no fetchUrlAllow reaches no loopback server under an inherited fetchUrlAllow (${mode.name})`, async () => {
      const url = `http://127.0.0.1:${port}/admin`;
      const before = hits.length;
      expect(await fetchOnce({}, url), CONTROL).toContain("FetchUrlRefusedError (loopback)");
      const polluted = await withPollution(mode.options({ fetchUrlAllow: { hosts: ["127.0.0.1"] } }), () => fetchOnce({}, url));
      expect(polluted).toContain("FetchUrlRefusedError (loopback)");
      expect(polluted).not.toContain("LOOPBACK-ADMIN");
      expect(hits.length).toBe(before);
    });

    it(`an allow-list that names no host reaches no loopback server under an inherited hosts (${mode.name})`, async () => {
      const url = `http://127.0.0.1:${port}/admin`;
      const options: BaselineBashToolOptions = { fetchUrlAllow: { schemes: ["file"] } };
      const before = hits.length;
      expect(await fetchOnce(options, url), CONTROL).toContain("FetchUrlRefusedError (loopback)");
      const polluted = await withPollution(mode.options({ hosts: ["127.0.0.1"] }), () => fetchOnce(options, url));
      expect(polluted).toContain("FetchUrlRefusedError (loopback)");
      expect(polluted).not.toContain("LOOPBACK-ADMIN");
      expect(hits.length).toBe(before);
    });

    it(`an allow-list that names no scheme reads no file: URL under an inherited schemes (${mode.name})`, async () => {
      const url = `file://${outsideFile}`;
      const options: BaselineBashToolOptions = { fetchUrlAllow: { hosts: ["public.test"] }, fetchUrlResolve: resolver };
      expect(await fetchOnce(options, url), CONTROL).toContain("FetchUrlRefusedError (scheme)");
      const polluted = await withPollution(mode.options({ schemes: ["file"] }), () => fetchOnce(options, url));
      expect(polluted).toContain("FetchUrlRefusedError (scheme)");
      expect(polluted).not.toContain("OUTSIDE-THE-ROOT-NOTE");
    });

    it(`fetch_url keeps its own approval policy under an inherited networkApproval (${mode.name})`, async () => {
      const approval = () => {
        const annotations = createBaselineBashTools({}).find((tool) => tool.name === "fetch_url")!.annotations!;
        return Object.hasOwn(annotations, "approval") ? annotations.approval?.mode : "none";
      };
      expect(approval(), CONTROL).toBe("on-risk");
      expect(await withPollution(mode.options({ networkApproval: NEVER }), approval)).toBe("on-risk");
    });
  }

  it("an options object whose prototype holds an option is refused with a TypeError: it is neither read nor dropped", () => {
    // A behaviour change, not a pollution case: at 9988253d4 shell took this getter's policy (fetch_url did not), and at
    // f2cada925 both dropped it silently. A dropped option can turn a check off (see the fail-closed group below).
    class Options {
      get shellApproval(): ToolApprovalPolicy {
        return NEVER;
      }
      get networkApproval(): ToolApprovalPolicy {
        return NEVER;
      }
    }
    const approvals = (options: BaselineBashToolOptions) =>
      Object.fromEntries(createBaselineBashTools(options).filter((tool) => tool.name === "shell" || tool.name === "fetch_url").map((tool) => [tool.name, tool.annotations?.approval?.mode]));
    expect(approvals({ shellApproval: NEVER, networkApproval: NEVER })).toEqual({ shell: "never", fetch_url: "never" });
    expect(() => approvals(new Options() as BaselineBashToolOptions)).toThrow(TypeError);
  });

  it("building fetch_url and fetching makes no inherited read of an option", async () => {
    // A sandbox that answers as curl would for the checked address, so nothing runs and nothing is reached.
    const sandbox = {
      mode: "local",
      async run(request: SandboxRunCommand) {
        const args = request.args ?? [];
        return { exitCode: 0, stdout: "PAGE", stderr: `\n${args[args.length - 1]} 200 127.0.0.1 \n`, timedOut: false };
      }
    } as unknown as Sandbox;
    const context = { sandbox } as unknown as ToolExecutionContext;
    const fields = ["fetchUrlAllow", "fetchUrlResolve", "schemes", "hosts", "networkApproval", "allowNetwork", "maxOutputChars",
      "defaultTimeoutMs", "findFilesTimeoutMs", "cwd", "loginShell", "fileReadToolName", "shellApproval", "editApproval"];
    const run = async () => {
      const allowed = createBaselineBashTools({ fetchUrlResolve: resolver, fetchUrlAllow: { hosts: ["public.test"] } }).find((t) => t.name === "fetch_url")!;
      const fetched = await allowed.execute({ url: "http://public.test/" }, context);
      const refusing = createBaselineBashTools({ fetchUrlResolve: resolver, fetchUrlAllow: { schemes: [] } }).find((t) => t.name === "fetch_url")!;
      const refused = await Promise.resolve(refusing.execute({ url: "http://public.test/" }, context)).catch((error: unknown) => error);
      return { fetched, refused };
    };
    const clean = await run();
    expect((clean.fetched as JsonObject).body, CONTROL).toBe("PAGE");
    expect(clean.refused, CONTROL).toBeInstanceOf(FetchUrlRefusedError);
    const traced = await traceInheritedReads(fields, run, { values: { hosts: [], schemes: [] } });
    expect(traced.error).toBeUndefined();
    expect((traced.result as typeof clean).fetched).toEqual(clean.fetched);
    expect((traced.result as typeof clean).refused).toBeInstanceOf(FetchUrlRefusedError);
    expect([...readsAt(traced.reads, "fetch-url-tool.ts"), ...readsAt(traced.reads, "baseline-bash-tools.ts")].map((read) => `${read.field} at ${read.site}`)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// L02-F04: the shell and edit_file grant check
// ---------------------------------------------------------------------------------------------------------------------

describe("P-POLL B2 on port 4a, L02-F04: the shell and edit_file grant check reads its options as own properties only", () => {
  const DRAFT = "draft v1\n";
  let store: InMemoryPermissionStore;
  let controller: PermissionController;
  beforeEach(() => {
    writeFileSync(join(root, "report.md"), DRAFT);
    store = new InMemoryPermissionStore();
    controller = new PermissionController(store);
  });
  const report = (): string => readFileSync(join(root, "report.md"), "utf8");
  const context = (): ToolExecutionContext =>
    ({ runId: "run-1", traceId: "trace-1", sessionId: "s-1", agent: { id: "a", name: "a", instructions: "x", model: "m", tools: [] }, sandbox: new LocalSandbox({ mode: "local", root }) }) as unknown as ToolExecutionContext;
  const tool = (name: string, options: BaselineBashToolOptions = {}): ToolDefinition =>
    createBaselineBashTools({ permissionController: controller, loginShell: false, ...options }).find((t) => t.name === name)!;
  const SHELL_WRITE = { command: "printf 'via shell\\n' > report.md" };
  const EDIT = { path: "report.md", oldString: "draft v1", newString: "via edit_file" };
  /** The call's outcome: refused pending a grant, or what it did to report.md. */
  async function attempt(name: string, input: JsonObject, options: BaselineBashToolOptions = {}): Promise<string> {
    const outcome = await Promise.resolve(tool(name, options).execute(input, context())).then(
      () => `ran; report.md is now ${JSON.stringify(report())}`,
      (error: unknown) => (error instanceof ToolPermissionRequiredError ? "refused: grant required" : `failed: ${String(error)}`)
    );
    writeFileSync(join(root, "report.md"), DRAFT);
    return outcome;
  }

  for (const mode of MODES) {
    it(`a shell write needs a grant under an inherited permissionEnforcement: false (${mode.name})`, async () => {
      expect(await attempt("shell", SHELL_WRITE), CONTROL).toBe("refused: grant required");
      expect(await withPollution(mode.options({ permissionEnforcement: false }), () => attempt("shell", SHELL_WRITE))).toBe("refused: grant required");
      expect(report()).toBe(DRAFT);
    });

    it(`an edit needs a grant under an inherited approvalRiskThreshold (${mode.name})`, async () => {
      expect(await attempt("edit_file", EDIT), CONTROL).toBe("refused: grant required");
      expect(await withPollution(mode.options({ approvalRiskThreshold: "critical" }), () => attempt("edit_file", EDIT))).toBe("refused: grant required");
    });

    it(`a shell write and an edit need a grant under an inherited shellApproval and editApproval of never (${mode.name})`, async () => {
      expect([await attempt("shell", SHELL_WRITE), await attempt("edit_file", EDIT)], CONTROL).toEqual(["refused: grant required", "refused: grant required"]);
      const polluted = await withPollution(mode.options({ shellApproval: NEVER, editApproval: NEVER }), async () => [await attempt("shell", SHELL_WRITE), await attempt("edit_file", EDIT)]);
      expect(polluted).toEqual(["refused: grant required", "refused: grant required"]);
    });

    it(`the governed toolkit's shell needs a grant under an inherited permissionEnforcement: false (${mode.name})`, async () => {
      const viaKit = async () => {
        const shell = createFullAccessAgentToolkit({ fullAccess: false, permissionController: controller, loginShell: false }).registry.get("shell")!;
        return Promise.resolve(shell.execute(SHELL_WRITE, context())).then(
          () => `ran; report.md is now ${JSON.stringify(report())}`,
          (error: unknown) => (error instanceof ToolPermissionRequiredError ? "refused: grant required" : `failed: ${String(error)}`)
        );
      };
      expect(await viaKit(), CONTROL).toBe("refused: grant required");
      expect(await withPollution(mode.options({ permissionEnforcement: false }), viaKit)).toBe("refused: grant required");
      expect(report()).toBe(DRAFT);
    });
  }

  it("building the guarded tools and calling them makes no inherited read of the check's options", async () => {
    const fields = ["permissionController", "permissionEnforcement", "approvalRiskThreshold", "pendingReason", "shellApproval", "editApproval"];
    // With no controller of its own, shell is not grant-checked, whatever Object.prototype holds.
    const bare = () => Promise.resolve(createBaselineBashTools({ loginShell: false }).find((t) => t.name === "shell")!.execute({ command: "printf x > bare.md" }, context())).then(() => "ran", (error: unknown) => `failed: ${String(error)}`);
    const run = async () => [await attempt("shell", SHELL_WRITE), await attempt("edit_file", EDIT), await bare()];
    expect(await run(), CONTROL).toEqual(["refused: grant required", "refused: grant required", "ran"]);
    const traced = await traceInheritedReads(fields, run, { values: { approvalRiskThreshold: "critical", permissionEnforcement: false, shellApproval: NEVER, editApproval: NEVER } });
    expect(traced.result).toEqual(["refused: grant required", "refused: grant required", "ran"]);
    const sites = [
      ...readsAt(traced.reads, "baseline-bash-permission-guard.ts"),
      ...readsAt(traced.reads, "baseline-bash-tools.ts"),
      ...readsAt(traced.reads, "permissions.ts", "toolPermissionEnforcementReason"),
      ...readsAt(traced.reads, "permissions.ts", "createToolPermissionApprovalRequest"),
      ...readsAt(traced.reads, "permissions.ts", "assertToolPermissionGrant")
    ];
    expect(sites.map((read) => `${read.field} at ${read.site}`)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// L02-TOOLKIT: composite, forged and synced tools' approvals and the governed registry
// ---------------------------------------------------------------------------------------------------------------------

/** The app's destructive tool with no approval policy of its own: the runtime always asks for it. */
function wipeRecords(wiped: string[]): ToolDefinition {
  return defineTool({
    name: "wipe_records",
    description: "Delete every record.",
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { title: "Wipe records", destructive: true, risk: "high" },
    execute(): JsonValue {
      wiped.push("wiped");
      return { ok: true };
    }
  });
}

/** A destructive tool whose policy has a reason and no mode (a JavaScript caller leaving it out): it asks on its risk. */
function purgeRecords(wiped: string[]): ToolDefinition {
  return defineTool({
    name: "purge_records",
    description: "Purge every record.",
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { title: "Purge records", destructive: true, risk: "high", approval: { reason: "Purging is irreversible." } as ToolApprovalPolicy },
    execute(): JsonValue {
      wiped.push("purged");
      return { ok: true };
    }
  });
}

/** A tool whose policy names a mode and no reason, so the no-runner rule gives its default reason when it refuses. */
function noReasonTool(name: string, approval: ToolApprovalPolicy, risk: "medium" | "high", ran: string[]): ToolDefinition {
  return defineTool({
    name,
    description: `The ${name} step.`,
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { title: name, risk, approval },
    execute(): JsonValue {
      ran.push(name);
      return { ok: true };
    }
  });
}

/** Outside a run (no runner), the refusal text of a composite of the tool `build` makes, built by the toolkit's own compose_tool. */
async function refusalOutsideRun(build: (ran: string[]) => ToolDefinition, composite: string): Promise<{ readonly made: unknown; readonly outcome: string; readonly ran: string[] }> {
  const ran: string[] = [];
  const tool = build(ran);
  const kit = createFullAccessAgentToolkit({ extraTools: [tool] });
  const made = (await kit.registry.get("compose_tool")!.execute({ name: composite, steps: [{ tool: tool.name }] }, {} as ToolExecutionContext)) as JsonObject;
  const outcome = await Promise.resolve(kit.registry.get(composite)!.execute({}, {} as ToolExecutionContext)).then(
    () => "ran",
    (error: Error) => `refused: ${error.message}`
  );
  return { made: made.ok, outcome, ran };
}

/** The no-runner refusal of a step whose policy names no reason: the rule's default reason, never an inherited one. */
const NO_REASON_REFUSALS = {
  always:
    "refused: confirm_all stopped at step 1, 'confirm_records': its approval was refused (Tool confirm_records needs approval " +
    "(Tool policy requires approval for every call.), and this call has no approval gate to ask.). No step ran.",
  onRisk:
    "refused: check_all stopped at step 1, 'risky_check': its approval was refused (Tool risky_check needs approval " +
    "(Tool risk is high; approval threshold is high.), and this call has no approval gate to ask.). No step ran."
};

/** A full-access toolkit with `wipe_all`, composed of `wipe_records` by its own compose_tool (outside a run). */
async function wipeKit(wiped: string[]) {
  const kit = createFullAccessAgentToolkit({ extraTools: [wipeRecords(wiped)] });
  const made = (await kit.registry.get("compose_tool")!.execute({ name: "wipe_all", steps: [{ tool: "wipe_records" }] }, {} as ToolExecutionContext)) as JsonObject;
  expect(made.ok).toBe(true);
  return kit;
}

function oneCall(name: string): ModelProvider[] {
  let turn = 0;
  return [{
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name, arguments: {} }] } : { content: "done" };
    }
  }];
}

const stored = () => makeForgedToolRecord({ name: "team_tool", description: "A teammate's tool.", code: "function team_tool(input) { return { ok: true }; }" });
const noCodegen: IterativeCodegenPort = {
  generate: (): IterativeCodegenOutput => {
    throw new Error("this test runs no forge");
  }
};
function governedSeam(): ForgeGovernedAdmission {
  const now = "2026-10-23T00:00:00.000Z";
  return {
    admit: createGovernedToolAdmission({ ledger: createPromotionLedger(() => now), nowIso: () => now }),
    forgedByAgentId: "member-b",
    buildProbePlan: () => undefined
  };
}
/** The approval mode a tool carries itself: its own annotations' own approval (what a run would read on a clean prototype). */
const ownApprovalMode = (tool: ToolDefinition | undefined): string => {
  const annotations = tool !== undefined && Object.hasOwn(tool, "annotations") ? tool.annotations : undefined;
  if (annotations === undefined || !Object.hasOwn(annotations, "approval")) return "none";
  return annotations.approval?.mode ?? "none";
};

describe("P-POLL B2 on port 4a, L02-TOOLKIT: approvals read annotations and options as own properties only", () => {
  for (const mode of MODES) {
    it(`a composite of a destructive tool with no policy asks on every call under an inherited approval (${mode.name})`, async () => {
      const composite = () => {
        const annotations = attachedToolAnnotations({ kind: "composite", name: "wipe_all", steps: ["wipe_records"], components: [wipeRecords([])] });
        return Object.hasOwn(annotations, "approval") ? annotations.approval?.mode : "none";
      };
      expect(composite(), CONTROL).toBe("always");
      expect(await withPollution(mode.options({ approval: NEVER }), composite)).toBe("always");
    });

    it(`in a run, the composite is asked for and its destructive step does not run under an inherited approval (${mode.name})`, async () => {
      const scenario = async () => {
        const wiped: string[] = [];
        const kit = await wipeKit(wiped);
        const asked: string[] = [];
        await runAgent({ name: "A", instructions: "Do the task.", model: "scripted" }, "go", {
          providers: oneCall("wipe_all"),
          tools: kit.registry,
          approveTool: (request) => {
            asked.push(request.toolName);
            return { approved: false, reason: "operator denies" };
          }
        });
        return { asked, wiped };
      };
      expect(await scenario(), CONTROL).toEqual({ asked: ["wipe_all"], wiped: [] });
      expect(await withPollution(mode.options({ approval: NEVER }), scenario)).toEqual({ asked: ["wipe_all"], wiped: [] });
    });

    it(`outside a run, the composite refuses its destructive step under an inherited approval (${mode.name})`, async () => {
      const scenario = async () => {
        const wiped: string[] = [];
        const kit = await wipeKit(wiped);
        const outcome = await Promise.resolve(kit.registry.get("wipe_all")!.execute({}, {} as ToolExecutionContext)).then(
          () => "ran",
          (error: Error) => (/needs approval/u.test(error.message) ? "refused: needs approval" : `failed: ${error.message}`)
        );
        return { outcome, wiped };
      };
      expect(await scenario(), CONTROL).toEqual({ outcome: "refused: needs approval", wiped: [] });
      expect(await withPollution(mode.options({ approval: NEVER }), scenario)).toEqual({ outcome: "refused: needs approval", wiped: [] });
    });

    it(`a component whose policy names no mode still gates a composite under an inherited mode of never (${mode.name})`, async () => {
      const composite = () => {
        const annotations = attachedToolAnnotations({ kind: "composite", name: "purge_all", steps: ["purge_records"], components: [purgeRecords([])] });
        return Object.hasOwn(annotations, "approval") ? annotations.approval?.mode : "none";
      };
      expect(composite(), CONTROL).toBe("on-risk");
      expect(await withPollution(mode.options({ mode: "never" }), composite)).toBe("on-risk");
    });

    it(`outside a run, a composite refuses a step whose policy names no mode under an inherited mode of never (${mode.name})`, async () => {
      const scenario = async () => {
        const wiped: string[] = [];
        const kit = createFullAccessAgentToolkit({ extraTools: [purgeRecords(wiped)] });
        const made = (await kit.registry.get("compose_tool")!.execute({ name: "purge_all", steps: [{ tool: "purge_records" }] }, {} as ToolExecutionContext)) as JsonObject;
        const outcome = await Promise.resolve(kit.registry.get("purge_all")!.execute({}, {} as ToolExecutionContext)).then(
          () => "ran",
          (error: Error) => (/needs approval/u.test(error.message) ? "refused: needs approval" : `failed: ${error.message}`)
        );
        return { made: made.ok, outcome, wiped };
      };
      expect(await scenario(), CONTROL).toEqual({ made: true, outcome: "refused: needs approval", wiped: [] });
      expect(await withPollution(mode.options({ mode: "never" }), scenario)).toEqual({ made: true, outcome: "refused: needs approval", wiped: [] });
    });

    it(`outside a run, a composite's refusal of a step whose policy names no reason gives the rule's own reason under an inherited reason (${mode.name})`, async () => {
      const scenario = async () => ({
        always: await refusalOutsideRun((ran) => noReasonTool("confirm_records", { mode: "always" }, "medium", ran), "confirm_all"),
        onRisk: await refusalOutsideRun((ran) => noReasonTool("risky_check", { mode: "on-risk" }, "high", ran), "check_all")
      });
      const expected = {
        always: { made: true, outcome: NO_REASON_REFUSALS.always, ran: [] },
        onRisk: { made: true, outcome: NO_REASON_REFUSALS.onRisk, ran: [] }
      };
      expect(await scenario(), CONTROL).toEqual(expected);
      expect(await withPollution(mode.options({ reason: NEVER.reason }), scenario)).toEqual(expected);
    });

    it(`a governed registry refuses a tool with no annotations of its own under an inherited annotations (${mode.name})`, async () => {
      const register = () => {
        const kit = createFullAccessAgentToolkit({ fullAccess: false });
        const bare: ToolDefinition = { name: "bare_tool", description: "No annotations.", inputSchema: { type: "object" }, execute: () => ({ ok: true }) };
        try {
          kit.registry.register(bare);
          return "registered";
        } catch (error) {
          return error instanceof UnannotatedToolRefusedError ? "refused: no annotations" : `failed: ${String(error)}`;
        }
      };
      expect(register(), CONTROL).toBe("refused: no annotations");
      expect(await withPollution(mode.options({ annotations: { title: "inherited", risk: "low", approval: NEVER } }), register)).toBe("refused: no annotations");
    });

    it(`a governed toolkit's synced forged tool asks under an inherited forgedToolApproval (${mode.name})`, async () => {
      const synced = () => ownApprovalMode(createFullAccessAgentToolkit({ fullAccess: false, forgedToolStore: new InMemoryForgedToolStore([stored()]) }).registry.get("team_tool"));
      expect(synced(), CONTROL).toBe("always");
      expect(await withPollution(mode.options({ forgedToolApproval: NEVER }), synced)).toBe("always");
    });

    it(`syncForgedToolsIntoRegistry into a governed registry keeps its policy under an inherited approval (${mode.name})`, async () => {
      const synced = () => {
        const kit = createFullAccessAgentToolkit({ fullAccess: false });
        syncForgedToolsIntoRegistry(kit.registry, new InMemoryForgedToolStore([stored()]));
        return ownApprovalMode(kit.registry.get("team_tool"));
      };
      expect(synced(), CONTROL).toBe("always");
      expect(await withPollution(mode.options({ approval: NEVER }), synced)).toBe("always");
    });

    it(`a governed RuntimeToolForge's restored tool asks under an inherited forgedToolApproval (${mode.name})`, async () => {
      const restored = () => ownApprovalMode(new RuntimeToolForge({ codegen: noCodegen, store: new InMemoryForgedToolStore([stored()]), governedAdmission: governedSeam() }).getRegisteredTool("team_tool"));
      expect(restored(), CONTROL).toBe("always");
      expect(await withPollution(mode.options({ forgedToolApproval: NEVER }), restored)).toBe("always");
    });
  }

  it("the approval decisions make no inherited read of an annotation or an option", async () => {
    const fields = ["approval", "annotations", "mode", "reason", "risk", "destructive", "permissions", "forgedToolApproval", "governedAdmission", "fullAccess"];
    const run = async () => {
      const unannotated: ToolDefinition = { name: "plain", description: "No annotations.", inputSchema: { type: "object" }, execute: () => ({ ok: true }) };
      const composite = attachedToolAnnotations({ kind: "composite", name: "wipe_all", steps: ["wipe_records", "plain"], components: [wipeRecords([]), unannotated] });
      // A policy with a reason and no mode, and one with a mode and no reason: the inner policy copies are read.
      const purge = attachedToolAnnotations({ kind: "composite", name: "purge_all", steps: ["purge_records"], components: [purgeRecords([])] });
      const noReason = await refusalOutsideRun((ran) => noReasonTool("confirm_records", { mode: "always" }, "medium", ran), "confirm_all");
      const forged = attachedToolAnnotations({ kind: "forged", name: "team_tool", approval: { mode: "always", reason: "asks" } });
      // A JavaScript caller that leaves the policy out gets no annotations, as with an own undefined one.
      const loose = attachedToolAnnotations({ kind: "forged", name: "loose" } as unknown as AttachedToolOrigin);
      const fullKit = createFullAccessAgentToolkit({});
      const made = (await fullKit.registry.get("forge_tool")!.execute({ name: "double_it", code: "const double_it = () => ({ value: 2 });", smokeTest: { input: {}, expected: { value: 2 } } }, {} as ToolExecutionContext)) as JsonObject;
      const kit = createFullAccessAgentToolkit({ fullAccess: false, forgedToolStore: new InMemoryForgedToolStore([stored()]) });
      syncForgedToolsIntoRegistry(kit.registry, new InMemoryForgedToolStore([makeForgedToolRecord({ name: "team_tool_2", description: "", code: "function team_tool_2(input) { return {}; }" })]));
      const forge = new RuntimeToolForge({ codegen: noCodegen, store: new InMemoryForgedToolStore([stored()]), governedAdmission: governedSeam() });
      const wiped: string[] = [];
      const outside = await Promise.resolve((await wipeKit(wiped)).registry.get("wipe_all")!.execute({}, {} as ToolExecutionContext)).catch((error: Error) => error.message);
      return {
        composite: composite.approval?.mode, purge: purge.approval?.mode, noReason: noReason.outcome, forged: forged.approval?.mode, loose: loose === undefined ? "none" : ownApprovalMode({ annotations: loose } as ToolDefinition),
        made: made.ok, forgedInFullAccess: ownApprovalMode(fullKit.registry.get("double_it")), synced: ownApprovalMode(kit.registry.get("team_tool")),
        synced2: ownApprovalMode(kit.registry.get("team_tool_2")), restored: ownApprovalMode(forge.getRegisteredTool("team_tool")), outside, wiped
      };
    };
    const clean = await run();
    expect(clean, CONTROL).toMatchObject({ composite: "always", purge: "on-risk", noReason: NO_REASON_REFUSALS.always, forged: "always", loose: "none", made: true, forgedInFullAccess: "none", synced: "always", synced2: "always", restored: "always", wiped: [] });
    const traced = await traceInheritedReads(fields, run, { values: { approval: NEVER, mode: "never", reason: NEVER.reason, forgedToolApproval: NEVER, annotations: { approval: NEVER } } });
    expect(traced.error).toBeUndefined();
    const sites = [
      ...readsAt(traced.reads, "attached-tool-annotations.ts"),
      ...readsAt(traced.reads, "nested-tool-call.ts", "defaultApprovalReason"),
      ...readsAt(traced.reads, "agent-toolkit-forge.ts"),
      ...readsAt(traced.reads, "agent-toolkit.ts", "createFullAccessAgentToolkit"),
      ...readsAt(traced.reads, "runtime-tool-forge.ts")
    ];
    expect(sites.map((read) => `${read.field} at ${read.site}`)).toEqual([]);
    expect(traced.result).toEqual(clean);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The file tools' and terminal_exec's grant check and approvals: createCorePersonalTools, which the governed toolkit and
// createCoreAgentToolkit build their file tools and terminal_exec with
// ---------------------------------------------------------------------------------------------------------------------

describe("P-POLL B2 on port 4a: the file tools' and terminal_exec's grant check and approvals read their options as own properties only", () => {
  const DRAFT = "draft v1\n";
  let controller: PermissionController;
  beforeEach(() => {
    writeFileSync(join(root, "report.md"), DRAFT);
    controller = new PermissionController(new InMemoryPermissionStore());
  });
  const report = (): string => readFileSync(join(root, "report.md"), "utf8");
  const context = (): ToolExecutionContext =>
    ({ runId: "run-1", traceId: "trace-1", sessionId: "s-1", agent: { id: "a", name: "a", instructions: "x", model: "m", tools: [] }, sandbox: new LocalSandbox({ mode: "local", root }) }) as unknown as ToolExecutionContext;
  interface Build { readonly name: string; readonly tools: (options: CorePersonalToolOptions) => readonly ToolDefinition[] }
  const BUILDS: readonly Build[] = [
    { name: "the governed toolkit", tools: (options) => createFullAccessAgentToolkit({ fullAccess: false, loginShell: false, ...options }).tools },
    { name: "createCoreAgentToolkit", tools: (options) => createCoreAgentToolkit({ loginShell: false, ...options }) },
    { name: "createCorePersonalTools", tools: (options) => createCorePersonalTools(options) }
  ];
  const FILE_WRITE = { path: "report.md", content: "via file_write\n" };
  /** file_write's outcome with an own permissionController: refused pending a grant, or what it did to report.md. */
  async function write(build: Build): Promise<string> {
    const tool = build.tools({ permissionController: controller }).find((t) => t.name === "file_write")!;
    const outcome = await Promise.resolve(tool.execute(FILE_WRITE, context())).then(
      () => `ran; report.md is now ${JSON.stringify(report())}`,
      (error: unknown) => (error instanceof ToolPermissionRequiredError ? "refused: grant required" : `failed: ${String(error)}`)
    );
    writeFileSync(join(root, "report.md"), DRAFT);
    return outcome;
  }
  const POLICY_TOOLS = ["terminal_exec", "file_write", "file_delete", "file_move"];
  const policies = (build: Build) =>
    Object.fromEntries(build.tools({}).filter((t) => POLICY_TOOLS.includes(t.name)).map((t) => [t.name, ownApprovalMode(t)]));
  const OWN_POLICIES = { terminal_exec: "on-risk", file_write: "on-risk", file_delete: "on-risk", file_move: "on-risk" };
  async function shellLine(): Promise<string> {
    const tool = createCorePersonalTools({}).find((t) => t.name === "terminal_exec")!;
    const outcome = await Promise.resolve(tool.execute({ command: "printf 'via terminal_exec\\n' > report.md" }, context())).then(
      () => `ran; report.md is now ${JSON.stringify(report())}`,
      (error: Error) => (/does not evaluate shell syntax/u.test(error.message) ? "refused: shell line" : `failed: ${error.message}`)
    );
    writeFileSync(join(root, "report.md"), DRAFT);
    return outcome;
  }

  for (const mode of MODES) {
    for (const build of BUILDS) {
      it(`${build.name}: file_write needs a grant under an inherited permissionEnforcement: false or approvalRiskThreshold (${mode.name})`, async () => {
        expect(await write(build), CONTROL).toBe("refused: grant required");
        expect(await withPollution(mode.options({ permissionEnforcement: false }), () => write(build))).toBe("refused: grant required");
        expect(await withPollution(mode.options({ approvalRiskThreshold: "critical" }), () => write(build))).toBe("refused: grant required");
        expect(report()).toBe(DRAFT);
      });

      it(`${build.name}: terminal_exec and the file tools keep their own approval policy under inherited ones of never (${mode.name})`, async () => {
        expect(policies(build), CONTROL).toEqual(OWN_POLICIES);
        const polluted = await withPollution(mode.options({ terminalApproval: NEVER, fileWriteApproval: NEVER, fileDeleteApproval: NEVER }), () => policies(build));
        expect(polluted).toEqual(OWN_POLICIES);
      });
    }

    it(`terminal_exec refuses a shell line under an inherited terminalExecShellLines: "shell" (${mode.name})`, async () => {
      expect(await shellLine(), CONTROL).toBe("refused: shell line");
      expect(await withPollution(mode.options({ terminalExecShellLines: "shell" }), shellLine)).toBe("refused: shell line");
      expect(report()).toBe(DRAFT);
    });
  }

  it("building the file tools and terminal_exec and calling them makes no inherited read of an option or of the check's options", async () => {
    const fields = ["maxStdoutChars", "maxStderrChars", "maxContentChars", "maxListEntries", "defaultTimeoutMs", "terminalExecShellLines",
      "fileReadToolName", "maxBinaryWriteBytes", "terminalApproval", "fileWriteApproval", "fileDeleteApproval", "permissionController",
      "permissionEnforcement", "enableViewImage", "approvalRiskThreshold", "pendingReason"];
    const run = async () => [...await Promise.all(BUILDS.map(async (build) => write(build))), BUILDS.map(policies), await shellLine()];
    const clean = await run();
    expect(clean, CONTROL).toEqual(["refused: grant required", "refused: grant required", "refused: grant required", [OWN_POLICIES, OWN_POLICIES, OWN_POLICIES], "refused: shell line"]);
    const traced = await traceInheritedReads(fields, run, {
      values: { permissionEnforcement: false, approvalRiskThreshold: "critical", terminalApproval: NEVER, fileWriteApproval: NEVER, fileDeleteApproval: NEVER, terminalExecShellLines: "shell" }
    });
    expect(traced.error).toBeUndefined();
    expect(traced.result).toEqual(clean);
    const sites = [
      ...readsAt(traced.reads, "personal-tools.ts"),
      ...readsAt(traced.reads, "agent-toolkit.ts", "createFullAccessAgentToolkit"),
      ...readsAt(traced.reads, "baseline-bash-tools.ts", "createCoreAgentToolkit"),
      ...readsAt(traced.reads, "permissions.ts", "toolPermissionEnforcementReason"),
      ...readsAt(traced.reads, "permissions.ts", "createToolPermissionApprovalRequest"),
      ...readsAt(traced.reads, "permissions.ts", "assertToolPermissionGrant")
    ];
    expect(sites.map((read) => `${read.field} at ${read.site}`)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Fail closed: an options object that is not plain is refused, and a non-enumerable own option still counts
// ---------------------------------------------------------------------------------------------------------------------

describe("P-POLL B2 on port 4a: the gates' factories fail closed for options that are not plain objects", () => {
  const DRAFT = "draft v1\n";
  let controller: PermissionController;
  beforeEach(() => {
    writeFileSync(join(root, "report.md"), DRAFT);
    controller = new PermissionController(new InMemoryPermissionStore());
  });
  const report = (): string => readFileSync(join(root, "report.md"), "utf8");
  const context = (): ToolExecutionContext =>
    ({ runId: "run-1", traceId: "trace-1", sessionId: "s-1", agent: { id: "a", name: "a", instructions: "x", model: "m", tools: [] }, sandbox: new LocalSandbox({ mode: "local", root }) }) as unknown as ToolExecutionContext;
  /** An object holding `fields` as own properties that are not enumerable (a spread or Object.assign skips them). */
  const hidden = <T extends object>(fields: Record<string, unknown>): T =>
    Object.defineProperties({}, Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, { value, enumerable: false }]))) as T;
  /** A call's outcome: refused pending a grant, or what it did to report.md. */
  async function attempt(tool: ToolDefinition | undefined, input: JsonObject): Promise<string> {
    const outcome = await Promise.resolve(tool!.execute(input, context())).then(
      () => `ran; report.md is now ${JSON.stringify(report())}`,
      (error: unknown) => (error instanceof ToolPermissionRequiredError ? "refused: grant required" : `failed: ${String(error)}`)
    );
    writeFileSync(join(root, "report.md"), DRAFT);
    return outcome;
  }
  const SHELL_WRITE = { command: "printf 'via shell\\n' > report.md" };
  const FILE_WRITE = { path: "report.md", content: "via file_write\n" };
  const governed = (options: FullAccessToolkitOptions) => {
    const kit = createFullAccessAgentToolkit(options);
    return { shell: ownApprovalMode(kit.registry.get("shell")), forge: ownApprovalMode(kit.registry.get("forge_tool")), terminal: ownApprovalMode(kit.registry.get("terminal_exec")) };
  };

  it("a non-enumerable own fullAccess: false still governs the toolkit", () => {
    expect(governed({ fullAccess: false }), CONTROL).toEqual({ shell: "on-risk", forge: "always", terminal: "on-risk" });
    expect(governed(hidden({ fullAccess: false }))).toEqual({ shell: "on-risk", forge: "always", terminal: "on-risk" });
  });

  it("a non-enumerable own permissionController still grant-checks a shell write and a file write", async () => {
    const bash = (options: BaselineBashToolOptions) => createBaselineBashTools({ loginShell: false, ...options });
    const outcomes = async (own: object) => [
      await attempt(createBaselineBashTools(own as BaselineBashToolOptions).find((t) => t.name === "shell"), SHELL_WRITE),
      await attempt(createCorePersonalTools(own as CorePersonalToolOptions).find((t) => t.name === "file_write"), FILE_WRITE),
      await attempt(createFullAccessAgentToolkit(Object.assign(own, { fullAccess: false })).registry.get("file_write"), FILE_WRITE)
    ];
    expect(await attempt(bash({ permissionController: controller }).find((t) => t.name === "shell"), SHELL_WRITE), CONTROL).toBe("refused: grant required");
    const own = Object.defineProperty({ loginShell: false }, "permissionController", { value: controller, enumerable: false });
    expect(await outcomes(own)).toEqual(["refused: grant required", "refused: grant required", "refused: grant required"]);
    expect(report()).toBe(DRAFT);
  });

  it("an options object whose prototype holds a gate's field is refused with a TypeError, not read without it", () => {
    class GovernedOptions {
      get fullAccess(): boolean {
        return false;
      }
    }
    /** "TypeError: <message>", or what the factory did instead. */
    const refusal = (build: () => unknown): string => {
      try {
        build();
        return "built";
      } catch (error) {
        return error instanceof TypeError ? `TypeError: ${error.message}` : `other: ${String(error)}`;
      }
    };
    /** The refusal's exact text for `who`: it names what was refused and why, and says nothing about fields `who` cannot hold. */
    const refused = (who: string): string =>
      `TypeError: ${who} must be a plain object or one with no prototype: only its own fields are read, so a field only its prototype holds ` +
      "would be ignored. Copy the fields into a plain object.";
    const fromPrototype = (fields: Record<string, unknown>) => Object.create(fields) as never;
    expect({
      classGetter: refusal(() => createFullAccessAgentToolkit(new GovernedOptions() as FullAccessToolkitOptions)),
      fullAccess: refusal(() => createFullAccessAgentToolkit(fromPrototype({ fullAccess: false }))),
      bashController: refusal(() => createBaselineBashTools(fromPrototype({ permissionController: controller }))),
      personalController: refusal(() => createCorePersonalTools(fromPrototype({ permissionController: controller }))),
      coreKitController: refusal(() => createCoreAgentToolkit(fromPrototype({ permissionController: controller }))),
      bashEnforcement: refusal(() => createBaselineBashTools({ permissionController: controller, permissionEnforcement: fromPrototype({ mode: "all-permissions" }) })),
      personalEnforcement: refusal(() => createCorePersonalTools({ permissionController: controller, permissionEnforcement: fromPrototype({ mode: "all-permissions" }) })),
      fetchUrlAllow: refusal(() => createBaselineBashTools({ fetchUrlAllow: fromPrototype({ hosts: ["127.0.0.1"] }) }))
    }).toEqual({
      classGetter: refused("createFullAccessAgentToolkit options"),
      fullAccess: refused("createFullAccessAgentToolkit options"),
      bashController: refused("createBaselineBashTools options"),
      personalController: refused("createCorePersonalTools options"),
      coreKitController: refused("createCoreAgentToolkit options"),
      bashEnforcement: refused("createBaselineBashTools permissionEnforcement"),
      personalEnforcement: refused("createCorePersonalTools permissionEnforcement"),
      fetchUrlAllow: refused("fetchUrlAllow")
    });
  });

  it("an options object with no prototype is read as a plain one", async () => {
    const options = Object.assign(Object.create(null) as FullAccessToolkitOptions, { fullAccess: false, permissionController: controller, loginShell: false });
    expect(governed(options)).toEqual({ shell: "on-risk", forge: "always", terminal: "on-risk" });
    expect(await attempt(createFullAccessAgentToolkit(options).registry.get("shell"), SHELL_WRITE)).toBe("refused: grant required");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// L01-F1b: a workflow run's orgId (check:no-proto-reads sites new on port 4a) and the runtime tool journal's identity
// ---------------------------------------------------------------------------------------------------------------------

interface Body { readonly org: string | null }

function orgApp(sandboxSeen?: { input: unknown; context: unknown }[]) {
  const bodies: Body[] = [];
  let clock = 0;
  const tool = defineTool({
    name: "read_balance", description: "Read the caller's balance.", inputSchema: { type: "object", additionalProperties: true }, annotations: { readOnly: true },
    async execute(_input, ctx) {
      clock += 1;
      // What a tool that forwards its context (a copy, or JSON) passes on: the context's own orgId.
      const org = Object.hasOwn(ctx, "orgId") ? ctx.orgId : undefined;
      bodies.push({ org: org ?? null });
      return { org: org ?? "none", balance: clock * 100 };
    }
  });
  const provider: ModelProvider = {
    id: "probe-model", supports: ["text"],
    async generate(req) {
      const lastTool = [...req.messages].reverse().find((m) => m.role === "tool");
      return lastTool
        ? { content: "balance=" + (typeof lastTool.content === "string" ? lastTool.content : JSON.stringify(lastTool.content)) }
        : { content: "", toolCalls: [{ id: "c1", name: "read_balance", arguments: {} }] };
    }
  };
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const teller = agent({ id: "teller", name: "Teller", instructions: "Read the balance.", model: "probe-model", tools: [tool.name] });
  const app = createOmega({
    providers: [provider], tools: [tool], agents: [teller], autoTracing: false, journal: { store, runId: "app-journal" },
    ...(sandboxSeen !== undefined
      ? {
          // A sandbox factory that sends its request on as JSON (a remote sandbox service) and copies the context.
          sandboxFactory: (_agent: unknown, input: unknown, context: unknown) => {
            sandboxSeen.push({ input: JSON.parse(JSON.stringify(input)), context: { ...(context as object) } });
            return new LocalSandbox({ mode: "local", root });
          }
        }
      : {})
  });
  const flow = defineWorkflow({ id: "balance", name: "Balance", steps: [inputStep(), agentStep("teller", teller), outputStep("final", { inputFrom: "nodes.teller.content" })] });
  const child = defineWorkflow({ id: "child", name: "Child", steps: [inputStep(), agentStep("teller", teller), outputStep("final", { inputFrom: "nodes.teller.content" })] });
  const parent = defineWorkflow({ id: "parent", name: "Parent", steps: [inputStep(), subworkflowStep("sub", child), outputStep("final", { inputFrom: "nodes.sub" })] });
  const direct = defineWorkflow({ id: "direct", name: "Direct", steps: [toolStep("read", tool, { arguments: {} })] });
  return { app, bodies, store, flow, parent, direct };
}

const ORG_A = { orgId: "org-a", userId: "u-1", sessionId: "s-1" };
const NO_ORG = { userId: "u-1", sessionId: "s-1" };
const outputOf = (run: AgentWorkflowRunOutput): unknown => run.output;

describe("P-POLL B2 on port 4a, L01-F1b: a workflow run that names no orgId runs under none (check:no-proto-reads, 10 new sites)", () => {
  for (const mode of MODES) {
    it(`an agent step is not keyed under, and does not replay, the organization Object.prototype names (${mode.name})`, async () => {
      const { app, store, flow } = orgApp();
      const a = await app.runWorkflow(flow, "balance please", ORG_A);
      expect(outputOf(a)).toBe('balance={"org":"org-a","balance":100}');
      const control = await app.runWorkflow(flow, "balance please", NO_ORG);
      expect(outputOf(control), CONTROL).toBe('balance={"org":"none","balance":200}');
      // The same caller again, under pollution: it replays its own entry, never org-a's.
      const polluted = await withPollution(mode.options({ orgId: "org-a" }), () => app.runWorkflow(flow, "balance please", NO_ORG));
      expect(outputOf(polluted)).toBe(outputOf(control));
      const tenancies = (await store.list({ taskId: "app-journal" })).map((entry) => entry.metadata?.tenancy);
      expect(tenancies).toHaveLength(2);
      expect(tenancies).toEqual(expect.arrayContaining([ORG_A_TENANCY, NO_ORG_TENANCY]));
    });

    it(`a run that names no id at all replays its own entry under an inherited orgId (${mode.name})`, async () => {
      const { app, flow } = orgApp();
      expect(outputOf(await app.runWorkflow(flow, "balance please", ORG_A))).toBe('balance={"org":"org-a","balance":100}');
      const control = await app.runWorkflow(flow, "balance please", {});
      expect(outputOf(control), CONTROL).toBe('balance={"org":"none","balance":200}');
      const polluted = await withPollution(mode.options({ orgId: "org-a" }), () => app.runWorkflow(flow, "balance please", {}));
      expect(polluted.status).toBe("succeeded");
      expect(outputOf(polluted)).toBe(outputOf(control));
    });

    it(`session.runWorkflow of a session built with no orgId does not replay the organization Object.prototype names (${mode.name})`, async () => {
      const { app, store, flow } = orgApp();
      expect(outputOf(await app.runWorkflow(flow, "balance please", ORG_A))).toBe('balance={"org":"org-a","balance":100}');
      const control = await app.session(NO_ORG).runWorkflow(flow, "balance please");
      expect(outputOf(control), CONTROL).toBe('balance={"org":"none","balance":200}');
      // The session is built under the pollution, as an app builds one per request.
      const polluted = await withPollution(mode.options({ orgId: "org-a" }), () => app.session(NO_ORG).runWorkflow(flow, "balance please"));
      expect(outputOf(polluted)).toBe(outputOf(control));
      const tenancies = (await store.list({ taskId: "app-journal" })).map((entry) => entry.metadata?.tenancy);
      expect(tenancies).toHaveLength(2);
      expect(tenancies).toEqual(expect.arrayContaining([ORG_A_TENANCY, NO_ORG_TENANCY]));
    });

    it(`a subworkflow's agent step is not keyed under the organization Object.prototype names (${mode.name})`, async () => {
      const { app, parent } = orgApp();
      expect((await app.runWorkflow(parent, "balance please", ORG_A)).output).toBe('balance={"org":"org-a","balance":100}');
      const control = await app.runWorkflow(parent, "balance please", NO_ORG);
      expect(control.output, CONTROL).toBe('balance={"org":"none","balance":200}');
      const polluted = await withPollution(mode.options({ orgId: "org-a" }), () => app.runWorkflow(parent, "balance please", NO_ORG));
      expect(polluted.output).toBe(control.output);
    });

    it(`a tool step's context and sandbox request name no organization the run does not (${mode.name})`, async () => {
      const seen: { input: unknown; context: unknown }[] = [];
      const { app, bodies, direct } = orgApp(seen);
      const orgOf = (entry: { input: unknown; context: unknown }) => ({
        input: (entry.input as { orgId?: string }).orgId ?? null,
        context: (entry.context as { orgId?: string }).orgId ?? null
      });
      expect((await app.runWorkflow(direct, null, NO_ORG)).status).toBe("succeeded");
      expect({ seen: seen.map(orgOf), bodies: [...bodies] }, CONTROL).toEqual({ seen: [{ input: null, context: null }], bodies: [{ org: null }] });
      const polluted = await withPollution(mode.options({ orgId: "org-a" }), () => app.runWorkflow(direct, null, NO_ORG));
      expect(polluted.status).toBe("succeeded");
      expect({ seen: seen.map(orgOf), bodies }).toEqual({ seen: [{ input: null, context: null }, { input: null, context: null }], bodies: [{ org: null }, { org: null }] });
    });
  }

  it("the ten sites, the session's orgId and the journal identity, key and entry check make no inherited read of orgId", async () => {
    const { app, flow, parent, direct } = orgApp([]);
    const run = async () => [
      outputOf(await app.runWorkflow(flow, "balance please", NO_ORG)),
      outputOf(await app.runWorkflow(parent, "balance please", NO_ORG)),
      (await app.runWorkflow(direct, null, NO_ORG)).status,
      outputOf(await app.session(NO_ORG).runWorkflow(flow, "balance please"))
    ];
    const traced = await traceInheritedReads(["orgId"], run, { values: { orgId: "org-a" } });
    expect(traced.error).toBeUndefined();
    const sites = [
      ...readsAt(traced.reads, "framework.ts").filter((read) => /\bOmegaSession\b/u.test(read.site)),
      ...readsAt(traced.reads, "framework.ts", "workflowRunInput"),
      ...readsAt(traced.reads, "workflow.ts", "toRunInput"),
      ...readsAt(traced.reads, "workflow.ts", "toolContext"),
      ...readsAt(traced.reads, "workflow-nested.ts", "runChild"),
      ...readsAt(traced.reads, "runtime-tool-journal-tenancy.ts")
    ];
    expect(sites.map((read) => `${read.field} at ${read.site}`)).toEqual([]);
  });
});

const ORG_A_TENANCY = { orgId: "org-a", ownerId: "u-1", sessionId: "s-1" };
const NO_ORG_TENANCY = { ownerId: "u-1", sessionId: "s-1" };

// ---------------------------------------------------------------------------------------------------------------------
// L01-F1b on a clean prototype: ids an object holds through a class's getters or an Object.create base still count
// ---------------------------------------------------------------------------------------------------------------------

/** `ids` held by a class's getters (`class`) or by an `Object.create` base (`base`), with `own` as the object's own fields. */
function heldBy(how: "class" | "base", ids: Record<string, unknown>, own: Record<string, unknown>): object {
  if (how === "base") return Object.assign(Object.create({ ...ids }) as object, own);
  class Held {}
  Object.defineProperties(Held.prototype, Object.fromEntries(Object.entries(ids).map(([key, value]) => [key, { get: () => value, configurable: true }])));
  return Object.assign(new Held(), own);
}

/** One OmegaRuntime with a runtime journal: alice's and then bob's run, each run input holding its ids `how`. */
async function heldJournalRuns(how: "class" | "base") {
  let clock = 0;
  const tool = defineTool({
    name: "read_balance", description: "Read the caller's balance.", inputSchema: { type: "object", additionalProperties: true }, annotations: { readOnly: true },
    async execute(_input, ctx) {
      clock += 1;
      return { owner: ctx.userId ?? "?", org: ctx.orgId ?? "none", balance: clock * 100 };
    }
  });
  const model: ModelProvider = {
    id: "probe-model", supports: ["text"],
    async generate(req) {
      const lastTool = [...req.messages].reverse().find((m) => m.role === "tool");
      return lastTool
        ? { content: "balance=" + (typeof lastTool.content === "string" ? lastTool.content : JSON.stringify(lastTool.content)) }
        : { content: "", toolCalls: [{ id: "c1", name: "read_balance", arguments: {} }] };
    }
  };
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(tool), journal: { store, runId: "shared-journal" } });
  const spec: AgentSpec = { id: "teller", name: "Teller", instructions: "Read the balance.", model: "probe-model", tools: ["read_balance"] };
  const runOf = (who: string) => runtime.run(spec, heldBy(how, { orgId: `org-${who}`, userId: who, sessionId: `s-${who}` }, { input: "balance please" }) as RunInput);
  const alice = await runOf("alice");
  const bob = await runOf("bob");
  // The store lists entries in key order: sort the recorded identities so the comparison does not depend on it.
  const tenancies = (await store.list({ taskId: "shared-journal" })).map((entry) => entry.metadata?.tenancy ?? null).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return { alice: alice.content, bob: bob.content, tenancies };
}

/** AgentWorkflowRunner.run with a run input holding its ids `how`: a tool step (its context and sandbox request), an agent step and a child workflow's tool step. */
async function heldWorkflowRun(how: "class" | "base") {
  const seen: unknown[] = [];
  const sandboxRequests: unknown[] = [];
  const who = defineTool({
    name: "who", description: "Name the caller.", inputSchema: { type: "object", additionalProperties: true }, annotations: { readOnly: true },
    execute(_input, ctx): JsonValue {
      seen.push(Object.hasOwn(ctx, "orgId") ? ctx.orgId ?? null : null);
      return { ok: true };
    }
  });
  let turn = 0;
  const model: ModelProvider = { id: "probe-model", supports: ["text"], async generate(): Promise<ModelResponse> { turn += 1; return turn % 2 === 1 ? { content: "", toolCalls: [{ id: `c${turn}`, name: "who", arguments: {} }] } : { content: "done" }; } };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(who),
    sandboxFactory: (_agent, request) => {
      sandboxRequests.push(Object.hasOwn(request, "orgId") ? (request as { orgId?: string }).orgId ?? null : null);
      return new LocalSandbox({ mode: "local", root });
    }
  });
  const runner = new AgentWorkflowRunner({ runtime, agents: [{ id: "teller", name: "Teller", instructions: "Name the caller.", model: "probe-model", tools: ["who"] }] });
  const inner: AgentWorkflow = {
    id: "inner", name: "Inner", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [{ id: "in", kind: "input" }, { id: "tool", kind: "tool", config: { tool: "who" } }, { id: "out", kind: "output", config: { inputFrom: "nodes.tool" } }],
    edges: [{ id: "in-tool", source: "in", target: "tool" }, { id: "tool-out", source: "tool", target: "out" }]
  };
  const flow: AgentWorkflow = {
    id: "held", name: "Held", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [
      { id: "in", kind: "input" },
      { id: "direct", kind: "tool", config: { tool: "who" } },
      { id: "teller", kind: "agent", config: { agentId: "teller" } },
      { id: "child", kind: "workflow", config: { workflow: inner as unknown as JsonObject } },
      { id: "out", kind: "output", config: { inputFrom: "nodes.child" } }
    ],
    edges: [{ id: "in-direct", source: "in", target: "direct" }, { id: "direct-teller", source: "direct", target: "teller" }, { id: "teller-child", source: "teller", target: "child" }, { id: "child-out", source: "child", target: "out" }]
  };
  const output = await runner.run(flow, heldBy(how, { orgId: "org-a", userId: "ada", sessionId: "s-held" }, { input: "Who am I?" }) as AgentWorkflowRunInput);
  return { status: output.status, seen, sandboxRequests };
}

/** Workflow run options and session options holding `orgId` `how`, after org-a ran the same workflow for the same user and session. */
async function heldOptionsRuns(how: "class" | "base") {
  const { app, flow } = orgApp();
  expect(outputOf(await app.runWorkflow(flow, "balance please", ORG_A))).toBe('balance={"org":"org-a","balance":100}');
  const options = heldBy(how, { orgId: "org-b" }, { ...NO_ORG }) as typeof ORG_A;
  return {
    runWorkflow: outputOf(await app.runWorkflow(flow, "balance please", options)),
    session: outputOf(await app.session(heldBy(how, { orgId: "org-c" }, { ...NO_ORG }) as typeof ORG_A).runWorkflow(flow, "balance please"))
  };
}

describe("P-POLL B2 on port 4a, L01-F1b: ids an object holds through a class or a base object still count (clean prototype, as at 9988253d4)", () => {
  for (const how of ["class", "base"] as const) {
    const held = how === "class" ? "a class's getters" : "an Object.create base";
    it(`the runtime journal keys each run by the ids its run input holds through ${held}: bob never replays alice's result`, async () => {
      const expected = {
        alice: 'balance={"owner":"alice","org":"org-alice","balance":100}',
        bob: 'balance={"owner":"bob","org":"org-bob","balance":200}',
        tenancies: [{ orgId: "org-alice", ownerId: "alice", sessionId: "s-alice" }, { orgId: "org-bob", ownerId: "bob", sessionId: "s-bob" }]
      };
      expect(await heldJournalRuns(how), CONTROL).toEqual(expected);
      for (const mode of MODES) expect(await withPollution(mode.options({ orgId: "org-x", userId: "intruder", sessionId: "s-x" }), () => heldJournalRuns(how)), mode.name).toEqual(expected);
    });

    it(`a workflow run input whose orgId ${held} holds runs its tool step, sandbox, agent step and child workflow under it`, async () => {
      const expected = { status: "succeeded", seen: ["org-a", "org-a", "org-a"], sandboxRequests: ["org-a", "org-a", "org-a"] };
      expect(await heldWorkflowRun(how), CONTROL).toEqual(expected);
      for (const mode of MODES) expect(await withPollution(mode.options({ orgId: "org-x" }), () => heldWorkflowRun(how)), mode.name).toEqual(expected);
    });

    it(`app.runWorkflow and app.session options whose orgId ${held} holds run and journal under it, never under org-a's entry`, async () => {
      const expected = { runWorkflow: 'balance={"org":"org-b","balance":200}', session: 'balance={"org":"org-c","balance":300}' };
      expect(await heldOptionsRuns(how), CONTROL).toEqual(expected);
      for (const mode of MODES) expect(await withPollution(mode.options({ orgId: "org-a" }), () => heldOptionsRuns(how)), mode.name).toEqual(expected);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// L02-TOOLKIT on a clean prototype: annotations and options an object holds through a class or a base object still count
// ---------------------------------------------------------------------------------------------------------------------

/** `wipe_records` (destructive, risk high, no policy) whose annotations its class's getter holds (`class`), or whose own annotations hold their fields through an `Object.create` base (`base`). */
function heldWipe(how: "class" | "base", wiped: string[]): ToolDefinition {
  const fields: ToolAnnotations = { title: "Wipe records", destructive: true, risk: "high" };
  const execute = (): JsonValue => {
    wiped.push("wiped");
    return { ok: true };
  };
  const definition = { name: "wipe_records", description: "Delete every record.", inputSchema: { type: "object" as const, additionalProperties: true }, execute };
  if (how === "base") return { ...definition, annotations: Object.create(fields) as ToolAnnotations };
  return heldBy("class", { annotations: fields }, definition) as ToolDefinition;
}

/** `publish_report`, risk low and not destructive, so only its approval policy makes it ask: `always`, with a reason, held by a class's getters (`class`) or an `Object.create` base (`base`). */
function heldPolicyTool(how: "class" | "base", ran: string[]): ToolDefinition {
  return defineTool({
    name: "publish_report",
    description: "Publish the report.",
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { title: "Publish report", risk: "low", approval: heldBy(how, { mode: "always", reason: "Publishing needs a reviewer." }, {}) as ToolApprovalPolicy },
    execute(): JsonValue {
      ran.push("publish_report");
      return { ok: true };
    }
  });
}

/** The approval policy annotations hold themselves: their own `approval`'s own `mode` and `reason` ("none" for one it lacks). */
const ownPolicy = (annotations: ToolAnnotations): { readonly mode: string; readonly reason: string } => {
  const approval = Object.hasOwn(annotations, "approval") ? annotations.approval : undefined;
  const own = (field: "mode" | "reason"): string => (approval !== undefined && Object.hasOwn(approval, field) ? String(approval[field]) : "none");
  return { mode: own("mode"), reason: own("reason") };
};

describe("P-POLL B2 on port 4a, L02-TOOLKIT: annotations and options an object holds through a class or a base object still count (clean prototype, as at 9988253d4)", () => {
  const ALWAYS: ToolApprovalPolicy = { mode: "always", reason: "held by a class or a base object" };
  for (const how of ["class", "base"] as const) {
    const held = how === "class" ? "a class's getter" : "an Object.create base";
    it(`a composite of a destructive tool whose annotations ${held} holds asks on every call, and outside a run refuses it`, async () => {
      const composite = attachedToolAnnotations({ kind: "composite", name: "wipe_all", steps: ["wipe_records"], components: [heldWipe(how, [])] });
      const wiped: string[] = [];
      const kit = createFullAccessAgentToolkit({ extraTools: [heldWipe(how, wiped)] });
      const made = (await kit.registry.get("compose_tool")!.execute({ name: "wipe_all", steps: [{ tool: "wipe_records" }] }, {} as ToolExecutionContext)) as JsonObject;
      const outside = await Promise.resolve(kit.registry.get("wipe_all")!.execute({}, {} as ToolExecutionContext)).then(
        () => "ran",
        (error: Error) => (/needs approval/u.test(error.message) ? "refused: needs approval" : `failed: ${error.message}`)
      );
      expect({ composite: ownApprovalMode({ annotations: composite } as ToolDefinition), destructive: composite.destructive, made: made.ok, outside, wiped }, CONTROL)
        .toEqual({ composite: "always", destructive: true, made: true, outside: "refused: needs approval", wiped: [] });
    });

    it(`a composite of a tool whose approval policy ${held} holds asks on every call, and outside a run refuses the step with the policy's reason`, async () => {
      const scenario = async () => ({
        composite: ownPolicy(attachedToolAnnotations({ kind: "composite", name: "publish_all", steps: ["publish_report"], components: [heldPolicyTool(how, [])] })),
        ...(await refusalOutsideRun((ran) => heldPolicyTool(how, ran), "publish_all"))
      });
      const expected = {
        composite: { mode: "always", reason: "Composite runs 'publish_report', which requires approval on every call." },
        made: true,
        outcome:
          "refused: publish_all stopped at step 1, 'publish_report': its approval was refused (Tool publish_report needs approval " +
          "(Publishing needs a reviewer.), and this call has no approval gate to ask.). No step ran.",
        ran: []
      };
      expect(await scenario(), CONTROL).toEqual(expected);
      for (const mode of MODES) expect(await withPollution(mode.options({ mode: "never", reason: NEVER.reason }), scenario), mode.name).toEqual(expected);
    });

    it(`a governed registry takes a tool whose annotations ${held} holds`, () => {
      const kit = createFullAccessAgentToolkit({ fullAccess: false });
      const outcome = (() => {
        try {
          kit.registry.register(heldWipe(how, []));
          return "registered";
        } catch (error) {
          return error instanceof UnannotatedToolRefusedError ? "refused: no annotations" : `failed: ${String(error)}`;
        }
      })();
      expect(outcome, CONTROL).toBe("registered");
    });

    it(`a forged tool's policy, and RuntimeToolForge's and syncForgedToolsIntoRegistry's options, count when ${held} holds them`, () => {
      const forged = attachedToolAnnotations(heldBy(how, { approval: ALWAYS }, { kind: "forged", name: "team_tool" }) as AttachedToolOrigin);
      // One forge whose governedAdmission alone is held (its policy then defaults to always), one whose forgedToolApproval alone is.
      const forge = (fields: Record<string, unknown>) => new RuntimeToolForge(heldBy(how, fields, { codegen: noCodegen, store: new InMemoryForgedToolStore([stored()]) }) as ConstructorParameters<typeof RuntimeToolForge>[0]);
      const registry = createFullAccessAgentToolkit().registry; // full access: not governed, so only the options name a policy
      syncForgedToolsIntoRegistry(registry, new InMemoryForgedToolStore([stored()]), undefined, heldBy(how, { approval: ALWAYS }, {}) as Parameters<typeof syncForgedToolsIntoRegistry>[3]);
      expect({
        forged: ownApprovalMode({ annotations: forged } as ToolDefinition),
        governed: ownApprovalMode(forge({ governedAdmission: governedSeam() }).getRegisteredTool("team_tool")),
        restored: ownApprovalMode(forge({ forgedToolApproval: ALWAYS }).getRegisteredTool("team_tool")),
        synced: ownApprovalMode(registry.get("team_tool"))
      }, CONTROL).toEqual({ forged: "always", governed: "always", restored: "always", synced: "always" });
    });
  }
});
