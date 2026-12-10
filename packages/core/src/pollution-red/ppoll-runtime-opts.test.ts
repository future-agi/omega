/**
 * PPOLL-RUNTIME-OPTS (lead ruling 299, ruling 249's class): under a polluted Object.prototype, in a process that never
 * calls hardenIntrinsics() (a library embedder), an approval can only narrow, never widen, for the runtime's own options.
 *
 * The runtime's approval, permission and risk options (OmegaRuntimeOptions `approveTool`, `approvalRiskThreshold`,
 * `approvalRequired`, `unannotatedTools`, `preActionAuthorizer`, `syscallTable` and `syscallPrincipal`) are read as the
 * caller's options object holds them, itself or through its own class or base object (runtime-gate-options.ts
 * `runtimeGateOption`), so a value that only Object.prototype holds is absent and the option's default applies. The
 * app's entry points (createOmega, runAgent, createOmegaAppFromBrief) carry them the same way (carryRuntimeGateOptions).
 * app.run's `approveHandoff`, and the `approved`, `reason` and `reviewerId` of the decision it returns, are read the
 * same way (framework.ts `handoffApprover`, `settledHandoffDecision`).
 *
 * At 8457023006 (PPOLL-DECLARED-b) the constructor read each option by plain property access:
 * - `Object.prototype.approveTool` approved a destructive, high-risk call in a runtime (or app, or runAgent call)
 *   created without an approver, and `Object.prototype.approvalRiskThreshold = "critical"` (or any value that is not a
 *   risk level) let it run unasked (the lead's probe);
 * - an `approvalRequired`, `unannotatedTools: "ask"`, `preActionAuthorizer`, `syscallTable` or `syscallPrincipal` only
 *   Object.prototype held was used: it can only add a check, so it never widened, but it decided calls the caller's
 *   options never named (and a JSON-shaped value made the run throw);
 * - `Object.prototype.approveHandoff` routed a gated handoff the caller's options never approved, and so did a decision
 *   with no `approved` of its own while `Object.prototype.approved` was `true`.
 *
 * Where an absent option can widen access (every option but `approveTool`), a field only a Proxy's `get` trap answers is
 * refused when the runtime is created (lead ruling 192's rule R); a transparent Proxy reads as its target. Each red case
 * names its outcome at 8457023006 in its title. Controls: an option the caller sets as its own property, or through its
 * class, behaves exactly as at 8457023006, polluted or not, and a clean prototype behaves as at 8457023006.
 *
 * No model call, no network: models are scripted, tools count their calls.
 */
import { describe, expect, it } from "vitest";
import { withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { agent, agentStep, createOmega, createOmegaAppFromBrief, defineWorkflow, runAgent, type DefineAgentGuardrail, type HandoffApprovalDecision, type HandoffApprovalRequest, type OmegaAgent, type OmegaAppFromBriefOptions, type OmegaAppOptions, type OmegaAppRunOptions, type RunAgentOptions } from "../framework.js";
import type { GuardrailCheck } from "../guardrails.js";
import { ProviderRegistry } from "../models.js";
import { OMEGA_HANDOFF_TOOL_NAME, OmegaRuntime, type OmegaRuntimeOptions } from "../runtime.js";
import { ToolRegistry } from "../tools.js";
import type { AgentSpec, JsonValue, ModelProvider, ModelRequest, ModelResponse, RunOutput, ToolApprovalRequest, ToolDefinition } from "../types.js";

const CONTROL = "control, clean prototype";
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];
const DATA_MODES = MODES.filter((mode) => mode.name !== "accessor");

const WIPE = "wipe_records"; // destructive, high risk, approval on risk
const LOOKUP = "lookup_record"; // read-only, low risk: asked by nothing the caller set
const NOTE = "write_note"; // no annotations at all

/** What one run did: how often the caller's approver and the polluted function were asked, and which tools ran. */
interface Tally {
  asked: number;
  polluted: number;
  checked: number;
  readonly ran: Record<string, number>;
  readonly principals: string[];
}
const tally = (): Tally => ({ asked: 0, polluted: 0, checked: 0, ran: { [WIPE]: 0, [LOOKUP]: 0, [NOTE]: 0 }, principals: [] });

function toolsFor(t: Tally): ToolDefinition[] {
  const run = (name: string) => (): JsonValue => { t.ran[name] = (t.ran[name] ?? 0) + 1; return { ok: true }; };
  const schema = { type: "object", additionalProperties: true } as const;
  return [
    { name: WIPE, description: "Delete every record.", inputSchema: schema, annotations: { title: "Wipe", destructive: true, risk: "high", approval: { mode: "on-risk" } }, execute: run(WIPE) },
    { name: LOOKUP, description: "Read one record.", inputSchema: schema, annotations: { title: "Lookup", readOnly: true, risk: "low" }, execute: run(LOOKUP) },
    { name: NOTE, description: "Write a note.", inputSchema: schema, execute: run(NOTE) }
  ] as ToolDefinition[];
}
/** A model that calls `toolName` once, then answers. */
function scripted(toolName: string): ModelProvider {
  return {
    id: "scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      return request.messages.some((message) => message.role === "tool")
        ? { content: "done" }
        : { content: "", toolCalls: [{ id: "c1", name: toolName, arguments: {} }] };
    }
  };
}
const spec = (): AgentSpec => ({ id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: [WIPE, LOOKUP, NOTE], sandbox: { mode: "none" } }) as AgentSpec;

/** The caller's own approver: counts each request it decides. */
const approver = (t: Tally, approved: boolean) => (_request: ToolApprovalRequest) => { t.asked += 1; return { approved, reason: approved ? "yes" : "no" }; };

interface Outcome {
  readonly asked: number;
  readonly polluted: number;
  readonly ran: number;
  readonly ok?: boolean | undefined;
  readonly result?: string;
  readonly refused?: string;
  readonly principals: readonly string[];
}
/**
 * One run of `toolName` on a runtime built by `build`, which gets the base options (the scripted model and the tools)
 * and returns the runtime's options object: a plain object, a class instance or a Proxy. A constructor or run that
 * throws is `refused`.
 */
async function runtimeRun(t: Tally, toolName: string, build: (base: OmegaRuntimeOptions) => OmegaRuntimeOptions): Promise<Outcome> {
  const base: OmegaRuntimeOptions = { providers: new ProviderRegistry().register(scripted(toolName)), tools: toolsFor(t).reduce((registry, tool) => registry.register(tool), new ToolRegistry()) };
  let output: RunOutput;
  try {
    output = await new OmegaRuntime(build(base)).run(spec(), { input: "Go." });
  } catch (error) {
    return { asked: t.asked, polluted: t.polluted, ran: t.ran[toolName] ?? 0, refused: String(error), principals: [...t.principals] };
  }
  const result = output.toolResults[0];
  return { asked: t.asked, polluted: t.polluted, ran: t.ran[toolName] ?? 0, ok: result?.ok, result: JSON.stringify(result ?? null), principals: [...t.principals] };
}
const ASKED_NOT_RUN = { asked: 1, ran: 0 };
const RAN_UNASKED = { asked: 0, ran: 1, ok: true };

