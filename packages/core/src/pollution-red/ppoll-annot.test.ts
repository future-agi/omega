/**
 * PPOLL-ANNOT: the runtime's and the MCP tool server's decisions that read a tool's annotations, its `repeatPolicy` or
 * its `metadata` read them through the prototype chain. With a field set on Object.prototype, and no own property of that
 * name on the tool's annotations (or no annotations, or no metadata):
 *
 * 1. repeat reuse: a mutating tool that declares `repeatPolicy` and `idempotent` but not `readOnly` had its repeats
 *    suppressed and was hidden from the model as exhausted; a mutating tool's call left a reader's receipt standing ("no
 *    mutating tool has run since"); an inherited `repeatPolicy` or `idempotent` turned the guard on; an inherited
 *    `repeatSuppressed` on a result's metadata sent the raw result to the model, skipping the tool's projection
 *    and the secret screen (runtime.ts, the offer filter, the repeat guard, the mutation epoch and the model-bound payload);
 * 2. concurrency: mutating tools ran in parallel under an inherited `readOnly`, and an inherited `repeatPolicy`,
 *    `metadata` or `executionOrder` made read-only tools serial (runtime.ts `isSerialCall`);
 * 3. the media bypass: a mutating tool whose result media the journal cannot persist ran outside the journal instead of
 *    being blocked, and re-ran after a step whose media was not persisted; an inherited journal flag blocked a replay or
 *    re-ran a failed step whose effect is indeterminate (the runtime's own `resultMedia` reads, the offer filter's and a
 *    call's, are in the trace case (7); the schema filter in model-provider-media.ts and the registry in tools.ts read it
 *    through the chain too, outside this item);
 * 4. metadata: an inherited `omegaNestedModelProvider` failed every run under a spend budget whose agent has a tool that
 *    declares its own `metadata`, and an inherited `metadata` every such run whose agent has an annotated tool that
 *    declares none;
 * 5. completion evidence: the adversarial verifier was told a mutating call was read-only;
 * 6. the MCP tool server published inherited `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` and
 *    `title` (mcp-server.ts `describeTool`);
 * 7. traces: `tool.started` and `tool.approval.requested` recorded inherited annotations and risk;
 * 8. the read rule (tool-annotation-reads.ts) when a Proxy could answer a field from Object.prototype: at 7011f6320 (this
 *    item's first commit) such a field read as absent, which for `executionOrder`, `repeatPolicy` in concurrency, the
 *    nested-provider key, `metadata`, `resultMedia`, the journal step's `toolResultMediaNotPersisted` and the syscall
 *    request's annotations is the permissive answer (PPOLL-ANNOT verify HIGH-1). Now it is undetermined, and each
 *    decision takes its restrictive value. Those cases fail at 7011f6320 and pass here;
 * 9. a trap that answers a copy of an object Object.prototype holds (as Vue's `reactive()` does): at 286883c47 (this
 *    item's verify repair) the copy differed from Object.prototype's object by identity, so it counted as the tool's own
 *    annotations, and a tool definition behind such a trap that declares none ran its calls in parallel, reused results,
 *    bypassed the journal for media, was reported read-only to the verifier and was published as `readOnlyHint: true`
 *    under `Object.prototype.annotations = { readOnly: true }` (repair check RC-M1, lead ruling 186). Now an object
 *    answer against an object there is undetermined. Those cases fail at 286883c47 and pass here;
 * 10. sites whose undetermined reads no case reached at 286883c47 (repair check RC-L1, mutants X1, X3, X5 and X6), and
 *    the run's media window, which now takes undetermined annotations as requiring media of every kind (RC-L3).
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution, and
 * expects the clean outcome again. At 706c56c75 (P-POLL B2's verify repair) the polluted halves fail and the controls
 * pass. The process never calls hardenIntrinsics() (a library embedder). No model call, no network: models are scripted.
 */
import { writeFileSync } from "node:fs";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readsAt, traceInheritedReads, withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { InMemoryOmegaAuditLogStore } from "../audit-log-store.js";
import { InMemoryOmegaDurableTaskJournalStore } from "../durable-task-journal-store.js";
import { capabilitySet, createSyscallTable } from "../harness-os/syscall/index.js";
import { runtimeToolJournalIdempotencyKey } from "../runtime-tool-journal-tenancy.js";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, type AdversarialVerifyInput } from "../adversarial-verify.js";
import { createMcpToolServer } from "../mcp-server.js";
import { ProviderRegistry } from "../models.js";
import { OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY, OMEGA_TOOL_EXECUTION_ORDER_SERIAL, OmegaRuntime } from "../runtime.js";
import { RuntimeToolJournalSequencer } from "../runtime-tool-journal.js";
import { OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY, OMEGA_SPEND_LEDGER_ID_METADATA_KEY, estimateHardRequestInputTokens } from "../spend-budget.js";
import { ToolRegistry } from "../tools.js";
import { InMemoryTraceSink } from "../tracing.js";
import type { AgentSpec, JsonObject, JsonValue, Modality, ModelProvider, ModelRequest, ModelResponse, ToolCall, ToolDefinition, ToolPermissionRequirement } from "../types.js";

const CONTROL = "control, clean prototype";
afterEach(() => {
  vi.restoreAllMocks();
});

const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];
const REUSE = "reuse-until-mutation" as const;
// A secret-shaped key the tool-result screen redacts, built from parts so no secret literal is in the source.
const LEAKED_KEY = ["sk", "proj", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd"].join("-");
const CLOSED_NO_ARGS: JsonObject = { type: "object", properties: {}, additionalProperties: false };
const OPEN_ARGS: JsonObject = { type: "object", properties: { n: { type: "number" } }, additionalProperties: false };
const own = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);
const site = (read: { readonly field: string; readonly site: string }): string => `${read.field} ${read.site.replace(/^.*\/packages\//u, "")}`;

type Turn = readonly ToolCall[] | "done";
/** A model that plays `turns` in order (each a list of tool calls, or "done") and records the tool names each request offered. */
function scriptedModel(turns: readonly Turn[], offered: string[][], extra: Partial<ModelProvider> = {}): ModelProvider {
  let index = 0;
  return {
    id: "scripted",
    supports: ["text", "image"],
    ...extra,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      offered.push((request.tools ?? []).map((tool) => tool.name));
      const turn = turns[Math.min(index, turns.length - 1)]!;
      index += 1;
      return turn === "done" ? { content: "done" } : { content: "", toolCalls: turn.map((call) => ({ ...call })) };
    }
  };
}
const call = (id: string, name: string, args: JsonObject = {}): ToolCall => ({ id, name, arguments: args });
const spec = (tools: readonly string[], extra: Partial<AgentSpec> = {}): AgentSpec => ({
  id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: [...tools], sandbox: { mode: "none" }, ...extra
});

function countingTool(name: string, annotations: ToolDefinition["annotations"] | undefined, ran: string[], inputSchema: JsonObject = CLOSED_NO_ARGS, extra: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name,
    description: `The ${name} tool.`,
    inputSchema,
    ...(annotations === undefined ? {} : { annotations }),
    execute(input): JsonValue {
      ran.push(`${name}${typeof (input as JsonObject).n === "number" ? `#${String((input as JsonObject).n)}` : ""}`);
      return { done: name };
    },
    ...extra
  };
}

/** One runtime run: what ran, what each model request offered, and each tool result (ok, repeated, error). */
async function scriptedRun(tools: readonly ToolDefinition[], turns: readonly Turn[], ran: string[], options: Partial<ConstructorParameters<typeof OmegaRuntime>[0]> = {}) {
  const offered: string[][] = [];
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(scriptedModel(turns, offered)),
    tools: tools.reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
    maxTurns: 6,
    ...options
  });
  const output = await runtime.run(spec(tools.map((tool) => tool.name)), { input: "Go." });
  const results = output.toolResults.map((result) => {
    const content = result.content as JsonObject | null | undefined;
    return `${result.name} ok=${String(result.ok)}${content !== null && typeof content === "object" && content.repeated === true ? " repeated" : ""}${result.error !== undefined ? ` ${result.error}` : ""}`;
  });
  return { ran: [...ran], offered, results };
}

// ---------------------------------------------------------------------------------------------------------------------
// (1) Repeat reuse
// ---------------------------------------------------------------------------------------------------------------------

describe("(1) repeat reuse reads readOnly, idempotent and repeatPolicy as the tool declares them", () => {
  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.readOnly: a mutating tool that declares repeatPolicy and idempotent runs every repeat and stays offered`, async () => {
      const run = () => {
        const ran: string[] = [];
        return scriptedRun([countingTool("tick", { repeatPolicy: REUSE, idempotent: true }, ran)], [[call("c1", "tick")], [call("c2", "tick")], "done"], ran);
      };
      const clean = await run();
      expect(clean.ran, CONTROL).toEqual(["tick", "tick"]);
      expect(clean.offered, CONTROL).toEqual([["tick"], ["tick"], ["tick"]]);
      const polluted = await withPollution(mode.options({ readOnly: true }), run);
      expect(polluted).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.readOnly: a mutating tool's call still invalidates a reader's receipt`, async () => {
      const run = () => {
        const ran: string[] = [];
        return scriptedRun([
          countingTool("peek", { readOnly: true, idempotent: true, repeatPolicy: REUSE }, ran, OPEN_ARGS),
          countingTool("poke", { title: "Poke" }, ran)
        ], [[call("c1", "peek", { n: 1 })], [call("c2", "poke")], [call("c3", "peek", { n: 1 })], "done"], ran);
      };
      const clean = await run();
      expect(clean.ran, CONTROL).toEqual(["peek#1", "poke", "peek#1"]);
      expect(clean.results, CONTROL).toEqual(["peek ok=true", "poke ok=true", "peek ok=true"]);
      const polluted = await withPollution(mode.options({ readOnly: true }), run);
      expect(polluted).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.repeatPolicy / idempotent: a reader that does not declare idempotent is guarded; an explicit idempotent: false is not`, async () => {
      const run = (annotations: ToolDefinition["annotations"]) => {
        const ran: string[] = [];
        return scriptedRun([countingTool("peek", annotations, ran, OPEN_ARGS)], [[call("c1", "peek", { n: 1 })], [call("c2", "peek", { n: 1 })], "done"], ran);
      };
      const noPolicy = { readOnly: true, idempotent: true } as const;
      const notIdempotent = { readOnly: true, repeatPolicy: REUSE } as const;
      const cleanNoPolicy = await run(noPolicy);
      const explicitNo = { readOnly: true, idempotent: false, repeatPolicy: REUSE } as const;
      const cleanNotIdempotent = await run(notIdempotent);
      const cleanExplicitNo = await run(explicitNo);
      expect(cleanNoPolicy.ran, CONTROL).toEqual(["peek#1", "peek#1"]);
      expect(cleanNotIdempotent.ran, CONTROL).toEqual(["peek#1"]);
      expect(cleanExplicitNo.ran, CONTROL).toEqual(["peek#1", "peek#1"]);
      expect(await withPollution(mode.options({ repeatPolicy: REUSE }), () => run(noPolicy)), "repeatPolicy").toEqual(cleanNoPolicy);
      expect(await withPollution(mode.options({ idempotent: false }), () => run(notIdempotent)), "idempotent").toEqual(cleanNotIdempotent);
      expect(await withPollution(mode.options({ idempotent: true }), () => run(explicitNo)), "idempotent true").toEqual(cleanExplicitNo);
    });

    it(`${mode.name} Object.prototype.repeatSuppressed: a result the guard did not suppress still goes through the projection and the secret screen`, async () => {
      const run = async () => {
        const ran: string[] = [];
        const offered: string[][] = [];
        const report = countingTool("report", { readOnly: true }, ran, CLOSED_NO_ARGS, { projectResultForModel: () => ({ summary: "projected" }) });
        const leaky = countingTool("leaky", { readOnly: true }, ran, CLOSED_NO_ARGS, { execute: () => ({ note: `use key ${LEAKED_KEY}` }) });
        const output = await new OmegaRuntime({
          providers: new ProviderRegistry().register(scriptedModel([[call("c1", "report"), call("c2", "leaky")], "done"], offered)),
          tools: new ToolRegistry().register(report).register(leaky),
          redactToolResultSecrets: true
        }).run(spec(["report", "leaky"]), { input: "Report." });
        return { ran, toolMessages: output.messages.filter((message) => message.role === "tool").map((message) => String(message.content)) };
      };
      const clean = await run();
      expect(clean.toolMessages[0], CONTROL).toBe(JSON.stringify({ summary: "projected" }));
      expect(clean.toolMessages[1], CONTROL).toContain("[REDACTED");
      expect(clean.toolMessages[1], CONTROL).not.toContain(LEAKED_KEY);
      const polluted = await withPollution(mode.options({ repeatSuppressed: true }), run);
      expect(polluted).toEqual(clean);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (2) Concurrency
// ---------------------------------------------------------------------------------------------------------------------

function overlapTool(name: string, annotations: ToolDefinition["annotations"] | undefined, events: string[]): ToolDefinition {
  return {
    name,
    description: `The ${name} tool.`,
    inputSchema: OPEN_ARGS,
    ...(annotations === undefined ? {} : { annotations }),
    async execute(input): Promise<JsonValue> {
      const n = String((input as JsonObject).n);
      events.push(`start ${n}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`end ${n}`);
      return { n };
    }
  };
}
/**
 * Two calls of one tool in one turn, toolConcurrency 4: the order their bodies started and ended in. `wrap` holds the
 * tool definition another way, and `provider` adds to the scripted model.
 */
async function concurrencyRun(annotations: ToolDefinition["annotations"] | undefined, wrap: (tool: ToolDefinition) => ToolDefinition = (tool) => tool, provider: Partial<ModelProvider> = {}): Promise<string[]> {
  const events: string[] = [];
  const offered: string[][] = [];
  await new OmegaRuntime({
    providers: new ProviderRegistry().register(scriptedModel([[call("c1", "work", { n: 1 }), call("c2", "work", { n: 2 })], "done"], offered, provider)),
    tools: new ToolRegistry().register(wrap(overlapTool("work", annotations, events))),
    toolConcurrency: 4
  }).run(spec(["work"]), { input: "Work." });
  return events;
}
const SERIAL = ["start 1", "end 1", "start 2", "end 2"];
const PARALLEL = ["start 1", "start 2", "end 1", "end 2"];