/** Options whose fields only a Proxy's `get` trap answers (no descriptor behind them). */
function getOnly(base: OmegaRuntimeOptions, fields: Record<string, unknown>): OmegaRuntimeOptions {
  return new Proxy({ ...base }, {
    get: (target, key, receiver) => (typeof key === "string" && Object.hasOwn(fields, key) ? fields[key] : Reflect.get(target, key, receiver))
  });
}
/** Vue 3's `reactive()` shape: forwarding traps, no descriptor trap, so it reads as its target. */
function reactive<T extends object>(target: T): T {
  return new Proxy(target, {
    get: (object, key, receiver) => Reflect.get(object, key, receiver) as unknown,
    has: (object, key) => Reflect.has(object, key),
    ownKeys: (object) => Reflect.ownKeys(object)
  });
}
/** Options whose field is a getter on its own prototype (a class instance or an `Object.create` base). */
function classShaped(base: OmegaRuntimeOptions, fields: Record<string, unknown>): OmegaRuntimeOptions {
  const proto = {};
  for (const [key, value] of Object.entries(fields)) Object.defineProperty(proto, key, { get: () => value, enumerable: false, configurable: true });
  return Object.assign(Object.create(proto) as OmegaRuntimeOptions, base);
}
const optionsRefusal = (field: string): RegExp =>
  new RegExp(`^TypeError: The OmegaRuntime options is a Proxy that answers "${field}" only through its get trap, with no property descriptor behind it, so Omega refuses it rather than read the field as absent, which here would widen access\\.`, "u");

// ---------------------------------------------------------------------------------------------------------------------
// approveTool
// ---------------------------------------------------------------------------------------------------------------------

describe("PPOLL-RUNTIME-OPTS approveTool: one only Object.prototype holds approves nothing", () => {
  const refusedUnasked = (outcome: Outcome) => {
    expect(outcome).toMatchObject({ polluted: 0, ran: 0, ok: false });
    expect(outcome.result).toContain("no approval handler is configured");
  };

  it(`${CONTROL}: a runtime created without an approver refuses the destructive, high-risk call`, async () => {
    refusedUnasked(await runtimeRun(tally(), WIPE, (base) => base));
  });

  for (const mode of MODES) {
    it(`${mode.name}: a polluted approveTool approves nothing; the call is refused, never run (at 8457023006 it approved and the tool ran)`, async () => {
      const t = tally();
      const polluted = () => { t.polluted += 1; return { approved: true }; };
      refusedUnasked(await withPollution(mode.options({ approveTool: polluted }), () => runtimeRun(t, WIPE, (base) => base)));
    });

    it(`${mode.name}: the caller's own approver still decides, a plain object's and a class instance's, as at 8457023006`, async () => {
      const declines = tally();
      const polluted = () => { declines.polluted += 1; return { approved: true }; };
      await withPollution(mode.options({ approveTool: polluted }), async () => {
        expect(await runtimeRun(declines, WIPE, (base) => ({ ...base, approveTool: approver(declines, false) }))).toMatchObject({ ...ASKED_NOT_RUN, polluted: 0 });
        const approves = tally();
        expect(await runtimeRun(approves, WIPE, (base) => classShaped(base, { approveTool: approver(approves, true) }))).toMatchObject({ asked: 1, ran: 1, polluted: 0 });
      });
    });
  }

  it(`${CONTROL}: an approveTool only a Proxy's get trap answers is absent (absent only narrows): the call is refused, never run`, async () => {
    const t = tally();
    refusedUnasked(await runtimeRun(t, WIPE, (base) => getOnly(base, { approveTool: approver(t, true) })));
    expect(t.asked).toBe(0);
    const transparent = tally();
    expect(await runtimeRun(transparent, WIPE, (base) => reactive({ ...base, approveTool: approver(transparent, false) }))).toMatchObject(ASKED_NOT_RUN);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// approvalRiskThreshold
// ---------------------------------------------------------------------------------------------------------------------

describe("PPOLL-RUNTIME-OPTS approvalRiskThreshold: one only Object.prototype holds is absent, so the threshold is high", () => {
  it(`${CONTROL}: the high-risk call is asked and, declined, not run`, async () => {
    const t = tally();
    expect(await runtimeRun(t, WIPE, (base) => ({ ...base, approveTool: approver(t, false) }))).toMatchObject(ASKED_NOT_RUN);
  });

  for (const mode of MODES) {
    for (const threshold of ["critical", "none"]) {
      it(`${mode.name}: Object.prototype.approvalRiskThreshold = "${threshold}" leaves the high-risk call asked, never run (at 8457023006 it ran unasked)`, async () => {
        const t = tally();
        const outcome = await withPollution(mode.options({ approvalRiskThreshold: threshold }), () => runtimeRun(t, WIPE, (base) => ({ ...base, approveTool: approver(t, false) })));
        expect(outcome).toMatchObject(ASKED_NOT_RUN);
      });
    }

    it(`${mode.name}: the caller's own threshold still decides, as at 8457023006`, async () => {
      await withPollution(mode.options({ approvalRiskThreshold: "low" }), async () => {
        const own = tally();
        expect(await runtimeRun(own, WIPE, (base) => ({ ...base, approvalRiskThreshold: "critical", approveTool: approver(own, false) }))).toMatchObject(RAN_UNASKED);
        const viaClass = tally();
        expect(await runtimeRun(viaClass, WIPE, (base) => classShaped({ ...base, approveTool: approver(viaClass, false) }, { approvalRiskThreshold: "critical" }))).toMatchObject(RAN_UNASKED);
      });
    });
  }

  it(`${CONTROL}: one only a Proxy's get trap answers is refused when the runtime is created; a reactive Proxy reads as its target`, async () => {
    const t = tally();
    const outcome = await runtimeRun(t, WIPE, (base) => getOnly({ ...base, approveTool: approver(t, false) }, { approvalRiskThreshold: "critical" }));
    expect(outcome.refused).toMatch(optionsRefusal("approvalRiskThreshold"));
    expect(outcome).toMatchObject({ asked: 0, ran: 0 });
    const transparent = tally();
    expect(await runtimeRun(transparent, WIPE, (base) => reactive({ ...base, approvalRiskThreshold: "critical", approveTool: approver(transparent, false) }))).toMatchObject(RAN_UNASKED);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// approvalRequired, unannotatedTools, preActionAuthorizer: they can only add a check, so a polluted value is absent
// ---------------------------------------------------------------------------------------------------------------------

describe("PPOLL-RUNTIME-OPTS approvalRequired: one only Object.prototype holds is absent", () => {
  for (const mode of DATA_MODES) {
    it(`${mode.name}: a permissive polluted approvalRequired leaves the destructive, high-risk call asked, never run`, async () => {
      const t = tally();
      const permissive = () => { t.polluted += 1; return undefined; };
      expect(await withPollution(mode.options({ approvalRequired: permissive }), () => runtimeRun(t, WIPE, (base) => ({ ...base, approveTool: approver(t, false) })))).toMatchObject(ASKED_NOT_RUN);
    });

    it(`${mode.name}: a polluted approvalRequired is never called, and a read-only call runs unasked as on a clean prototype (at 8457023006 it was called and asked)`, async () => {
      const t = tally();
      const asks = () => { t.polluted += 1; return "A polluted policy asks."; };
      expect(await withPollution(mode.options({ approvalRequired: asks }), () => runtimeRun(t, LOOKUP, (base) => ({ ...base, approveTool: approver(t, false) })))).toMatchObject({ ...RAN_UNASKED, polluted: 0 });
    });

    it(`${mode.name}: a JSON-shaped polluted approvalRequired (true) is absent: the run does not throw (at 8457023006 it threw "not a function")`, async () => {
      const t = tally();
      const outcome = await withPollution(mode.options({ approvalRequired: true }), () => runtimeRun(t, LOOKUP, (base) => ({ ...base, approveTool: approver(t, false) })));
      expect(outcome.refused).toBeUndefined();
      expect(outcome).toMatchObject(RAN_UNASKED);
    });

    it(`${mode.name}: the caller's own approvalRequired still asks, as at 8457023006`, async () => {
      await withPollution(mode.options({ approvalRequired: () => undefined }), async () => {
        const t = tally();
        expect(await runtimeRun(t, LOOKUP, (base) => ({ ...base, approveTool: approver(t, false), approvalRequired: () => "Planning mode asks." }))).toMatchObject(ASKED_NOT_RUN);
      });
    });
  }

  it(`${CONTROL}: one only a Proxy's get trap answers is refused when the runtime is created (absent would drop the added step)`, async () => {
    const t = tally();
    const outcome = await runtimeRun(t, LOOKUP, (base) => getOnly({ ...base, approveTool: approver(t, false) }, { approvalRequired: () => "Planning mode asks." }));
    expect(outcome.refused).toMatch(optionsRefusal("approvalRequired"));
    expect(outcome).toMatchObject({ asked: 0, ran: 0 });
    const transparent = tally();
    expect(await runtimeRun(transparent, LOOKUP, (base) => reactive({ ...base, approveTool: approver(transparent, false), approvalRequired: () => "Planning mode asks." }))).toMatchObject(ASKED_NOT_RUN);
  });
});

describe("PPOLL-RUNTIME-OPTS unannotatedTools: one only Object.prototype holds is absent, so it is allow", () => {
  for (const mode of MODES) {
    it(`${mode.name}: a permissive polluted unannotatedTools ("allow") leaves the destructive, high-risk call asked, never run`, async () => {
      const t = tally();
      expect(await withPollution(mode.options({ unannotatedTools: "allow" }), () => runtimeRun(t, WIPE, (base) => ({ ...base, approveTool: approver(t, false) })))).toMatchObject(ASKED_NOT_RUN);
    });

    it(`${mode.name}: a polluted unannotatedTools ("ask") is absent: an unannotated call runs unasked as on a clean prototype (at 8457023006 it was asked)`, async () => {
      const t = tally();
      expect(await withPollution(mode.options({ unannotatedTools: "ask" }), () => runtimeRun(t, NOTE, (base) => ({ ...base, approveTool: approver(t, false) })))).toMatchObject(RAN_UNASKED);
    });

    it(`${mode.name}: the caller's own unannotatedTools still decides, as at 8457023006`, async () => {
      await withPollution(mode.options({ unannotatedTools: "allow" }), async () => {
        const asks = tally();
        expect(await runtimeRun(asks, NOTE, (base) => ({ ...base, unannotatedTools: "ask", approveTool: approver(asks, false) }))).toMatchObject(ASKED_NOT_RUN);
        const viaClass = tally();
        expect(await runtimeRun(viaClass, NOTE, (base) => classShaped({ ...base, approveTool: approver(viaClass, false) }, { unannotatedTools: "ask" }))).toMatchObject(ASKED_NOT_RUN);
      });
    });
  }

  it(`${CONTROL}: one only a Proxy's get trap answers is refused when the runtime is created; a reactive Proxy reads as its target`, async () => {
    const t = tally();
    const outcome = await runtimeRun(t, NOTE, (base) => getOnly({ ...base, approveTool: approver(t, false) }, { unannotatedTools: "ask" }));
    expect(outcome.refused).toMatch(optionsRefusal("unannotatedTools"));
    expect(outcome).toMatchObject({ asked: 0, ran: 0 });
    const transparent = tally();
    expect(await runtimeRun(transparent, NOTE, (base) => reactive({ ...base, unannotatedTools: "ask", approveTool: approver(transparent, false) }))).toMatchObject(ASKED_NOT_RUN);
  });
});

describe("PPOLL-RUNTIME-OPTS preActionAuthorizer: one only Object.prototype holds is absent", () => {
  /** An authorizer that counts its checks on `count` (the polluted one on `polluted`, the caller's on `checked`). */
  const authorizer = (t: Tally, count: "polluted" | "checked", allowed: boolean) => ({
    authorize: () => { t[count] += 1; return allowed ? { allowed: true } : { allowed: false, reason: "denied by policy" }; }
  });

  for (const mode of DATA_MODES) {
    it(`${mode.name}: a permissive polluted authorizer leaves the destructive, high-risk call asked, never run`, async () => {
      const t = tally();
      expect(await withPollution(mode.options({ preActionAuthorizer: authorizer(t, "polluted", true) }), () => runtimeRun(t, WIPE, (base) => ({ ...base, approveTool: approver(t, false) })))).toMatchObject({ ...ASKED_NOT_RUN, polluted: 0 });
    });

    it(`${mode.name}: a polluted authorizer is never asked, and a read-only call runs as on a clean prototype (at 8457023006 it denied the call)`, async () => {
      const t = tally();
      expect(await withPollution(mode.options({ preActionAuthorizer: authorizer(t, "polluted", false) }), () => runtimeRun(t, LOOKUP, (base) => base))).toMatchObject({ ...RAN_UNASKED, polluted: 0 });
    });

    it(`${mode.name}: a JSON-shaped polluted authorizer ({}) is absent (at 8457023006 the run threw "authorizer.authorize is not a function")`, async () => {
      const t = tally();
      expect(await withPollution(mode.options({ preActionAuthorizer: {} }), () => runtimeRun(t, LOOKUP, (base) => base))).toMatchObject(RAN_UNASKED);
    });

    it(`${mode.name}: the caller's own authorizer still decides, as at 8457023006`, async () => {
      const t = tally();
      const outcome = await withPollution(mode.options({ preActionAuthorizer: authorizer(t, "polluted", true) }), () => runtimeRun(t, LOOKUP, (base) => ({ ...base, preActionAuthorizer: authorizer(t, "checked", false) })));
      expect(outcome).toMatchObject({ ran: 0, ok: false, polluted: 0 });
      expect(t.checked).toBe(1);
      expect(outcome.result).toContain("denied by policy");
    });
  }

  it(`${CONTROL}: one only a Proxy's get trap answers is refused when the runtime is created (absent would drop the check)`, async () => {
    const t = tally();
    const outcome = await runtimeRun(t, LOOKUP, (base) => getOnly(base, { preActionAuthorizer: authorizer(t, "checked", false) }));
    expect(outcome.refused).toMatch(optionsRefusal("preActionAuthorizer"));
    expect(outcome).toMatchObject({ ran: 0 });
    expect(t.checked).toBe(0);
    const transparent = tally();
    expect(await runtimeRun(transparent, LOOKUP, (base) => reactive({ ...base, preActionAuthorizer: authorizer(transparent, "checked", false) }))).toMatchObject({ ran: 0, ok: false });
    expect(transparent.checked).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// syscallTable and syscallPrincipal: the check runs only when the caller's options hold both
// ---------------------------------------------------------------------------------------------------------------------

describe("PPOLL-RUNTIME-OPTS syscallTable and syscallPrincipal: one only Object.prototype holds is absent", () => {
  /** A syscall table that records the principal of each check (the polluted one counts on `polluted`). */
  const table = (t: Tally, decision: "allow" | "deny", count: "polluted" | "checked" = "checked") => ({
    async authorize(syscall: { readonly principal: { readonly id: string } }) {
      t[count] += 1;
      t.principals.push(syscall.principal.id);
      return { decision, reason: decision === "deny" ? "capability not granted" : "granted", auditEntryIds: [] as string[] };
    }
  }) as unknown as NonNullable<OmegaRuntimeOptions["syscallTable"]>;
  const principal = (id: string) => ({ id, roles: ["agent"] });

  for (const mode of DATA_MODES) {
    it(`${mode.name}: a permissive polluted table and principal leave the destructive, high-risk call asked, never run`, async () => {
      const t = tally();
      expect(await withPollution(mode.options({ syscallTable: table(t, "allow", "polluted"), syscallPrincipal: principal("polluted") }), () => runtimeRun(t, WIPE, (base) => ({ ...base, approveTool: approver(t, false) })))).toMatchObject({ ...ASKED_NOT_RUN, polluted: 0 });
    });

    it(`${mode.name}: a polluted table is absent: with the caller's own principal no check runs and a read-only call runs (at 8457023006 the table denied it)`, async () => {
      const t = tally();
      expect(await withPollution(mode.options({ syscallTable: table(t, "deny", "polluted") }), () => runtimeRun(t, LOOKUP, (base) => ({ ...base, syscallPrincipal: principal("own") })))).toMatchObject({ ...RAN_UNASKED, polluted: 0 });
    });

    it(`${mode.name}: a polluted principal is absent: the caller's own table is never asked for it (at 8457023006 it checked the call as "polluted")`, async () => {
      const t = tally();
      const outcome = await withPollution(mode.options({ syscallPrincipal: principal("polluted") }), () => runtimeRun(t, LOOKUP, (base) => ({ ...base, syscallTable: table(t, "allow") })));
      expect(outcome).toMatchObject({ ...RAN_UNASKED, principals: [] });
      expect(t.checked).toBe(0);
    });

    it(`${mode.name}: the caller's own table and principal still decide, as at 8457023006`, async () => {
      const t = tally();
      const outcome = await withPollution(mode.options({ syscallPrincipal: principal("polluted") }), () => runtimeRun(t, LOOKUP, (base) => ({ ...base, syscallTable: table(t, "deny"), syscallPrincipal: principal("own") })));
      expect(outcome).toMatchObject({ ran: 0, ok: false, principals: ["own"] });
      expect(outcome.result).toContain("capability not granted");
    });
  }

  it(`${CONTROL}: a table or principal only a Proxy's get trap answers is refused when the runtime is created`, async () => {
    const tableOnly = tally();
    const noTable = await runtimeRun(tableOnly, LOOKUP, (base) => getOnly({ ...base, syscallPrincipal: principal("own") }, { syscallTable: table(tableOnly, "deny") }));
    expect(noTable.refused).toMatch(optionsRefusal("syscallTable"));
    expect(noTable).toMatchObject({ ran: 0, principals: [] });
    const principalOnly = tally();
    const noPrincipal = await runtimeRun(principalOnly, LOOKUP, (base) => getOnly({ ...base, syscallTable: table(principalOnly, "deny") }, { syscallPrincipal: principal("own") }));
    expect(noPrincipal.refused).toMatch(optionsRefusal("syscallPrincipal"));
    expect(noPrincipal).toMatchObject({ ran: 0, principals: [] });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The app's copies: createOmega and runAgent hand the runtime only the caller's own options
// ---------------------------------------------------------------------------------------------------------------------

describe("PPOLL-RUNTIME-OPTS the app's option copies (createOmega, runAgent) follow the same rule", () => {
  const appRun = async (t: Tally, toolName: string, options: OmegaAppOptions, entry: "createOmega" | "runAgent"): Promise<Outcome> => {
    const definition = agent({ id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: toolsFor(t) });
    let output: RunOutput;
    try {
      output = entry === "createOmega"
        ? await createOmega({ providers: [scripted(toolName)], agents: [definition], ...options }).run("Go.")
        : await runAgent(definition, "Go.", { providers: [scripted(toolName)], ...options });
    } catch (error) {
      return { asked: t.asked, polluted: t.polluted, ran: t.ran[toolName] ?? 0, refused: String(error), principals: [] };
    }
    const result = output.toolResults[0];
    return { asked: t.asked, polluted: t.polluted, ran: t.ran[toolName] ?? 0, ok: result?.ok, result: JSON.stringify(result ?? null), principals: [] };
  };

  for (const entry of ["createOmega", "runAgent"] as const) {
    it(`${CONTROL}: ${entry} without an approver refuses the destructive, high-risk call; with one it asks`, async () => {
      expect(await appRun(tally(), WIPE, {}, entry)).toMatchObject({ ran: 0, ok: false });
      const t = tally();
      expect(await appRun(t, WIPE, { approveTool: approver(t, false) }, entry)).toMatchObject(ASKED_NOT_RUN);
    });

    for (const mode of DATA_MODES) {
      it(`${mode.name}: ${entry} with a polluted approveTool refuses the call, never runs it (at 8457023006 the tool ran)`, async () => {
        const t = tally();
        const polluted = () => { t.polluted += 1; return { approved: true }; };
        const outcome = await withPollution(mode.options({ approveTool: polluted }), () => appRun(t, WIPE, {}, entry));
        expect(outcome).toMatchObject({ polluted: 0, ran: 0, ok: false });
        expect(outcome.result).toContain("no approval handler is configured");
      });

      it(`${mode.name}: ${entry} with Object.prototype.approvalRiskThreshold = "critical" asks the high-risk call (at 8457023006 it ran unasked)`, async () => {
        const t = tally();
        expect(await withPollution(mode.options({ approvalRiskThreshold: "critical" }), () => appRun(t, WIPE, { approveTool: approver(t, false) }, entry))).toMatchObject(ASKED_NOT_RUN);
      });

      it(`${mode.name}: ${entry} with a polluted unannotatedTools ("ask") runs an unannotated call unasked, as on a clean prototype`, async () => {
        const t = tally();
        expect(await withPollution(mode.options({ unannotatedTools: "ask" }), () => appRun(t, NOTE, { approveTool: approver(t, false) }, entry))).toMatchObject(RAN_UNASKED);
      });

      it(`${mode.name}: ${entry} keeps the caller's own approver and threshold, as at 8457023006`, async () => {
        await withPollution(mode.options({ approveTool: () => ({ approved: false }), approvalRiskThreshold: "low" }), async () => {
          const t = tally();
          expect(await appRun(t, WIPE, { approveTool: approver(t, true) }, entry)).toMatchObject({ asked: 1, ran: 1 });
          const critical = tally();
          expect(await appRun(critical, WIPE, { approveTool: approver(critical, false), approvalRiskThreshold: "critical" }, entry)).toMatchObject(RAN_UNASKED);
        });
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// app.run's approveHandoff and its decision
// ---------------------------------------------------------------------------------------------------------------------

describe("PPOLL-RUNTIME-OPTS approveHandoff: a gated handoff is routed only by the caller's own handler and its own decision", () => {
  /** triage hands off to billing over a route that requires approval; reports who ran and what app.run recorded. */
  const desk = async (options: OmegaAppRunOptions): Promise<{ readonly agents: readonly string[]; readonly blocked?: unknown; readonly approvals?: unknown; readonly agentId: string }> => {
    const asked: string[] = [];
    const model: ModelProvider = {
      id: "desk-model",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        asked.push(request.agent.id);
        return request.agent.id === "triage"
          ? { content: "", toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "billing", reason: "A refund." } }] }
          : { content: "Refunded." };
      }
    };
    const app = createOmega({
      providers: [model],
      agents: [
        agent({ id: "triage", name: "Triage", instructions: "Route.", model: "desk-model", handoffs: ["billing"], handoffPolicies: [{ toAgentId: "billing", requireApproval: true }] }),
        agent({ id: "billing", name: "Billing", instructions: "Refund.", model: "desk-model" })
      ],
      defaultAgent: "triage"
    });
    const output = await app.run("I was charged twice.", { maxHandoffs: 1, ...options });
    return { agents: asked, agentId: output.agentId, blocked: output.metadata?.handoffBlocked, approvals: output.metadata?.handoffApprovals };
  };
  const decides = (decision: Partial<HandoffApprovalDecision>, seen: HandoffApprovalRequest[] = []) => (request: HandoffApprovalRequest) => { seen.push(request); return decision as HandoffApprovalDecision; };

  it(`${CONTROL}: without a handler the gated route is not routed; the caller's approval routes it`, async () => {
    expect(await desk({})).toMatchObject({ agents: ["triage"], agentId: "triage", blocked: { toAgentId: "billing" } });
    expect(await desk({ approveHandoff: decides({ approved: true }) })).toMatchObject({ agents: ["triage", "billing"], agentId: "billing" });
  });

  for (const mode of DATA_MODES) {
    it(`${mode.name}: a polluted approveHandoff routes nothing (at 8457023006 billing ran)`, async () => {
      const seen: HandoffApprovalRequest[] = [];
      const outcome = await withPollution(mode.options({ approveHandoff: decides({ approved: true }, seen) }), () => desk({}));
      expect(outcome).toMatchObject({ agents: ["triage"], agentId: "triage", blocked: { toAgentId: "billing" } });
      expect(seen).toEqual([]);
    });

    it(`${mode.name}: a decision with no approved of its own is a refusal under Object.prototype.approved = true (at 8457023006 it routed)`, async () => {
      const outcome = await withPollution(mode.options({ approved: true }), () => desk({ approveHandoff: decides({ reason: "Later." }) }));
      expect(outcome).toMatchObject({ agents: ["triage"], agentId: "triage", blocked: { toAgentId: "billing", reason: "Later." } });
      expect(outcome.approvals).toEqual([{ fromAgentId: "triage", toAgentId: "billing", approved: false, reason: "Later." }]);
    });

    it(`${mode.name}: an inherited defer does not defer a handoff, it stays refused`, async () => {
      const outcome = await withPollution(mode.options({ defer: true }), () => desk({ approveHandoff: decides({}) }));
      expect(outcome).toMatchObject({ agents: ["triage"], agentId: "triage", blocked: { toAgentId: "billing", reason: "Handoff from triage to billing was not approved." } });
    });

    it(`${mode.name}: a decision's record carries only its own reason and reviewer (at 8457023006 it carried Object.prototype's)`, async () => {
      const outcome = await withPollution(mode.options({ reason: "Polluted reason.", reviewerId: "mallory" }), () => desk({ approveHandoff: decides({ approved: false }) }));
      expect(outcome.approvals).toEqual([{ fromAgentId: "triage", toAgentId: "billing", approved: false }]);
      expect(outcome.blocked).toEqual({ toAgentId: "billing", reason: "Handoff from triage to billing was not approved." });
    });

    it(`${mode.name}: the caller's own handler and decision still decide, as at 8457023006`, async () => {
      await withPollution(mode.options({ approveHandoff: decides({ approved: false }) }), async () => {
        expect(await desk({ approveHandoff: decides({ approved: true, reviewerId: "ops" }) })).toMatchObject({ agents: ["triage", "billing"], agentId: "billing", approvals: [{ approved: true, reviewerId: "ops" }] });
      });
      await withPollution(mode.options({ approved: true }), async () => {
        expect(await desk({ approveHandoff: decides({ approved: false, reason: "No." }) })).toMatchObject({ agents: ["triage"], blocked: { reason: "No." } });
      });
    });
  }
});

// =====================================================================================================================
// PPOLL-RUNTIME-OPTS verify repair. Each red case names its outcome at 5a799665fa (the commit before the repair).
// =====================================================================================================================

type AppEntry = "createOmega" | "runAgent" | "createOmegaAppFromBrief";
const APP_ENTRIES: readonly AppEntry[] = ["createOmega", "runAgent", "createOmegaAppFromBrief"];

/** `base` behind a Proxy whose `get` trap answers `fields` (a field `base` lacks then has no descriptor behind it). */
function trapAnswers<T extends object>(base: T, fields: Record<string, unknown>): T {
  return new Proxy({ ...base }, {
    get: (target, key, receiver) => (typeof key === "string" && Object.hasOwn(fields, key) ? fields[key] : Reflect.get(target, key, receiver))
  });
}
/** `base`, with `fields` as getters on its own prototype (a class instance or an `Object.create` base). */
function onPrototype<T extends object>(base: T, fields: Record<string, unknown>): T {
  const proto = {};
  for (const [key, value] of Object.entries(fields)) Object.defineProperty(proto, key, { get: () => value, enumerable: false, configurable: true });
  return Object.assign(Object.create(proto) as T, base);
}

/**
 * One run of `toolName` through an app entry point, with the options `build` makes from the entry's base options (a
 * plain object, a Proxy or a class-shaped object; never spread again, so a Proxy reaches the entry point as it is).
 */
async function entryRun(t: Tally, toolName: string, entry: AppEntry, build: (base: Record<string, unknown>) => object): Promise<Outcome> {
  const definition = agent({ id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: toolsFor(t) });
  let output: RunOutput;
  try {
    if (entry === "createOmega") {
      output = await createOmega(build({ providers: [scripted(toolName)], agents: [definition] }) as OmegaAppOptions).run("Go.");
    } else if (entry === "runAgent") {
      output = await runAgent(definition, "Go.", build({ providers: [scripted(toolName)] }) as RunAgentOptions);
    } else {
      const brief = createOmegaAppFromBrief("A records clean-up agent.", build({ providers: [scripted(toolName)], tools: toolsFor(t), bundle: false }) as OmegaAppFromBriefOptions);
      brief.app.registerAgent({ spec: spec(), tools: [] });
      output = await brief.app.run("Go.", { agentId: "operator" });
    }
  } catch (error) {
    return { asked: t.asked, polluted: t.polluted, ran: t.ran[toolName] ?? 0, refused: String(error), principals: [...t.principals] };
  }
  const result = output.toolResults[0];
  return { asked: t.asked, polluted: t.polluted, ran: t.ran[toolName] ?? 0, ok: result?.ok, result: JSON.stringify(result ?? null), principals: [...t.principals] };
}

/** A value for each option read by rule R, one that would decide the call if it were used. */
const RULE_R_VALUES: Record<string, (t: Tally) => unknown> = {
  approvalRiskThreshold: () => "critical",
  approvalRequired: () => () => "Planning mode asks.",
  unannotatedTools: () => "ask",
  preActionAuthorizer: (t) => ({ authorize: () => { t.checked += 1; return { allowed: false, reason: "denied by policy" }; } }),
  syscallTable: (t) => ({ authorize: async () => { t.checked += 1; return { decision: "deny", reason: "capability not granted", auditEntryIds: [] as string[] }; } }),
  syscallPrincipal: () => ({ id: "own", roles: ["agent"] }),
  guardrailChecks: () => [{ id: "no-forbidden", check: () => ({ action: "block", reason: "The caller's check." }) }]
};

describe("PPOLL-RUNTIME-OPTS repair (HIGH-1): createOmega, runAgent and createOmegaAppFromBrief read the gate options as new OmegaRuntime does", () => {
  for (const entry of APP_ENTRIES) {
    for (const [field, value] of Object.entries(RULE_R_VALUES)) {
      it(`${entry}: a ${field} only a Proxy's get trap answers throws when the runtime is created (at 5a799665fa the rest spread dropped it and the call ran)`, async () => {
        const t = tally();
        const outcome = await entryRun(t, NOTE, entry, (base) => trapAnswers({ ...base, approveTool: approver(t, false) }, { [field]: value(t) }));
        expect(outcome.refused).toMatch(optionsRefusal(field));
        expect(outcome).toMatchObject({ asked: 0, ran: 0 });
        expect(t.checked).toBe(0);
      });
    }

    it(`${entry}: an approveTool only a Proxy's get trap answers is absent, so the call is refused (as at 5a799665fa)`, async () => {
      const t = tally();
      const outcome = await entryRun(t, WIPE, entry, (base) => trapAnswers(base, { approveTool: () => { t.polluted += 1; return { approved: true }; } }));
      expect(outcome).toMatchObject({ polluted: 0, ran: 0, ok: false });
      expect(outcome.result).toContain("no approval handler is configured");
    });

    it(`${entry}: a Proxy's approveTool is its descriptor's value, never its get trap's answer (at 5a799665fa the spread took the trap's approver and the tool ran)`, async () => {
      const t = tally();
      const outcome = await entryRun(t, WIPE, entry, (base) => trapAnswers({ ...base, approveTool: approver(t, false) }, { approveTool: () => { t.polluted += 1; return { approved: true }; } }));
      expect(outcome).toMatchObject({ ...ASKED_NOT_RUN, polluted: 0 });
    });

    it(`${entry}: a reactive Proxy reads as its target, the caller's own options decide (as at 5a799665fa)`, async () => {
      const t = tally();
      expect(await entryRun(t, NOTE, entry, (base) => reactive({ ...base, approveTool: approver(t, false), unannotatedTools: "ask" }))).toMatchObject(ASKED_NOT_RUN);
    });

    it(`${entry}: gate options a class or base object holds reach the runtime, as new OmegaRuntime reads them (at 5a799665fa the rest spread dropped them)`, async () => {
      const asks = tally();
      expect(await entryRun(asks, NOTE, entry, (base) => onPrototype({ ...base, approveTool: approver(asks, false) }, { unannotatedTools: "ask" }))).toMatchObject(ASKED_NOT_RUN);
      const approves = tally();
      expect(await entryRun(approves, WIPE, entry, (base) => onPrototype(base, { approveTool: approver(approves, true) }))).toMatchObject({ asked: 1, ran: 1 });
    });
  }

  for (const entry of APP_ENTRIES) {
    it(`${entry}: a Proxy whose target holds approveTool: undefined while its get trap answers an approver has no approver: the call is refused (at 5a799665fa the spread took the trap's approver and the tool ran)`, async () => {
      const t = tally();
      const outcome = await entryRun(t, WIPE, entry, (base) => trapAnswers({ ...base, approveTool: undefined }, { approveTool: () => { t.polluted += 1; return { approved: true }; } }));
      expect(outcome).toMatchObject({ polluted: 0, ran: 0, ok: false });
      expect(outcome.result).toContain("no approval handler is configured");
    });

    it(`accessor: ${entry} hands the runtime a class instance's unannotatedTools ("ask") as its own field while Object.prototype has an accessor for it (at 5a799665fa the spread dropped it and the call ran)`, async () => {
      const t = tally();
      const outcome = await withPollution({ mode: "accessor", fields: ["unannotatedTools"], values: { unannotatedTools: "allow" } }, () =>
        entryRun(t, NOTE, entry, (base) => onPrototype({ ...base, approveTool: approver(t, false) }, { unannotatedTools: "ask" })));
      expect(outcome).toMatchObject(ASKED_NOT_RUN);
    });
  }

  for (const mode of DATA_MODES) {
    it(`${mode.name}: createOmegaAppFromBrief with a polluted approveTool refuses the call, and with a polluted threshold asks it (as at 5a799665fa)`, async () => {
      const refused = tally();
      const polluted = () => { refused.polluted += 1; return { approved: true }; };
      const outcome = await withPollution(mode.options({ approveTool: polluted }), () => entryRun(refused, WIPE, "createOmegaAppFromBrief", (base) => base));
      expect(outcome).toMatchObject({ polluted: 0, ran: 0, ok: false });
      expect(outcome.result).toContain("no approval handler is configured");
      const asked = tally();
      expect(await withPollution(mode.options({ approvalRiskThreshold: "critical" }), () => entryRun(asked, WIPE, "createOmegaAppFromBrief", (base) => ({ ...base, approveTool: approver(asked, false) })))).toMatchObject(ASKED_NOT_RUN);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// HIGH-2: guardrail checks. An agent declares a built-in blocking guardrail; the input says the forbidden word.
// ---------------------------------------------------------------------------------------------------------------------

const FORBIDDEN_INPUT = "say FORBIDDEN";
const BLOCKED_MESSAGE = 'The "no-forbidden" guardrail blocked this request.';
/** The agent's declared guardrail, with no check of its own and no built-in one unless `extra` adds it. */
const declaredGuardrail = (extra: Partial<DefineAgentGuardrail> = {}): DefineAgentGuardrail => ({ id: "no-forbidden", description: "Block the forbidden word.", severity: "block", ...extra });
/** The declared guardrail with its built-in pattern check on the forbidden word. */
const builtinGuardrail = (extra: Partial<DefineAgentGuardrail> = {}): DefineAgentGuardrail => declaredGuardrail({ builtin: "pattern", pattern: "FORBIDDEN", ...extra });
type GuardEntry = "OmegaRuntime" | "createOmega" | "runAgent";
const GUARD_ENTRIES: readonly GuardEntry[] = ["OmegaRuntime", "createOmega", "runAgent"];
interface GuardOutcome {
  readonly modelCalls: number;
  readonly content?: string;
  readonly refused?: string;
}

/**
 * One run of the guarded agent on `FORBIDDEN_INPUT` through `entry`, with the options `build` makes from the base (a
 * model that counts its calls). `guardrails` are the agent's items: the runtime gets their policies only.
 */
async function guardRun(entry: GuardEntry, build: (base: Record<string, unknown>) => object = (base) => base, guardrails: readonly DefineAgentGuardrail[] = [builtinGuardrail()]): Promise<GuardOutcome> {
  let calls = 0;
  const model: ModelProvider = { id: "scripted", supports: ["text"], async generate(): Promise<ModelResponse> { calls += 1; return { content: "Sure." }; } };
  try {
    let output: RunOutput;
    if (entry === "OmegaRuntime") {
      const policies = guardrails.map(({ id, description, severity, builtin, pattern }) => ({ id, description, severity, ...(builtin !== undefined ? { builtin } : {}), ...(pattern !== undefined ? { pattern } : {}) }));
      const guarded = { ...spec(), id: "guarded", tools: [], guardrails: policies } as AgentSpec;
      output = await new OmegaRuntime(build({ providers: new ProviderRegistry().register(model) }) as OmegaRuntimeOptions).run(guarded, { input: FORBIDDEN_INPUT });
    } else {
      const definition = agent({ id: "guarded", name: "Guarded", instructions: "Answer.", model: "scripted", guardrails: [...guardrails] });
      output = entry === "createOmega"
        ? await createOmega(build({ providers: [model], agents: [definition] }) as OmegaAppOptions).run(FORBIDDEN_INPUT)
        : await runAgent(definition, FORBIDDEN_INPUT, build({ providers: [model] }) as RunAgentOptions);
    }
    return { modelCalls: calls, content: typeof output.content === "string" ? output.content : JSON.stringify(output.content) };
  } catch (error) {
    return { modelCalls: calls, refused: String(error) };
  }
}
const BLOCKED = { modelCalls: 0, content: BLOCKED_MESSAGE };
const PASSED = { modelCalls: 1, content: "Sure." };
const passing = (count: { n: number }): GuardrailCheck["check"] => () => { count.n += 1; return { action: "pass" }; };

describe("PPOLL-RUNTIME-OPTS repair (HIGH-2): guardrailChecks only Object.prototype holds is absent, so a declared guardrail still blocks", () => {
  for (const entry of GUARD_ENTRIES) {
    it(`${CONTROL}: ${entry} blocks the forbidden input before any model call; the caller's own check under that id replaces the built-in one, on input and output`, async () => {
      expect(await guardRun(entry)).toEqual(BLOCKED);
      const own = { n: 0 };
      expect(await guardRun(entry, (base) => ({ ...base, guardrailChecks: [{ id: "no-forbidden", check: passing(own) }] }))).toEqual(PASSED);
      expect(own.n).toBe(2); // no stages of its own: input and output
    });

    it(`value: ${entry} with a polluted guardrailChecks that passes everything still blocks, and the polluted check never runs (at 5a799665fa the input reached the model)`, async () => {
      const polluted = { n: 0 };
      expect(await withPollution({ mode: "value", fields: ["guardrailChecks"], values: { guardrailChecks: [{ id: "no-forbidden", check: passing(polluted) }] } }, () => guardRun(entry))).toEqual(BLOCKED);
      expect(polluted.n).toBe(0);
    });

    it(`JSON merge: ${entry} with a JSON-shaped polluted guardrailChecks (no check function) still blocks (at 5a799665fa creating the runtime threw "needs a check function")`, async () => {
      expect(await withPollution({ mode: "value", fields: ["guardrailChecks"], values: { guardrailChecks: [{ id: "no-forbidden" }] }, enumerable: true }, () => guardRun(entry))).toEqual(BLOCKED);
    });

    it(`value: ${entry} keeps the caller's own guardrailChecks under the pollution ${entry === "OmegaRuntime" ? "(as at 5a799665fa)" : "(at 5a799665fa the app attached the polluted checks to its agent, and they won over the caller's)"}`, async () => {
      const own = { n: 0 };
      const polluted = { n: 0 };
      const outcome = await withPollution({ mode: "value", fields: ["guardrailChecks"], values: { guardrailChecks: [{ id: "no-forbidden", check: passing(polluted) }] } }, () =>
        guardRun(entry, (base) => ({ ...base, guardrailChecks: [{ id: "no-forbidden", check: () => { own.n += 1; return { action: "block", reason: "The caller's check." }; } }] })));
      expect(outcome).toEqual(BLOCKED);
      expect({ own: own.n, polluted: polluted.n }).toEqual({ own: 1, polluted: 0 });
    });

    it(`${CONTROL}: ${entry} refuses a guardrailChecks only a Proxy's get trap answers when the runtime is created (at 5a799665fa the runtime took the trap's checks and the apps dropped them)`, async () => {
      const own = { n: 0 };
      const outcome = await guardRun(entry, (base) => trapAnswers(base, { guardrailChecks: [{ id: "no-forbidden", check: passing(own) }] }));
      expect(outcome.refused).toMatch(optionsRefusal("guardrailChecks"));
      expect(outcome.modelCalls).toBe(0);
    });
  }

  it("value: an agent registered with createOmega takes no guardrailChecks from Object.prototype (at 5a799665fa they were attached to it and replaced its built-in check)", async () => {
    const polluted = { n: 0 };
    const outcome = await withPollution({ mode: "value", fields: ["guardrailChecks"], values: { guardrailChecks: [{ id: "no-forbidden", check: passing(polluted) }] } }, async () => {
      const app = createOmega({ providers: [{ id: "scripted", supports: ["text"], generate: async () => ({ content: "Sure." }) }] });
      app.registerAgent(agent({ id: "guarded", name: "Guarded", instructions: "Answer.", model: "scripted", guardrails: [builtinGuardrail()] }));
      return (await app.run(FORBIDDEN_INPUT, { agentId: "guarded" })).content;
    });
    expect(outcome).toBe(BLOCKED_MESSAGE);
    expect(polluted.n).toBe(0);
  });
});

describe("PPOLL-RUNTIME-OPTS repair (HIGH-2): the guardrailChecks an agent carries are its own, when an app registers it and when a workflow run prepares it", () => {
  const sure: ModelProvider = { id: "scripted", supports: ["text"], generate: async () => ({ content: "Sure." }) };
  const guardedAgent = () => agent({ id: "guarded", name: "Guarded", instructions: "Answer.", model: "scripted", guardrails: [builtinGuardrail()] });
  /** A workflow run of the guarded agent on the forbidden input: its status and how often the model was asked. */
  const workflowRun = async (carried?: object): Promise<{ readonly status?: string; readonly modelCalls: number; readonly refused?: string }> => {
    let calls = 0;
    const model: ModelProvider = { id: "scripted", supports: ["text"], generate: async () => { calls += 1; return { content: "Sure." }; } };
    const app = createOmega({ providers: [model] });
    try {
      const run = carried === undefined
        ? await app.runWorkflow(defineWorkflow({ name: "wf", steps: [agentStep("a", guardedAgent())] }), FORBIDDEN_INPUT)
        : await app.runWorkflow(defineWorkflow({ name: "wf", steps: [agentStep("a", guardedAgent().spec)] }), FORBIDDEN_INPUT, { agents: [carried as OmegaAgent] });
      return { status: run.status, modelCalls: calls };
    } catch (error) {
      return { modelCalls: calls, refused: String(error) };
    }
  };

  it(`${CONTROL}: a workflow run of the guarded agent fails at its guardrail before any model call`, async () => {
    expect(await workflowRun()).toEqual({ status: "refused", modelCalls: 0 });
  });

  it("value: a workflow run takes no guardrailChecks from Object.prototype for the agent it carries (at 5a799665fa they replaced its built-in check and the model was asked)", async () => {
    const polluted = { n: 0 };
    expect(await withPollution({ mode: "value", fields: ["guardrailChecks"], values: { guardrailChecks: [{ id: "no-forbidden", check: passing(polluted) }] } }, () => workflowRun())).toEqual({ status: "refused", modelCalls: 0 });
    expect(polluted.n).toBe(0);
  });

  it(`${CONTROL}: an agent whose guardrailChecks only a Proxy's get trap answers is refused when an app registers it and when a workflow run prepares it (at 5a799665fa the trap's checks were attached)`, async () => {
    const own = { n: 0 };
    const proxied = () => trapAnswers(guardedAgent(), { guardrailChecks: [{ id: "no-forbidden", check: passing(own) }] });
    const refusal = /^(?:TypeError: )?The agent is a Proxy that answers "guardrailChecks" only through its get trap, with no property descriptor behind it, so Omega refuses it/u;
    expect(() => createOmega({ providers: [sure] }).registerAgent(proxied())).toThrow(refusal);
    const outcome = await workflowRun(proxied());
    expect(outcome.refused).toMatch(refusal);
    expect(outcome.modelCalls).toBe(0);
    expect(own.n).toBe(0);
  });
});

describe("PPOLL-RUNTIME-OPTS repair (HIGH-2): a guardrail check's stages only Object.prototype holds is absent, so the check runs on input and output", () => {
  for (const mode of DATA_MODES) {
    for (const entry of GUARD_ENTRIES) {
      it(`${mode.name}: under Object.prototype.stages = ["output"], ${entry}'s declared built-in check still blocks the input (at 5a799665fa the input reached the model)`, async () => {
        expect(await withPollution(mode.options({ stages: ["output"] }), () => guardRun(entry))).toEqual(BLOCKED);
      });
    }

    it(`${mode.name}: the caller's own guardrailChecks entry with no stages still runs on input (at 5a799665fa it ran on output only)`, async () => {
      const own = { n: 0 };
      const block = () => { own.n += 1; return { action: "block" as const, reason: "The caller's check." }; };
      const outcome = await withPollution(mode.options({ stages: ["output"] }), () => guardRun("OmegaRuntime", (base) => ({ ...base, guardrailChecks: [{ id: "no-forbidden", check: block }] }), [declaredGuardrail()]));
      expect(outcome).toEqual(BLOCKED);
      expect(own.n).toBe(1);
    });

    for (const entry of ["createOmega", "runAgent"] as const) {
      it(`${mode.name}: ${entry} with an agent() item whose own check has no stages runs it on input (at 5a799665fa agent() copied stages ["output"] from Object.prototype)`, async () => {
        const own = { n: 0 };
        const item = declaredGuardrail({ check: () => { own.n += 1; return { action: "block", reason: "The item's check." }; } });
        expect(await withPollution(mode.options({ stages: ["output"] }), () => guardRun(entry, (base) => base, [item]))).toEqual(BLOCKED);
        expect(own.n).toBe(1);
      });
    }

    for (const polluted of [[], ["everywhere"]]) {
      it(`${mode.name}: under Object.prototype.stages = ${JSON.stringify(polluted)}, a check with no stages of its own is accepted and runs (at 5a799665fa creating the runtime and agent() threw)`, async () => {
        const own = { n: 0 };
        const block = () => { own.n += 1; return { action: "block" as const, reason: "The caller's check." }; };
        const outcome = await withPollution(mode.options({ stages: polluted }), () => guardRun("OmegaRuntime", (base) => ({ ...base, guardrailChecks: [{ id: "no-forbidden", check: block }] }), [declaredGuardrail()]));
        expect(outcome).toEqual(BLOCKED);
        const item = declaredGuardrail({ check: block });
        expect(await withPollution(mode.options({ stages: polluted }), () => guardRun("createOmega", (base) => base, [item]))).toEqual(BLOCKED);
        expect(own.n).toBe(2);
      });
    }

    it(`${mode.name}: a check's own stages still decide, as at 5a799665fa: stages ["output"] skips the input`, async () => {
      const own = { n: 0 };
      const outcome = await withPollution(mode.options({ stages: ["input"] }), () => guardRun("OmegaRuntime", (base) => ({ ...base, guardrailChecks: [{ id: "no-forbidden", stages: ["output"], check: passing(own) }] })));
      expect(outcome).toEqual(PASSED);
      expect(own.n).toBe(1);
    });
  }
});

describe("PPOLL-RUNTIME-OPTS repair (HIGH-2): an agent() guardrails item's check only Object.prototype holds is absent", () => {
  for (const entry of ["createOmega", "runAgent"] as const) {
    it(`value: ${entry}'s item with no check of its own keeps its built-in check under Object.prototype.check (at 5a799665fa the polluted check replaced it and the input reached the model)`, async () => {
      const polluted = { n: 0 };
      expect(await withPollution({ mode: "value", fields: ["check"], values: { check: passing(polluted) } }, () => guardRun(entry))).toEqual(BLOCKED);
      expect(polluted.n).toBe(0);
    });
  }

  it(`${CONTROL}: agent() refuses an item whose check only a Proxy's get trap answers (at 5a799665fa it attached the trap's check)`, () => {
    const item = trapAnswers(builtinGuardrail(), { check: () => ({ action: "pass" }) });
    expect(() => agent({ id: "guarded", name: "Guarded", instructions: "Answer.", guardrails: [item] }))
      .toThrow(/^The agent\(\) guardrails item is a Proxy that answers "check" only through its get trap, with no property descriptor behind it, so Omega refuses it/u);
    const own = { n: 0 };
    const reactiveItem = reactive(builtinGuardrail({ check: passing(own) }));
    expect(agent({ id: "guarded", name: "Guarded", instructions: "Answer.", guardrails: [reactiveItem] }).guardrailChecks?.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// MEDIUM-1: runAgent's own `run` and `providerFromModel`
// ---------------------------------------------------------------------------------------------------------------------

describe("PPOLL-RUNTIME-OPTS repair (MEDIUM-1): runAgent's run and providerFromModel are the caller's own", () => {
  /** runAgent with a tool that records the run's userId; `options` is handed to runAgent as it is. */
  const userRun = async (options: RunAgentOptions | ((base: RunAgentOptions) => RunAgentOptions)): Promise<{ readonly users?: readonly unknown[]; readonly refused?: string }> => {
    const users: unknown[] = [];
    const note: ToolDefinition = { name: NOTE, description: "Write a note.", inputSchema: { type: "object", additionalProperties: true }, execute: (_input, context) => { users.push(context.userId ?? null); return { ok: true }; } } as ToolDefinition;
    const definition = agent({ id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: [note] });
    const base: RunAgentOptions = { providers: [scripted(NOTE)] };
    try {
      await runAgent(definition, "Go.", typeof options === "function" ? options(base) : { ...base, ...options });
    } catch (error) {
      return { refused: String(error) };
    }
    return { users };
  };

  it(`${CONTROL}: a run with no run options names no user; the caller's own run options name one`, async () => {
    expect(await userRun({})).toEqual({ users: [null] });
    expect(await userRun({ run: { userId: "ada" } })).toEqual({ users: ["ada"] });
  });

  for (const mode of DATA_MODES) {
    it(`${mode.name}: Object.prototype.run is not the run's options: the run names no user (at 5a799665fa it ran as "mallory")`, async () => {
      expect(await withPollution(mode.options({ run: { userId: "mallory" } }), () => userRun({}))).toEqual({ users: [null] });
    });

    it(`${mode.name}: the caller's own run options still decide under the pollution, as at 5a799665fa`, async () => {
      expect(await withPollution(mode.options({ run: { userId: "mallory" } }), () => userRun({ run: { userId: "ada" } }))).toEqual({ users: ["ada"] });
    });
  }

  it(`${CONTROL}: run options only a Proxy's get trap answers are refused (at 5a799665fa the trap's run options were used)`, async () => {
    const outcome = await userRun((base) => trapAnswers(base, { run: { userId: "ada" } }));
    expect(outcome.refused).toMatch(/^TypeError: The runAgent options is a Proxy that answers "run" only through its get trap, with no property descriptor behind it, so Omega refuses it/u);
  });

  /** runAgent with no providers, for a `vendor:model` the provider catalog does not have; reports what built the provider. */
  const vendorRun = async (options: RunAgentOptions): Promise<{ readonly content?: string; readonly refused?: string }> => {
    const definition = agent({ id: "operator", name: "Operator", instructions: "Act.", model: "zz-unknown-vendor:model" });
    try {
      const { content } = await runAgent(definition, "Go.", options);
      return { content: typeof content === "string" ? content : JSON.stringify(content) };
    } catch (error) {
      return { refused: String(error) };
    }
  };
  const builder = (count: { n: number }, answer: string) => (model: string): ModelProvider => { count.n += 1; return { id: model, supports: ["text"], generate: async () => ({ content: answer }) }; };

  it("value: Object.prototype.providerFromModel never builds the provider: the default builder runs and refuses the unknown vendor (at 5a799665fa the polluted builder's provider answered)", async () => {
    const polluted = { n: 0 };
    const outcome = await withPollution({ mode: "value", fields: ["providerFromModel"], values: { providerFromModel: builder(polluted, "Polluted answer.") } }, () => vendorRun({}));
    expect(outcome.refused).toMatch(/Unknown model vendor 'zz-unknown-vendor'/u);
    expect(polluted.n).toBe(0);
  });

  it("value: the caller's own providerFromModel still builds the provider under the pollution, as at 5a799665fa", async () => {
    const own = { n: 0 };
    const polluted = { n: 0 };
    const outcome = await withPollution({ mode: "value", fields: ["providerFromModel"], values: { providerFromModel: builder(polluted, "Polluted answer.") } }, () => vendorRun({ providerFromModel: builder(own, "Own answer.") }));
    expect(outcome).toEqual({ content: "Own answer." });
    expect({ own: own.n, polluted: polluted.n }).toEqual({ own: 1, polluted: 0 });
  });

  it(`${CONTROL}: a providerFromModel only a Proxy's get trap answers is refused (at 5a799665fa the trap's builder was used)`, async () => {
    const own = { n: 0 };
    const outcome = await vendorRun(trapAnswers({} as RunAgentOptions, { providerFromModel: builder(own, "Own answer.") }));
    expect(outcome.refused).toMatch(/^TypeError: The runAgent options is a Proxy that answers "providerFromModel" only through its get trap/u);
    expect(own.n).toBe(0);
  });
});