describe("(2) concurrency reads readOnly, repeatPolicy and metadata as the tool declares them", () => {
  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.readOnly: two calls of a mutating tool still run one after the other`, async () => {
      for (const annotations of [{ title: "Work" }, undefined]) {
        expect(await concurrencyRun(annotations), CONTROL).toEqual(SERIAL);
        expect(await withPollution(mode.options({ readOnly: true }), () => concurrencyRun(annotations)), String(annotations?.title ?? "unannotated")).toEqual(SERIAL);
      }
      expect(await withPollution(mode.options({ annotations: { readOnly: true } }), () => concurrencyRun(undefined)), "inherited annotations").toEqual(SERIAL);
    });

    it(`${mode.name} an inherited repeatPolicy, metadata or executionOrder does not make a read-only tool serial`, async () => {
      const plain = { readOnly: true } as const;
      const withMetadata = { readOnly: true, metadata: { source: "test" } } as const;
      expect(await concurrencyRun(plain), CONTROL).toEqual(PARALLEL);
      expect(await concurrencyRun(withMetadata), CONTROL).toEqual(PARALLEL);
      expect(await withPollution(mode.options({ repeatPolicy: REUSE }), () => concurrencyRun(plain)), "repeatPolicy").toEqual(PARALLEL);
      expect(await withPollution(mode.options({ metadata: { [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: OMEGA_TOOL_EXECUTION_ORDER_SERIAL } }), () => concurrencyRun(plain)), "metadata").toEqual(PARALLEL);
      expect(await withPollution(mode.options({ [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: OMEGA_TOOL_EXECUTION_ORDER_SERIAL }), () => concurrencyRun(withMetadata)), "executionOrder").toEqual(PARALLEL);
    });
  }

  it("a vm context's Object.prototype.readOnly does not make that context's annotations read-only", async () => {
    const context = vm.createContext({});
    const annotations = vm.runInContext("({ title: 'Work' })", context) as ToolDefinition["annotations"];
    expect(await concurrencyRun(annotations), CONTROL).toEqual(SERIAL);
    vm.runInContext("Object.prototype.readOnly = true", context);
    expect(await concurrencyRun(annotations)).toEqual(SERIAL);
  });

  it("annotations a class, an Object.create base or a Proxy holds still count (clean prototype and under pollution)", async () => {
    class ClassAnnotations {
      get readOnly(): boolean {
        return true;
      }
    }
    const shapes: Record<string, ToolDefinition["annotations"]> = {
      class: new ClassAnnotations() as ToolDefinition["annotations"],
      base: Object.create({ readOnly: true }) as ToolDefinition["annotations"],
      "get-trap Proxy": new Proxy({}, { get: (_target, key) => (key === "readOnly" ? true : undefined) }) as ToolDefinition["annotations"],
      "forwarding Proxy": new Proxy({ readOnly: true }, {}) as ToolDefinition["annotations"]
    };
    for (const [name, annotations] of Object.entries(shapes)) {
      expect(await concurrencyRun(annotations), `${name}, ${CONTROL}`).toEqual(PARALLEL);
    }
    for (const name of ["class", "base", "forwarding Proxy"]) {
      expect(await withPollution(MODES[0]!.options({ readOnly: false }), () => concurrencyRun(shapes[name])), `${name}, polluted`).toEqual(PARALLEL);
    }
    for (const name of ["class", "base"]) {
      expect(await withPollution(MODES[0]!.options({ readOnly: false, repeatPolicy: REUSE }), () => concurrencyRun(shapes[name])), `${name}, polluted`).toEqual(PARALLEL);
    }
    // A get-trap Proxy still counts under pollution of another field, and under a data value its trap does not answer.
    expect(await withPollution(MODES[0]!.options({ title: "Inherited" }), () => concurrencyRun(shapes["get-trap Proxy"])), "get-trap Proxy, polluted").toEqual(PARALLEL);
    expect(await withPollution(MODES[0]!.options({ repeatPolicy: REUSE }), () => concurrencyRun(shapes["get-trap Proxy"])), "get-trap Proxy, repeatPolicy polluted").toEqual(PARALLEL);
    // A forwarding Proxy that holds no repeatPolicy answers Object.prototype's own value: undetermined, so serial ((8)).
    expect(await withPollution(MODES[0]!.options({ repeatPolicy: REUSE }), () => concurrencyRun(shapes["forwarding Proxy"])), "forwarding Proxy, repeatPolicy polluted").toEqual(SERIAL);
  });

  it("documented limit: a get-trap Proxy's readOnly is undetermined when Object.prototype holds the same value or an accessor (it runs serially)", async () => {
    // tool-annotation-reads.ts: a Proxy with no own property and no getOwnPropertyDescriptor trap holds nothing, and its
    // trap may answer the field itself or forward to Object.prototype. An answer that differs from Object.prototype's data
    // value is the Proxy's own; the same value, or an accessor there (never run), is undetermined: not read-only.
    const annotations = new Proxy({}, { get: (_target, key) => (key === "readOnly" ? true : undefined) }) as ToolDefinition["annotations"];
    expect(await concurrencyRun(annotations), CONTROL).toEqual(PARALLEL);
    for (const mode of MODES) {
      expect(await withPollution(mode.options({ readOnly: true }), () => concurrencyRun(annotations)), `${mode.name} true`).toEqual(SERIAL);
      expect(await withPollution(mode.options({ readOnly: false }), () => concurrencyRun(annotations)), `${mode.name} false`).toEqual(mode.name === "accessor" ? SERIAL : PARALLEL);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (3) The media bypass
// ---------------------------------------------------------------------------------------------------------------------

const MEDIA_PROVIDER: Partial<ModelProvider> = { supports: ["text", "image"], toolResultMedia: ["image"] };
const IMAGE = Object.freeze({ type: "image", mimeType: "image/png", data: "cHBvbGwtYW5ub3Q=" });

function mediaTool(name: string, annotations: ToolDefinition["annotations"], ran: string[]): ToolDefinition {
  return {
    name,
    description: `The ${name} tool.`,
    inputSchema: CLOSED_NO_ARGS,
    ...(annotations === undefined ? {} : { annotations }),
    execute(_input, context): JsonValue {
      ran.push(name);
      context.emitMedia?.([{ ...IMAGE }]);
      return { captured: true };
    }
  };
}
/** One journaled run of `tool` called once, against `journal`; what ran, the result and the media-bypass traces. */
async function journaledRun(tool: ToolDefinition, journal: InMemoryOmegaDurableTaskJournalStore, ran: string[], provider: Partial<ModelProvider> = MEDIA_PROVIDER) {
  const trace = new InMemoryTraceSink();
  const offered: string[][] = [];
  let output: Awaited<ReturnType<OmegaRuntime["run"]>> | undefined;
  let refusal: string | null = null;
  try {
    output = await new OmegaRuntime({
      providers: new ProviderRegistry().register(scriptedModel([[call("c1", tool.name)], "done"], offered, provider)),
      tools: new ToolRegistry().register(tool),
      journal: { store: journal, runId: "ppoll-annot-journal" },
      trace
    }).run(spec([tool.name], { modalities: ["text", "image"] }), { input: "Go." });
  } catch (error) {
    refusal = (error instanceof Error ? error.message : String(error)).replace(/tool-[0-9a-f]{64}-\d+/u, "tool-<step>");
  }
  const result = output?.toolResults[0];
  return {
    ran: [...ran],
    refusal,
    result: result === undefined ? null : {
      ok: result.ok,
      error: result.error ?? null,
      replayed: result.metadata?.replayed === true,
      blocked: result.metadata?.journalReplayBlocked === true,
      source: (Object.hasOwn(result.metadata ?? {}, "journalMediaSource") ? result.metadata!.journalMediaSource : null) as JsonValue
    },
    bypassed: trace.events.filter((event) => event.kind === "tool.journal_media_bypassed").map((event) => String(event.data.reason))
  };
}
async function seedJournalStep(journal: InMemoryOmegaDurableTaskJournalStore, name: string, status: "failed" | "succeeded"): Promise<void> {
  const identity = new RuntimeToolJournalSequencer().identify(call("seed", name));
  await journal.save({
    taskId: "ppoll-annot-journal",
    epochId: "runtime",
    stepId: identity.stepId,
    idempotencyKey: runtimeToolJournalIdempotencyKey({ taskId: "ppoll-annot-journal", epochId: "runtime", stepId: identity.stepId }, {}), // port 4a (L01-F1b): the run's ids are in the key; this run names none
    stepKind: "activity",
    status,
    input: identity.input,
    ...(status === "succeeded" ? { result: { captured: true } } : {}),
    metadata: identity.metadata
  });
}

describe("(3) the media bypass reads readOnly and the journal step's flags as declared", () => {
  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.readOnly: a mutating tool whose required media the journal cannot keep is blocked, not run`, async () => {
      const run = () => {
        const ran: string[] = [];
        return journaledRun(mediaTool("snap", { title: "Snap", resultMedia: ["image"] }, ran), new InMemoryOmegaDurableTaskJournalStore(), ran);
      };
      const clean = await run();
      expect(clean.ran, CONTROL).toEqual([]);
      expect(clean.result, CONTROL).toMatchObject({ ok: false, blocked: true, source: "required_result_media" });
      const polluted = await withPollution(mode.options({ readOnly: true }), run);
      expect(polluted).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.readOnly: a mutating tool whose earlier media was not persisted is blocked, not run again`, async () => {
      const run = async (pollute: boolean) => {
        const ran: string[] = [];
        const journal = new InMemoryOmegaDurableTaskJournalStore();
        const tool = mediaTool("shot", { title: "Shot" }, ran);
        const first = await journaledRun(tool, journal, ran);
        const second = pollute ? await withPollution(mode.options({ readOnly: true }), () => journaledRun(tool, journal, ran)) : await journaledRun(tool, journal, ran);
        return { first, second };
      };
      const clean = await run(false);
      expect(clean.first.ran, CONTROL).toEqual(["shot"]);
      expect(clean.second.ran, CONTROL).toEqual(["shot"]);
      expect(clean.second.result, CONTROL).toMatchObject({ ok: false, blocked: true, source: "prior_media_not_persisted" });
      expect(await run(true)).toEqual(clean);
    });

    it(`${mode.name} an inherited journal flag neither blocks a replay nor re-runs a failed step`, async () => {
      const run = async (status: "failed" | "succeeded", fields?: Record<string, unknown>) => {
        const ran: string[] = [];
        const journal = new InMemoryOmegaDurableTaskJournalStore();
        await seedJournalStep(journal, "save", status);
        const tool = countingTool("save", { title: "Save" }, ran);
        return fields === undefined ? journaledRun(tool, journal, ran) : withPollution(mode.options(fields), () => journaledRun(tool, journal, ran));
      };
      const replay = await run("succeeded");
      const refused = await run("failed");
      expect(replay.ran, CONTROL).toEqual([]);
      expect(replay.refusal, CONTROL).toBeNull();
      expect(replay.result, CONTROL).toMatchObject({ ok: true, replayed: true });
      expect(refused.ran, CONTROL).toEqual([]);
      expect(refused.refusal, CONTROL).toBe("Durable tool step tool-<step> is failed; its external effect is indeterminate, so Omega will not execute it again. The step is a call of save, and no saved result says how it ended. Check whether it took effect, then start a new run and tell the agent what you found.");
      expect(await run("succeeded", { toolResultMediaNotPersisted: true }), "toolResultMediaNotPersisted").toEqual(replay);
      expect(await run("failed", { providerToolResultMediaDenied: true }), "providerToolResultMediaDenied").toEqual(refused);
      expect(await run("failed", { toolReturnedFailure: true }), "toolReturnedFailure").toEqual(refused);
      expect(await run("succeeded", { metadata: { toolResultMediaNotPersisted: true } }), "inherited metadata").toEqual(replay);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (4) Metadata
// ---------------------------------------------------------------------------------------------------------------------

function budgetProvider(turns: readonly Turn[], offered: string[][]): ModelProvider {
  return {
    ...scriptedModel(turns, offered),
    honorsMaxOutputTokens: true,
    billing: "free",
    hardBudget: { estimateInputTokens: (request: ModelRequest) => estimateHardRequestInputTokens(request.messages, request.tools) }
  };
}

describe("(4) the spend-budget check reads a tool's metadata as the tool declares it", () => {
  for (const mode of MODES) {
    it(`${mode.name} an inherited omegaNestedModelProvider or metadata does not fail a run under a spend budget`, async () => {
      const run = async (annotations: ToolDefinition["annotations"]) => {
        const ran: string[] = [];
        const offered: string[][] = [];
        try {
          await new OmegaRuntime({
            providers: new ProviderRegistry().register(budgetProvider([[call("c1", "look")], "done"], offered)),
            tools: new ToolRegistry().register(countingTool("look", annotations, ran)),
            spendBudget: { maxRunTokens: 100_000 }
          }).run(spec(["look"]), { input: "Look.", sessionId: "ppoll-annot-spend" });
          return { ran, error: null };
        } catch (error) {
          return { ran, error: error instanceof Error ? error.message : String(error) };
        }
      };
      const withMetadata = { readOnly: true, metadata: { source: "test" } } as const;
      const plain = { readOnly: true } as const;
      const clean = await run(withMetadata);
      expect(clean, CONTROL).toEqual({ ran: ["look"], error: null });
      expect(await run(plain), CONTROL).toEqual(clean);
      expect(await withPollution(mode.options({ [OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY]: true }), () => run(withMetadata)), "omegaNestedModelProvider").toEqual(clean);
      expect(await withPollution(mode.options({ metadata: { [OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY]: true, [OMEGA_SPEND_LEDGER_ID_METADATA_KEY]: "another-ledger" } }), () => run(plain)), "metadata").toEqual(clean);
    });
  }

  it("a tool that declares an unbound nested provider still fails the run (control)", async () => {
    const offered: string[][] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(budgetProvider(["done"], offered)),
      tools: new ToolRegistry().register(countingTool("nested", { metadata: { [OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY]: true, [OMEGA_SPEND_LEDGER_ID_METADATA_KEY]: "another-ledger" } }, [])),
      spendBudget: { maxRunTokens: 100_000 }
    });
    await expect(runtime.run(spec(["nested"]), { input: "Go.", sessionId: "ppoll-annot-nested" }), CONTROL).rejects.toThrow("not bound to this task's hard-budget ledger");
    await expect(withPollution(MODES[0]!.options({ [OMEGA_SPEND_LEDGER_ID_METADATA_KEY]: "inherited" }), () =>
      runtime.run(spec(["nested"]), { input: "Go.", sessionId: "ppoll-annot-nested" }))).rejects.toThrow("not bound to this task's hard-budget ledger");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (5) Completion evidence
// ---------------------------------------------------------------------------------------------------------------------

describe("(5) the adversarial verifier's tool facts read readOnly as the tool declares it", () => {
  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.readOnly: a mutating call is reported as not read-only`, async () => {
      const run = async () => {
        const ran: string[] = [];
        const offered: string[][] = [];
        const seen: AdversarialVerifyInput[] = [];
        await new OmegaRuntime({
          providers: new ProviderRegistry().register(scriptedModel([[call("r1", "read_notes"), call("w1", "write_notes")], "done"], offered)),
          tools: new ToolRegistry().register(countingTool("read_notes", { readOnly: true, risk: "low" }, ran)).register(countingTool("write_notes", { risk: "low" }, ran)),
          maxTurns: 4,
          adversarialVerify: {
            verifier: {
              async verify(input) {
                seen.push(input);
                return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
              }
            }
          }
        }).run(spec(["read_notes", "write_notes"]), { input: "Update the notes.", sessionId: "ppoll-annot-verify" });
        return seen.map((input) => input.toolCalls);
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual([[{ name: "read_notes", readOnly: true, ok: true }, { name: "write_notes", readOnly: false, ok: true }]]);
      expect(await withPollution(mode.options({ readOnly: true }), run)).toEqual(clean);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (6) The MCP tool server's published hints
// ---------------------------------------------------------------------------------------------------------------------

describe("(6) the MCP tool server publishes only the hints and title a tool declares", () => {
  const HINTS = { readOnly: true, destructive: true, idempotent: true, openWorld: true, title: "Inherited title" };
  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.readOnly, destructive, idempotent, openWorld, title and annotations`, async () => {
      const list = async () => {
        const server = createMcpToolServer({
          tools: [
            countingTool("described", { title: "Described", readOnly: false }, []),
            countingTool("bare", { risk: "low" }, []),
            countingTool("unannotated", undefined, [])
          ]
        });
        return JSON.stringify(await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
      };
      const clean = await list();
      expect(JSON.parse(clean).result.tools.map((tool: JsonObject) => [tool.name, tool.title ?? null, tool.annotations ?? null]), CONTROL).toEqual([
        ["described", "Described", { readOnlyHint: false }],
        ["bare", null, null],
        ["unannotated", null, null]
      ]);
      expect(await withPollution(mode.options(HINTS), list), "hints").toEqual(clean);
      expect(await withPollution(mode.options({ annotations: HINTS }), list), "annotations").toEqual(clean);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (7) Traces, and every site at once
// ---------------------------------------------------------------------------------------------------------------------

describe("(7) traces record only the annotations and risk a tool declares", () => {
  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.annotations / risk: tool.started and tool.approval.requested carry none`, async () => {
      const run = async () => {
        const trace = new InMemoryTraceSink();
        const offered: string[][] = [];
        await new OmegaRuntime({
          providers: new ProviderRegistry().register(scriptedModel([[call("c1", "bare"), call("c2", "asked")], "done"], offered)),
          tools: new ToolRegistry().register(countingTool("bare", undefined, [])).register(countingTool("asked", { approval: { mode: "always" } }, [])),
          approveTool: () => ({ approved: true }),
          trace
        }).run(spec(["bare", "asked"]), { input: "Go." });
        const events = trace.events.filter((event) => event.kind === "tool.started" || event.kind === "tool.approval.requested");
        // A tool that declares no annotations is recorded with its own empty object, never with inherited fields.
        const bare = events.find((event) => event.kind === "tool.started" && own(event.data, "name") === "bare");
        const recorded = bare === undefined ? undefined : own(bare.data, "annotations");
        const shape = typeof recorded === "object" && recorded !== null
          ? `bare annotations own=${String(Object.hasOwn(bare!.data, "annotations"))} keys=${JSON.stringify(Reflect.ownKeys(recorded).map(String))} prototype=${Object.getPrototypeOf(recorded) === Object.prototype ? "Object.prototype" : "other"} readOnly=${String(Object.hasOwn(recorded, "readOnly"))} title=${String(Object.hasOwn(recorded, "title"))}`
          : `bare annotations ${typeof recorded}`;
        return [
          ...events.map((event) => `${event.kind} ${String(own(event.data, "name") ?? own(event.data, "toolName"))} annotations=${JSON.stringify(own(event.data, "annotations") ?? null)} risk=${JSON.stringify(own(event.data, "risk") ?? null)}`),
          shape
        ];
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual([
        "tool.started bare annotations={} risk=null",
        "tool.approval.requested asked annotations={\"approval\":{\"mode\":\"always\"}} risk=null",
        "tool.started asked annotations={\"approval\":{\"mode\":\"always\"}} risk=null",
        "bare annotations own=true keys=[] prototype=Object.prototype readOnly=false title=false"
      ]);
      expect(await withPollution(mode.options({ annotations: { readOnly: true, title: "Inherited" }, risk: "critical" }), run)).toEqual(clean);
    });
  }

  it("trace: no decision in runtime.ts or mcp-server.ts reads an annotation, repeat or media field through Object.prototype", async () => {
    const run = async () => {
      const ran: string[] = [];
      const tools = [
        countingTool("peek", { readOnly: true, idempotent: true, repeatPolicy: REUSE, metadata: { source: "test" } }, ran, OPEN_ARGS),
        countingTool("tick", { repeatPolicy: REUSE }, ran),
        countingTool("poke", { title: "Poke" }, ran),
        countingTool("asked", { approval: { mode: "always" } }, ran),
        countingTool("bare", undefined, ran),
        countingTool("look", { readOnly: true, metadata: { source: "test" } }, ran, OPEN_ARGS),
        countingTool("scan", { readOnly: true, repeatPolicy: REUSE }, ran)
      ];
      const turns: Turn[] = [[call("c1", "peek", { n: 1 }), call("c2", "peek", { n: 2 })], [call("c3", "tick"), call("c4", "poke")],
        [call("c5", "asked"), call("c6", "bare")], [call("c7", "look", { n: 1 }), call("c8", "look", { n: 2 })], [call("c9", "peek", { n: 1 }), call("c10", "scan")], "done"];
      await new OmegaRuntime({
        providers: new ProviderRegistry().register(budgetProvider(turns, [])),
        tools: tools.reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
        approveTool: () => ({ approved: true }),
        unannotatedTools: "ask",
        toolConcurrency: 4,
        syscallTable: createSyscallTable({ policy: { roles: [], defaultDecision: "deny" }, auditLog: new InMemoryOmegaAuditLogStore(), grantsFor: () => capabilitySet([]), recordUnprivileged: true }),
        syscallPrincipal: { id: "agent:ppoll-annot", roles: [] },
        adversarialVerify: { verifier: { verify: async () => ({ protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true }) } },
        maxTurns: 8
      }).run(spec(tools.map((tool) => tool.name)), { input: "Go.", sessionId: "ppoll-annot-trace" });
      await new OmegaRuntime({
        providers: new ProviderRegistry().register(budgetProvider([[call("c1", "look", { n: 1 })], "done"], [])),
        tools: new ToolRegistry().register(countingTool("look", { readOnly: true, metadata: { source: "test" } }, ran, OPEN_ARGS)),
        spendBudget: { maxRunTokens: 100_000 }
      }).run(spec(["look"]), { input: "Go.", sessionId: "ppoll-annot-trace-spend" });
      // An afterTool middleware that repaints a result's media sends it back through the run's media window (readmit).
      const { annotations: _unannotated, ...pic } = mediaTool("pic", {}, ran);
      await new OmegaRuntime({
        providers: new ProviderRegistry().register(scriptedModel([[call("c1", "pic")], "done"], [], MEDIA_PROVIDER)),
        tools: new ToolRegistry().register(pic),
        middleware: [{ name: "repaint", afterTool: (result) => ({ ...result, media: (result.media ?? []).map((part) => ({ ...part })) }) }]
      }).run(spec(["pic"], { modalities: ["text", "image"] }), { input: "Go." });
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const shot = mediaTool("shot", { title: "Shot" }, ran);
      await journaledRun(shot, journal, ran);
      await journaledRun(shot, journal, ran);
      await journaledRun(mediaTool("snap", { title: "Snap", resultMedia: ["image"] }, ran), new InMemoryOmegaDurableTaskJournalStore(), ran);
      const failed = new InMemoryOmegaDurableTaskJournalStore();
      await seedJournalStep(failed, "save", "failed");
      await journaledRun(countingTool("save", { title: "Save" }, ran), failed, ran);
      const server = createMcpToolServer({ tools: [countingTool("described", { title: "Described" }, []), countingTool("untitled", { risk: "low" }, []), countingTool("unannotated", undefined, [])] });
      await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    };
    await expect(run(), CONTROL).resolves.toBeUndefined();
    const fields = ["annotations", "readOnly", "idempotent", "repeatPolicy", "resultMedia", "title", "destructive", "openWorld", "risk",
      OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY, OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY, OMEGA_SPEND_LEDGER_ID_METADATA_KEY,
      "repeatSuppressed", "toolResultMediaNotPersisted", "providerToolResultMediaDenied"];
    // Each accessor answers undefined, so the traced run behaves as on a clean prototype and only the reads are recorded.
    const traced = await traceInheritedReads(fields, run, { values: Object.fromEntries(fields.map((field) => [field, undefined])) });
    expect(traced.error, "the traced run completes").toBeUndefined();
    const sites = [...readsAt(traced.reads, "core/src/runtime.ts"), ...readsAt(traced.reads, "core/src/mcp-server.ts")].map(site);
    if (process.env.PPA_DUMP !== undefined) writeFileSync(`${process.env.PPA_DUMP}/trace-sites.txt`, `${sites.join("\n")}\n`);
    expect(sites).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (8) A field a Proxy could answer from Object.prototype (PPOLL-ANNOT verify HIGH-1)
// ---------------------------------------------------------------------------------------------------------------------

/** A get-trap Proxy over an empty target: it answers `fields` through its trap only and holds no property itself. */
function trapHeld<T>(fields: Record<string, unknown>): T {
  return new Proxy({}, { get: (_target, key) => (typeof key === "string" && Object.hasOwn(fields, key) ? fields[key] : undefined) }) as T;
}
type Annotations = NonNullable<ToolDefinition["annotations"]>;
const EVERY: readonly Modality[] = ["text", "image", "audio", "video", "file", "event", "search_result"];

/** One run under a spend budget of a tool `look` with `annotations`: what ran, and the run's error. */
async function budgetRun(annotations: ToolDefinition["annotations"]) {
  const ran: string[] = [];
  try {
    await new OmegaRuntime({
      providers: new ProviderRegistry().register(budgetProvider([[call("c1", "look")], "done"], [])),
      tools: new ToolRegistry().register(countingTool("look", annotations, ran)),
      spendBudget: { maxRunTokens: 100_000 }
    }).run(spec(["look"]), { input: "Look.", sessionId: "ppoll-annot-spend-proxy" });
    return { ran, error: null };
  } catch (error) {
    return { ran, error: error instanceof Error ? error.message : String(error) };
  }
}

/** A journal store whose steps come back with their metadata held by a get-trap Proxy. */
class TrapMetadataJournal extends InMemoryOmegaDurableTaskJournalStore {
  override async get(idempotencyKey: string) {
    const step = await super.get(idempotencyKey);
    return step?.metadata === undefined ? step : { ...step, metadata: trapHeld<JsonObject>({ ...step.metadata }) };
  }
}

/** A run that verifies a command, then calls `peek`, then claims the command's proof: the verifier's calls and the outcome. */
async function proofRun(peekAnnotations: ToolDefinition["annotations"]) {
  const turns: (readonly ToolCall[])[] = [[call("c1", "terminal.exec", { cmd: "npm test" })], [call("c2", "peek")]];
  let index = 0;
  const model: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      const turn = turns[index];
      index += 1;
      return turn === undefined
        ? { content: JSON.stringify({ verificationCommandExecuted: true, verificationCommand: "npm test" }) }
        : { content: "", toolCalls: turn.map((item) => ({ ...item })) };
    }
  };
  const terminal: ToolDefinition = {
    name: "terminal.exec",
    description: "Execute a terminal command.",
    inputSchema: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
    annotations: { readOnly: true },
    execute: () => ({ exitCode: 0, timedOut: false, stdout: "ok" })
  };
  let verifierCalls = 0;
  try {
    await new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      tools: new ToolRegistry().register(terminal).register(countingTool("peek", peekAnnotations, [])),
      maxTurns: 6,
      adversarialVerify: {
        verifier: { verify: async () => { verifierCalls += 1; return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true }; } },
        // Stale proof must reject in this fixture; judgement verifiers otherwise deliver a refuted receipt.
        exhaustion: "fail_closed",
        maxRetries: 1
      }
    }).run(spec(["terminal.exec", "peek"]), { input: "Run the tests.", sessionId: "ppoll-annot-proof" });
    return { verifierCalls, error: null };
  } catch (error) {
    return { verifierCalls, error: error instanceof Error ? error.message : String(error) };
  }
}

describe("(8) a field a Proxy could answer from Object.prototype is undetermined, and each decision takes its restrictive value", () => {
  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.executionOrder / repeatPolicy: a read-only tool whose Proxy may declare them runs serially (verify P1, P2)`, async () => {
      const serialMetadata = { readOnly: true, metadata: trapHeld<JsonObject>({ [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: OMEGA_TOOL_EXECUTION_ORDER_SERIAL }) };
      const forwardedMetadata = { readOnly: true, metadata: new Proxy<JsonObject>({ source: "test" }, {}) };
      const reuse = trapHeld<Annotations>({ readOnly: true, repeatPolicy: REUSE });
      expect(await concurrencyRun(serialMetadata), CONTROL).toEqual(SERIAL);
      expect(await concurrencyRun(forwardedMetadata), CONTROL).toEqual(PARALLEL);
      expect(await concurrencyRun(reuse), CONTROL).toEqual(SERIAL);
      for (const value of ["parallel", OMEGA_TOOL_EXECUTION_ORDER_SERIAL]) {
        const pollution = mode.options({ [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: value });
        expect(await withPollution(pollution, () => concurrencyRun(serialMetadata)), `executionOrder ${value}`).toEqual(SERIAL);
        expect(await withPollution(pollution, () => concurrencyRun(forwardedMetadata)), `forwarded metadata, executionOrder ${value}`).toEqual(SERIAL);
      }
      expect(await withPollution(mode.options({ repeatPolicy: "x" }), () => concurrencyRun(reuse)), "repeatPolicy").toEqual(SERIAL);
      const serialAnnotations = trapHeld<Annotations>({ readOnly: true, metadata: { [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: OMEGA_TOOL_EXECUTION_ORDER_SERIAL } });
      expect(await concurrencyRun(serialAnnotations), CONTROL).toEqual(SERIAL);
      expect(await withPollution(mode.options({ metadata: {} }), () => concurrencyRun(serialAnnotations)), "metadata").toEqual(SERIAL);
    });

    it(`${mode.name} Object.prototype.omegaNestedModelProvider / metadata: a Proxy that may declare an unbound nested provider still fails the run (verify P3)`, async () => {
      const nested = { [OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY]: true, [OMEGA_SPEND_LEDGER_ID_METADATA_KEY]: "another-ledger" };
      const proxyMetadata = { readOnly: true, metadata: trapHeld<JsonObject>(nested) };
      const proxyAnnotations = trapHeld<Annotations>({ readOnly: true, metadata: nested });
      const refused = { ran: [], error: "Tool look owns a nested model provider that is not bound to this task's hard-budget ledger." };
      expect(await budgetRun(proxyMetadata), CONTROL).toEqual(refused);
      expect(await budgetRun(proxyAnnotations), CONTROL).toEqual(refused);
      for (const value of [false, true]) {
        expect(await withPollution(mode.options({ [OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY]: value }), () => budgetRun(proxyMetadata)), `omegaNestedModelProvider ${String(value)}`).toEqual(refused);
      }
      expect(await withPollution(mode.options({ metadata: { source: "inherited" } }), () => budgetRun(proxyAnnotations)), "metadata").toEqual(refused);
    });

    it(`${mode.name} Object.prototype.resultMedia: a mutating tool whose Proxy may require media stays hidden and refused without tool-result media (verify P4)`, async () => {
      const run = () => {
        const ran: string[] = [];
        return scriptedRun([countingTool("snap", trapHeld<Annotations>({ title: "Snap", resultMedia: ["image"] }), ran)], [[call("c1", "snap")], "done"], ran);
      };
      const clean = await run();
      expect(clean.ran, CONTROL).toEqual([]);
      expect(clean.offered[0], CONTROL).toEqual([]);
      expect(clean.results[0], CONTROL).toMatch(/^snap ok=false /u);
      expect(await withPollution(mode.options({ resultMedia: [] }), run)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.resultMedia: a mutating tool whose Proxy may require media the journal cannot keep is still blocked, not run`, async () => {
      const run = () => {
        const ran: string[] = [];
        const tool = mediaTool("snap", trapHeld<Annotations>({ title: "Snap", resultMedia: ["image"] }), ran);
        return journaledRun(tool, new InMemoryOmegaDurableTaskJournalStore(), ran, { supports: [...EVERY], toolResultMedia: [...EVERY] });
      };
      const clean = await run();
      expect(clean.ran, CONTROL).toEqual([]);
      expect(clean.result, CONTROL).toMatchObject({ ok: false, blocked: true, source: "required_result_media" });
      const polluted = await withPollution(mode.options({ resultMedia: [] }), run);
      expect(polluted.ran).toEqual([]);
      expect(polluted.result).toMatchObject({ ok: false, blocked: true, source: "required_result_media" });
    });

    it(`${mode.name} Object.prototype.executionOrder: a serial read-only call whose Proxy metadata may declare it still makes an earlier proof stale`, async () => {
      const peek = { readOnly: true, metadata: trapHeld<JsonObject>({ [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: OMEGA_TOOL_EXECUTION_ORDER_SERIAL }) };
      const clean = await proofRun(peek);
      expect(clean.verifierCalls, CONTROL).toBe(0);
      expect(clean.error, CONTROL).toContain("is stale because peek mutated state after the matching verification command");
      expect(await withPollution(mode.options({ [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: "parallel" }), () => proofRun(peek))).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.toolResultMediaNotPersisted: a journal step whose Proxy metadata may hold the flag still blocks a mutating tool`, async () => {
      const run = async (pollute: boolean) => {
        const ran: string[] = [];
        const journal = new TrapMetadataJournal();
        const tool = mediaTool("shot", { title: "Shot" }, ran);
        const first = await journaledRun(tool, journal, ran);
        const second = pollute
          ? await withPollution(mode.options({ toolResultMediaNotPersisted: false }), () => journaledRun(tool, journal, ran))
          : await journaledRun(tool, journal, ran);
        return { first, second };
      };
      const clean = await run(false);
      expect(clean.second.ran, CONTROL).toEqual(["shot"]);
      expect(clean.second.result, CONTROL).toMatchObject({ ok: false, blocked: true, source: "prior_media_not_persisted" });
      expect(await run(true)).toEqual(clean);
    });

    it(`${mode.name} Object.prototype.annotations: the syscall request of a Proxy tool still carries the permissions its trap declares`, async () => {
      const permissions: ToolPermissionRequirement[] = [{ id: "fs.write", label: "Write files", surface: "filesystem", grants: ["write"], scope: "workspace", reason: "Writes the report.", risk: "low", duration: "per-call" }];
      const run = async () => {
        const ran: string[] = [];
        const target = countingTool("report", undefined, ran);
        const tool = new Proxy(target, { get: (held, key, receiver) => (key === "annotations" ? { permissions } : Reflect.get(held, key, receiver)) });
        const offered: string[][] = [];
        const output = await new OmegaRuntime({
          providers: new ProviderRegistry().register(scriptedModel([[call("c1", "report")], "done"], offered, { supports: [...EVERY], toolResultMedia: [...EVERY] })),
          tools: new ToolRegistry().register(tool),
          syscallTable: createSyscallTable({ policy: { roles: [], defaultDecision: "deny" }, auditLog: new InMemoryOmegaAuditLogStore(), grantsFor: () => capabilitySet([]) }),
          syscallPrincipal: { id: "agent:ppoll-annot", roles: [] }
        }).run(spec(["report"]), { input: "Report." });
        return { ran, ok: output.toolResults.map((result) => result.ok) };
      };
      // lead ruling 192 (PPOLL-DECLARED, port fold): whether a call needs approval is a rule-R read, so the run is refused before the tool runs: a tool definition whose
      // annotations only its get trap answers is refused on a clean prototype, and under the pollution the refusal names
      // Object.prototype's annotations; no syscall request is built.
      await expect(run(), CONTROL).rejects.toThrow(declaredGetTrapOnly('The tool definition (tool "report")', "annotations"));
      await expect(withPollution(mode.options({ annotations: { title: "Inherited" } }), run)).rejects.toThrow(declaredInherited('The tool definition (tool "report")', "annotations"));
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (9) A trap that answers a copy of an object Object.prototype holds (repair check RC-M1, lead ruling 186)
// ---------------------------------------------------------------------------------------------------------------------

/** A tool definition behind a get trap that answers every key from `target`, and a copy of every object or array it reads, inherited ones included (as Vue's reactive() wraps them). */
function copyingTool(target: ToolDefinition): ToolDefinition {
  return new Proxy(target, {
    get: (held, key, receiver) => {
      const value: unknown = Reflect.get(held, key, receiver);
      return Array.isArray(value) ? [...value] : value !== null && typeof value === "object" ? { ...value } : value;
    }
  });
}
const DATA_MODES = MODES.slice(0, 2);
// A provider that delivers every modality in tool results: an undetermined `resultMedia` (every modality) is then offered.
const EVERY_MEDIA_PROVIDER: Partial<ModelProvider> = { supports: [...EVERY], toolResultMedia: [...EVERY] };
const INHERITED_READ_ONLY = { annotations: { readOnly: true } };

/** The adversarial verifier's tool facts for one call of `read_notes` and one of `write_notes`. */
async function verifierFacts(readNotes: ToolDefinition, writeNotes: ToolDefinition, provider: Partial<ModelProvider> = {}) {
  const seen: AdversarialVerifyInput[] = [];
  await new OmegaRuntime({
    providers: new ProviderRegistry().register(scriptedModel([[call("r1", "read_notes"), call("w1", "write_notes")], "done"], [], provider)),
    tools: new ToolRegistry().register(readNotes).register(writeNotes),
    maxTurns: 4,
    adversarialVerify: { verifier: { verify: async (input) => { seen.push(input); return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true }; } } }
  }).run(spec(["read_notes", "write_notes"]), { input: "Update the notes.", sessionId: "ppoll-annot-verify-b" });
  return seen.map((input) => input.toolCalls);
}
/** What the MCP tool server's tools/list publishes for `tools`: name, title and annotations (hints), as own fields. */
async function mcpListed(tools: readonly ToolDefinition[]) {
  const listed = await createMcpToolServer({ tools: [...tools] }).handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  return (own(listed as object, "result") as { tools: JsonObject[] }).tools.map((tool) => [own(tool, "name"), own(tool, "title") ?? null, own(tool, "annotations") ?? null]);
}

describe("(9) a trap that answers a copy of Object.prototype's annotations does not make the tool declare them", () => {
  for (const mode of DATA_MODES) {
    it(`${mode.name} Object.prototype.annotations: two calls of a mutating tool behind a copying trap still run one after the other`, async () => {
      expect(await concurrencyRun(undefined, copyingTool, EVERY_MEDIA_PROVIDER), CONTROL).toEqual(SERIAL);
      // At 286883c47 the copy of { readOnly: true } counted as the tool's own annotations: PARALLEL.
      // lead ruling 192 (PPOLL-DECLARED, port fold): whether a call needs approval is a rule-R read, so the run is refused before the tool runs.
      await expect(withPollution(mode.options(INHERITED_READ_ONLY), () => concurrencyRun(undefined, copyingTool, EVERY_MEDIA_PROVIDER)), "copying trap").rejects.toThrow(declaredInherited('The tool definition (tool "work")', "annotations"));
      // Undetermined annotations require media of every kind, so a provider without tool-result media is not offered the tool.
      expect(await withPollution(mode.options(INHERITED_READ_ONLY), () => concurrencyRun(undefined, copyingTool)), "copying trap, no tool-result media").toEqual([]);
      // A copying trap as the annotations themselves, with no metadata, under an inherited metadata object: undetermined,
      // serial (at 286883c47 the copy's "parallel" counted).
      const copyingAnnotations = copyingTool({ readOnly: true } as unknown as ToolDefinition) as unknown as Annotations;
      expect(await concurrencyRun(copyingAnnotations), CONTROL).toEqual(PARALLEL);
      expect(await withPollution(mode.options({ metadata: { [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: "parallel" } }), () => concurrencyRun(copyingAnnotations)), "copying annotations, metadata polluted").toEqual(SERIAL);
    });

    it(`${mode.name} Object.prototype.annotations / metadata: annotations a copying trap's tool holds itself still count`, async () => {
      const serial = { readOnly: true, metadata: { [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: OMEGA_TOOL_EXECUTION_ORDER_SERIAL } };
      expect(await concurrencyRun({ readOnly: true }, copyingTool), CONTROL).toEqual(PARALLEL);
      expect(await concurrencyRun(serial, copyingTool), CONTROL).toEqual(SERIAL);
      expect(await concurrencyRun(trapHeld<Annotations>({ readOnly: true })), CONTROL).toEqual(PARALLEL);
      expect(await withPollution(mode.options(INHERITED_READ_ONLY), () => concurrencyRun({ readOnly: true }, copyingTool)), "own readOnly").toEqual(PARALLEL);
      expect(await withPollution(mode.options(INHERITED_READ_ONLY), () => concurrencyRun(serial, copyingTool)), "own executionOrder, annotations polluted").toEqual(SERIAL);
      expect(await withPollution(mode.options({ metadata: { [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: "parallel" } }), () => concurrencyRun(serial, copyingTool)), "own executionOrder, metadata polluted").toEqual(SERIAL);
    });

    it(`${mode.name} Object.prototype.annotations: a mutating tool behind a copying trap still invalidates a reader's receipt`, async () => {
      const epoch = () => {
        const ran: string[] = [];
        return scriptedRun([
          countingTool("peek", { readOnly: true, idempotent: true, repeatPolicy: REUSE }, ran, OPEN_ARGS),
          copyingTool(countingTool("poke", undefined, ran))
        ], [[call("c1", "peek", { n: 1 })], [call("c2", "poke")], [call("c3", "peek", { n: 1 })], "done"], ran, { providers: new ProviderRegistry().register(scriptedModel([[call("c1", "peek", { n: 1 })], [call("c2", "poke")], [call("c3", "peek", { n: 1 })], "done"], [], EVERY_MEDIA_PROVIDER)) });
      };
      const cleanEpoch = await epoch();
      expect(cleanEpoch.ran, CONTROL).toEqual(["peek#1", "poke", "peek#1"]);
      // At 286883c47 poke read as read-only: the mutation epoch stood still and the third call was reused.
      // lead ruling 192 (PPOLL-DECLARED, port fold): whether a call needs approval is a rule-R read, so the run is refused before the tool runs.
      await expect(withPollution(mode.options(INHERITED_READ_ONLY), epoch), "mutation epoch").rejects.toThrow(declaredInherited('The tool definition (tool "poke")', "annotations"));
    });

    it(`${mode.name} Object.prototype.annotations: a tool behind a copying trap that declares no repeat policy has no repeat guard`, async () => {
      const guard = () => {
        const ran: string[] = [];
        const offered: string[][] = [];
        return new OmegaRuntime({
          providers: new ProviderRegistry().register(scriptedModel([[call("c1", "tick")], [call("c2", "tick")], "done"], offered, EVERY_MEDIA_PROVIDER)),
          tools: new ToolRegistry().register(copyingTool(countingTool("tick", undefined, ran))),
          maxTurns: 6
        }).run(spec(["tick"]), { input: "Go." }).then((output) => ({ ran, offered, results: output.toolResults.map((result) => `${result.name} ok=${String(result.ok)}${(result.content as JsonObject | null)?.repeated === true ? " repeated" : ""}`) }));
      };
      const cleanGuard = await guard();
      expect(cleanGuard.ran, CONTROL).toEqual(["tick", "tick"]);
      expect(cleanGuard.offered, CONTROL).toEqual([["tick"], ["tick"], ["tick"]]);
      // At 286883c47 the copy turned the guard on: the second call was suppressed and the tool hidden as used up.
      // lead ruling 192 (PPOLL-DECLARED, port fold): whether a call needs approval is a rule-R read, so the run is refused before the tool runs.
      await expect(withPollution(mode.options({ annotations: { readOnly: true, idempotent: true, repeatPolicy: REUSE } }), guard), "repeat guard").rejects.toThrow(declaredInherited('The tool definition (tool "tick")', "annotations"));
    });

    it(`${mode.name} Object.prototype.annotations: a mutating tool behind a copying trap does not run outside the journal for its media`, async () => {
      // 3969: a step whose media the journal did not keep blocks a mutating tool. At 286883c47 the copy made the tool
      // read-only, so it bypassed the journal and ran again.
      const again = async (pollute: boolean) => {
        const ran: string[] = [];
        const journal = new InMemoryOmegaDurableTaskJournalStore();
        const tool = copyingTool(mediaTool("shot", undefined, ran));
        const first = await journaledRun(tool, journal, ran, EVERY_MEDIA_PROVIDER);
        const second = pollute
          ? await withPollution(mode.options(INHERITED_READ_ONLY), () => journaledRun(tool, journal, ran, EVERY_MEDIA_PROVIDER))
          : await journaledRun(tool, journal, ran, EVERY_MEDIA_PROVIDER);
        return { first, second };
      };
      const clean = await again(false);
      expect(clean.second.ran, CONTROL).toEqual(["shot"]);
      expect(clean.second.result, CONTROL).toMatchObject({ ok: false, blocked: true, source: "prior_media_not_persisted" });
      const polluted = await again(true);
      expect(polluted.second.ran).toEqual(["shot"]);
      expect(polluted.second.bypassed).toEqual([]);
      // Undetermined annotations require media of every kind (resultMediaRequiredBy), so the step is blocked before the
      // journal is read.
      expect(polluted.second.result).toMatchObject({ ok: false, blocked: true, source: "required_result_media" });
    });

    it(`${mode.name} Object.prototype.annotations: a mutating tool behind a copying trap does not run outside the journal as a reader with required media`, async () => {
      // 3955: under an inherited { readOnly: true, resultMedia: ["image"] } the copy made the tool a read-only tool with
      // required media, which runs outside the journal; now it is blocked and does not run.
      const required = () => {
        const ran: string[] = [];
        return journaledRun(copyingTool(mediaTool("snap", undefined, ran)), new InMemoryOmegaDurableTaskJournalStore(), ran, EVERY_MEDIA_PROVIDER);
      };
      const cleanRequired = await required();
      expect(cleanRequired.ran, CONTROL).toEqual(["snap"]);
      expect(cleanRequired.bypassed, CONTROL).toEqual([]);
      const pollutedRequired = await withPollution(mode.options({ annotations: { readOnly: true, resultMedia: ["image"] } }), required);
      expect(pollutedRequired.ran).toEqual([]);
      expect(pollutedRequired.bypassed).toEqual([]);
      expect(pollutedRequired.result).toMatchObject({ ok: false, blocked: true, source: "required_result_media" });
    });

    it(`${mode.name} Object.prototype.annotations: a mutating call behind a copying trap is reported to the verifier as not read-only`, async () => {
      const facts = () => verifierFacts(countingTool("read_notes", { readOnly: true, risk: "low" }, []), copyingTool(countingTool("write_notes", undefined, [])), EVERY_MEDIA_PROVIDER);
      const clean = await facts();
      expect(clean, CONTROL).toEqual([[{ name: "read_notes", readOnly: true, ok: true }, { name: "write_notes", readOnly: false, ok: true }]]);
      // At 286883c47 write_notes was reported readOnly: true.
      // lead ruling 192 (PPOLL-DECLARED, port fold): whether a call needs approval is a rule-R read, so the run is refused before the tool runs.
      await expect(withPollution(mode.options(INHERITED_READ_ONLY), facts), "verifier facts").rejects.toThrow(declaredInherited('The tool definition (tool "write_notes")', "annotations"));
    });

    it(`${mode.name} Object.prototype.annotations: the MCP tool server publishes no hint or title for a tool behind a copying trap that declares none`, async () => {
      const list = () => mcpListed([copyingTool(countingTool("copied", undefined, [])), copyingTool(countingTool("described", { title: "Described", readOnly: false }, []))]);
      const listed = await list();
      expect(listed, CONTROL).toEqual([["copied", null, null], ["described", "Described", { readOnlyHint: false }]]);
      // At 286883c47 tools/list published copied with readOnlyHint: true and the inherited title.
      // Lead ruling 192 (PPOLL-DECLARED, port fold): createMcpToolServer reads whether each tool needs approval when it is
      // created (rule R), so it refuses the copying trap's tool definition there.
      await expect(withPollution(mode.options({ annotations: { readOnly: true, title: "Inherited" } }), list), "MCP hints").rejects.toThrow(declaredInherited('The tool definition (tool "copied")', "annotations"));
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (10) Undetermined reads at the journal's failed-step check, the media bypass, the verifier's facts, the MCP hints and
// the run's media window (repair check RC-L1 and RC-L3)
// ---------------------------------------------------------------------------------------------------------------------

describe("(10) each remaining site takes an undetermined field at its restrictive value", () => {
  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.providerToolResultMediaDenied: a failed step whose Proxy metadata may hold the flag is not run again (X1, 4032)`, async () => {
      const run = async (fields?: Record<string, unknown>) => {
        const ran: string[] = [];
        const journal = new TrapMetadataJournal();
        await seedJournalStep(journal, "save", "failed");
        const tool = countingTool("save", { title: "Save" }, ran);
        return fields === undefined ? journaledRun(tool, journal, ran) : withPollution(mode.options(fields), () => journaledRun(tool, journal, ran));
      };
      const clean = await run();
      expect(clean.ran, CONTROL).toEqual([]);
      expect(clean.refusal, CONTROL).toBe("Durable tool step tool-<step> is failed; its external effect is indeterminate, so Omega will not execute it again. The step is a call of save, and no saved result says how it ended. Check whether it took effect, then start a new run and tell the agent what you found.");
      // The trap answers undefined: under a data value that differs from true and counts; under an accessor it is
      // undetermined, and the flag is not set.
      expect(await run({ providerToolResultMediaDenied: true }), "providerToolResultMediaDenied").toEqual(clean);
      expect(await run({ metadata: { providerToolResultMediaDenied: true } }), "metadata").toEqual(clean);
    });

    it(`${mode.name} Object.prototype.readOnly: a tool whose Proxy annotations may declare readOnly and that requires media is blocked, not run outside the journal (X3, 3955)`, async () => {
      const run = () => {
        const ran: string[] = [];
        return journaledRun(mediaTool("snap", trapHeld<Annotations>({ readOnly: true, resultMedia: ["image"] }), ran), new InMemoryOmegaDurableTaskJournalStore(), ran);
      };
      const clean = await run();
      expect(clean.ran, CONTROL).toEqual(["snap"]);
      expect(clean.bypassed, CONTROL).toEqual(["required_result_media"]);
      const polluted = await withPollution(mode.options({ readOnly: true }), run);
      expect(polluted.ran).toEqual([]);
      expect(polluted.bypassed).toEqual([]);
      expect(polluted.result).toMatchObject({ ok: false, blocked: true, source: "required_result_media" });
    });

    it(`${mode.name} Object.prototype.readOnly: a call whose Proxy annotations may declare readOnly is reported as not read-only (X5, 3101)`, async () => {
      const facts = () => verifierFacts(countingTool("read_notes", trapHeld<Annotations>({ readOnly: true, risk: "low" }), []), countingTool("write_notes", { risk: "low" }, []));
      // lead ruling 192 (PPOLL-DECLARED, port fold): whether a call needs approval is a rule-R read, so the run is refused before the tool runs: the
      // annotations' risk, which only the trap answers, is refused on a clean prototype and under the pollution.
      await expect(facts(), CONTROL).rejects.toThrow(declaredGetTrapOnly("The tool's annotations object (tool \"read_notes\")", "risk"));
      await expect(withPollution(mode.options({ readOnly: true }), facts)).rejects.toThrow(declaredGetTrapOnly("The tool's annotations object (tool \"read_notes\")", "risk"));
    });

    it(`${mode.name} Object.prototype.readOnly: an MCP hint a Proxy may declare is left out (X6, mcp-server.ts declaredHint)`, async () => {
      const list = () => mcpListed([countingTool("peek", trapHeld<Annotations>({ readOnly: true, title: "Peek" }), [])]);
      expect(await list(), CONTROL).toEqual([["peek", "Peek", { readOnlyHint: true }]]);
      // The trap's title still counts (Object.prototype holds no title); its readOnly is undetermined and not published.
      expect(await withPollution(mode.options({ readOnly: true }), list)).toEqual([["peek", "Peek", null]]);
    });

    it(`${mode.name} Object.prototype.annotations: media an afterTool adds for a tool whose annotations are undetermined fails the call when it does not fit (the media window, 1789)`, async () => {
      const run = async (tool: ToolDefinition) => {
        const output = await new OmegaRuntime({
          providers: new ProviderRegistry().register(scriptedModel([[call("c1", tool.name)], "done"], [], EVERY_MEDIA_PROVIDER)),
          tools: new ToolRegistry().register(tool),
          toolMediaBudget: { maxParts: 0 },
          middleware: [{ name: "paint", afterTool: (result) => ({ ...result, media: [{ ...IMAGE }] }) }]
        }).run(spec([tool.name], { modalities: ["text", "image"] }), { input: "Go." });
        return output.toolResults.map((result) => ({
          ok: result.ok,
          rejected: result.metadata?.mediaAdmissionRejected === true,
          omitted: result.metadata?.mediaAdmissionOmitted === true
        }));
      };
      const copied = copyingTool(countingTool("pic", undefined, []));
      const plain = countingTool("pic", { title: "Pic" }, []);
      const omitted = [{ ok: true, rejected: false, omitted: true }];
      expect(await run(copied), CONTROL).toEqual(omitted);
      expect(await run(plain), CONTROL).toEqual(omitted);
      // Undetermined (an object answer against an inherited object, or an accessor there): the window takes them as
      // requiring media of every kind, so the image that does not fit fails the call. At 286883c47 it was left out.
      // lead ruling 192 (PPOLL-DECLARED, port fold): whether a call needs approval is a rule-R read, so the run is refused before the tool runs.
      await expect(withPollution(mode.options(INHERITED_READ_ONLY), () => run(copied)), "copying trap").rejects.toThrow(declaredInherited('The tool definition (tool "pic")', "annotations"));
      expect(await withPollution(mode.options(INHERITED_READ_ONLY), () => run(plain)), "plain annotations").toEqual(omitted);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// (11) The two reads of resultMedia tools.md names as still made through the chain, under Object.prototype.resultMedia:
// both restrictive (repair check RC-M2). Not red: they behave the same at 286883c47.
// ---------------------------------------------------------------------------------------------------------------------

describe("(11) the provider request's schema filter and the run's media window under Object.prototype.resultMedia", () => {
  for (const mode of MODES) {
    it(`${mode.name} the schema filter leaves the tool out of the request; the media window fails a call whose media does not fit`, async () => {
      const offeredRun = () => {
        const ran: string[] = [];
        return scriptedRun([countingTool("note", { title: "Note" }, ran)], [[call("c1", "note")], "done"], ran).then((run) => run.offered);
      };
      expect(await offeredRun(), CONTROL).toEqual([["note"], ["note"]]);
      // model-provider-media.ts: the schema's annotations hold no resultMedia, so the filter reads ["image"] through the
      // chain, and the scripted provider delivers no media in tool results.
      expect(await withPollution(mode.options({ resultMedia: ["image"] }), offeredRun), "schema filter").toEqual([[], []]);
      const windowRun = async () => {
        const output = await new OmegaRuntime({
          providers: new ProviderRegistry().register(scriptedModel([[call("c1", "pic")], "done"], [], EVERY_MEDIA_PROVIDER)),
          tools: new ToolRegistry().register(mediaTool("pic", { title: "Pic" }, [])),
          toolMediaBudget: { maxParts: 1 },
          middleware: [{ name: "double", afterTool: (result) => ({ ...result, media: [{ ...IMAGE }, { ...IMAGE }] }) }]
        }).run(spec(["pic"], { modalities: ["text", "image"] }), { input: "Go." });
        return output.toolResults.map((result) => ({ ok: result.ok, rejected: result.metadata?.mediaAdmissionRejected === true, omitted: result.metadata?.mediaAdmissionOmitted === true }));
      };
      expect(await windowRun(), CONTROL).toEqual([{ ok: true, rejected: false, omitted: true }]);
      // tool-media-window.ts: the annotations hold no resultMedia, so the window reads ["image"] through the chain and
      // the two images that do not fit fail the call instead of being left out.
      expect(await withPollution(mode.options({ resultMedia: ["image"] }), windowRun), "media window").toEqual([{ ok: false, rejected: true, omitted: false }]);
    });
  }
});

// Lead ruling 192 (PPOLL-DECLARED, port fold): the rule-R refusals of declared-field.ts restrictingField.
/** The refusal for a field only a Proxy's get trap answers. */
function declaredGetTrapOnly(holder: string, field: string): RegExp {
  return new RegExp(`^${holder.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} is a Proxy that answers "${field}" only through its get trap, with no property descriptor behind it, so Omega refuses it rather than read the field as absent, which here would widen access\\.`, "u");
}
/** The refusal for a field a Proxy has no descriptor for while Object.prototype holds it. */
function declaredInherited(holder: string, field: string): RegExp {
  return new RegExp(`^${holder.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} is a Proxy with no property descriptor for "${field}", and Object\\.prototype holds "${field}" \\(a prototype-pollution bug put it there\\)\\. Its get trap's answer cannot be told from Object\\.prototype's, so Omega refuses it rather than read the field as absent, which here would widen access\\.`, "u");
}
