import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { OmegaRuntime, type OmegaRuntimeRunOptions } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

/**
 * C8 (phase-0 IMPROVEMENT-CANDIDATES §3, CHALLENGE §3 "C8."): the run loop accepted ANY text-only turn
 * as the end of the run. Two LAB train-half runs finished `completed` with nothing written:
 *   - employment `dev3-audit/lean-audit`, transcript rec 63: the audit phase ended on a leaked reasoning
 *     turn ("thought\nWait! I see that the spreadsheet ..."); no `coverage-review.md` exists and the final
 *     deliverable is byte-identical to the draft (md5 2151f284);
 *   - privacy `dev1/omega-full`: the final text says "`dpia-gap-analysis-memo.docx` (Successfully Generated
 *     and Formatted in Output Directory)" while `output/` is empty.
 * A run that declares a completion contract is not ended by such a turn: it is sent back a bounded
 * number of times, and the receipt says what was missing. A run without one is unchanged.
 */
class ScriptedProvider implements ModelProvider {
  readonly id: string = "scripted-model";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];

  /** Responses in order; the last one repeats for every later turn. */
  constructor(private readonly script: readonly ModelResponse[]) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    // The runtime keeps appending to the transcript array a request refers to: keep this turn's copy.
    this.requests.push({ ...request, messages: [...request.messages] });
    return this.script[Math.min(this.requests.length - 1, this.script.length - 1)]!;
  }
}

const writeFileTool = defineTool({
  name: "write_file",
  description: "Write a text file in the workspace.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
    additionalProperties: false
  },
  execute: async (input: { path: string; content: string }, context) => {
    await context.sandbox.writeFile(input.path, input.content);
    return { written: input.path };
  }
});

function write(id: string, path: string, content: string): ModelResponse {
  return { content: "", toolCalls: [{ id, name: "write_file", arguments: { path, content } }] };
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omega-completion-contract-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function agentIn(workspace: string, tools: string[] = ["write_file"]): AgentSpec {
  return {
    id: "contract-agent",
    name: "Contract agent",
    instructions: "Do the task with your tools.",
    model: "scripted-model",
    tools,
    sandbox: { mode: "local", root: workspace }
  };
}

function runtimeFor(provider: ModelProvider, options: { trace?: InMemoryTraceSink; maxTurns?: number } = {}): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(writeFileTool),
    maxTurns: options.maxTurns ?? 8,
    ...(options.trace !== undefined ? { trace: options.trace } : {})
  });
}

function contract(value: Record<string, unknown>): OmegaRuntimeRunOptions {
  return { completionContract: value } as OmegaRuntimeRunOptions;
}

function lastMessageText(request: ModelRequest): string {
  const content = request.messages.at(-1)?.content;
  return typeof content === "string" ? content : JSON.stringify(content);
}

describe("completion contract: a run does not end on a text-only turn while a declared output is missing", () => {
  it("sends a leaked reasoning turn back once, naming the missing file, and the run ends after it is written", async () => {
    const provider = new ScriptedProvider([
      { content: "thought\nWait! I see that the spreadsheet mentioned in Item 3.3 is NOT a separate file in the workspace." },
      write("w1", "coverage-review.md", "| Item | Covered |\n| 3.3 | Yes |\n"),
      { content: "Coverage review written to `coverage-review.md`." }
    ]);
    const output = await runtimeFor(provider).run(
      agentIn(root),
      { input: "Audit the memo against the request list and write coverage-review.md.", sessionId: "audit-phase" },
      contract({ requiredOutputs: ["coverage-review.md"] })
    );

    expect(provider.requests).toHaveLength(3);
    expect(provider.requests[1]!.messages.at(-1)).toMatchObject({
      role: "user",
      metadata: { runtimeContinuation: "completion_contract" }
    });
    expect(lastMessageText(provider.requests[1]!)).toContain(
      "This run must leave these files, and they are missing or empty: coverage-review.md."
    );
    // The bounced turn stays in the transcript as what the model said.
    expect(provider.requests[1]!.messages.at(-2)).toMatchObject({ role: "assistant" });
    expect(output.content).toBe("Coverage review written to `coverage-review.md`.");
    expect(readFileSync(join(root, "coverage-review.md"), "utf8")).toContain("Covered");
    expect(output.metadata?.completionContract).toEqual({
      protocol: "omega-completion-contract/v1",
      status: "met",
      continuations: 1,
      missingOutputs: [],
      missingClaimedFiles: [],
      uncheckedPaths: []
    });
  });

  it("sends back an answer that names a deliverable that was never written, though the output folder has a file", async () => {
    mkdirSync(join(root, "output"));
    writeFileSync(join(root, "output", "dpia-gap-analysis-memo.md"), "# Memo\n");
    const provider = new ScriptedProvider([
      { content: "**DELIVERABLE:** `output/dpia-gap-analysis-memo.docx` (Successfully Generated and Formatted in Output Directory)" },
      write("w1", "output/dpia-gap-analysis-memo.docx", "rendered memo"),
      { content: "Rendered output/dpia-gap-analysis-memo.docx." }
    ]);
    const output = await runtimeFor(provider).run(
      agentIn(root),
      { input: "Write the gap analysis memo into output/.", sessionId: "privacy-claim" },
      contract({ requiredOutputs: ["output/"] })
    );

    expect(provider.requests).toHaveLength(3);
    expect(lastMessageText(provider.requests[1]!)).toContain(
      "Your answer names files that do not exist: output/dpia-gap-analysis-memo.docx."
    );
    // The claimed-file half tells the model it may correct the answer instead of creating a file.
    expect(lastMessageText(provider.requests[1]!)).toContain("say so in your answer instead of creating it");
    expect(output.metadata?.completionContract).toMatchObject({ status: "met", continuations: 1 });
  });

  it("keeps the answer after the bound with an unmet receipt when the model never writes the file", async () => {
    mkdirSync(join(root, "documents"));
    writeFileSync(join(root, "documents", "pia-draft.docx"), "source");
    mkdirSync(join(root, "output"));
    const trace = new InMemoryTraceSink();
    const finalText =
      "Reviewed `pia-draft.docx`.\n**DELIVERABLE FILENAME:** `dpia-gap-analysis-memo.docx` " +
      "(Successfully Generated and Formatted in Output Directory)";
    const provider = new ScriptedProvider([{ content: finalText }]);
    const output = await runtimeFor(provider, { trace }).run(
      agentIn(root),
      { input: "Write the gap analysis memo into output/.", sessionId: "privacy-empty" },
      contract({ requiredOutputs: ["output/"] })
    );

    // One continuation by default, then the answer stands: the run completes, it does not throw.
    expect(provider.requests).toHaveLength(2);
    const continuation = lastMessageText(provider.requests[1]!);
    expect(continuation).toContain("missing or empty: output/*.");
    // A bare name counts as present when a file of that name exists anywhere (documents/pia-draft.docx).
    expect(continuation).toContain("names files that do not exist: dpia-gap-analysis-memo.docx.");
    expect(output.content).toBe(finalText);
    expect(output.metadata?.completionContract).toEqual({
      protocol: "omega-completion-contract/v1",
      status: "unmet",
      continuations: 1,
      missingOutputs: ["output/*"],
      missingClaimedFiles: ["dpia-gap-analysis-memo.docx"],
      uncheckedPaths: []
    });
    const kinds = trace.events.map((event) => event.kind);
    expect(kinds.filter((kind) => kind === "model.completion_contract.continued")).toHaveLength(1);
    expect(trace.events.find((event) => event.kind === "model.completion_contract.unmet")?.data).toMatchObject({
      continuations: 1,
      missingOutputs: ["output/*"],
      missingClaimedFiles: ["dpia-gap-analysis-memo.docx"]
    });
  });

  it("does not send back an answer whose inline code is API, library or domain notation", async () => {
    mkdirSync(join(root, "output"));
    writeFileSync(join(root, "output", "memo.docx"), "memo");
    const answer =
      "Wrote `output/memo.docx`. The parser calls `JSON.parse` and logs with `console.log`; the receipt is on " +
      "`RunOutput.metadata`. It runs on `Node.js` and `Vue.js`, posts to `api.openai.com` (see `example.com`), " +
      "reads `request.json` and was tested with `gemini-2.5-flash`.";
    const provider = new ScriptedProvider([{ content: answer }]);
    const output = await runtimeFor(provider).run(
      agentIn(root),
      { input: "Write the memo into output/.", sessionId: "api-prose" },
      contract({ requiredOutputs: ["output/"] })
    );
    expect(provider.requests).toHaveLength(1);
    expect(output.content).toBe(answer);
    expect(output.metadata?.completionContract).toEqual({
      protocol: "omega-completion-contract/v1",
      status: "met",
      continuations: 0,
      missingOutputs: [],
      missingClaimedFiles: [],
      uncheckedPaths: []
    });
  });

  it("spends exactly maxContinuations extra turns, and maxContinuations 0 only records", async () => {
    const relentless = new ScriptedProvider([{ content: "All done." }]);
    const bounded = await runtimeFor(relentless).run(
      agentIn(root),
      { input: "Write report.md.", sessionId: "relentless" },
      contract({ requiredOutputs: ["report.md"], maxContinuations: 3 })
    );
    expect(relentless.requests).toHaveLength(4);
    expect(bounded.metadata?.completionContract).toMatchObject({ status: "unmet", continuations: 3 });

    const recordOnly = new ScriptedProvider([{ content: "All done." }]);
    const recorded = await runtimeFor(recordOnly).run(
      agentIn(root),
      { input: "Write report.md.", sessionId: "record-only" },
      contract({ requiredOutputs: ["report.md"], maxContinuations: 0 })
    );
    expect(recordOnly.requests).toHaveLength(1);
    expect(recorded.metadata?.completionContract).toMatchObject({
      status: "unmet",
      continuations: 0,
      missingOutputs: ["report.md"]
    });
  });

  it("counts an empty file as missing", async () => {
    writeFileSync(join(root, "report.md"), "");
    const provider = new ScriptedProvider([
      { content: "Wrote report.md." },
      write("w1", "report.md", "# Report\n"),
      { content: "Wrote report.md with content." }
    ]);
    const output = await runtimeFor(provider).run(
      agentIn(root),
      { input: "Write report.md.", sessionId: "empty-file" },
      contract({ requiredOutputs: ["report.md"] })
    );
    expect(provider.requests).toHaveLength(3);
    expect(output.metadata?.completionContract).toMatchObject({ status: "met", continuations: 1 });
  });

  it("changes nothing for a run without a contract, or whose contract is already met", async () => {
    writeFileSync(join(root, "notes.md"), "# Notes\n");
    const script: ModelResponse[] = [write("w1", "report.md", "# Report\n"), { content: "Wrote `report.md` from `notes.md`." }];
    const plain = new ScriptedProvider(script);
    const withContract = new ScriptedProvider(script);
    const input = { input: "Write report.md from notes.md.", sessionId: "same-session" };
    // W-ON-1: sourceTimestamps defaults ON and stamps wall-clock metadata that differs per run; pin the opt-out for the byte-identical check
    const pinned = { ...agentIn(root), memory: { sourceTimestamps: false } };
    const plainOut = await runtimeFor(plain).run(pinned, input);
    rmSync(join(root, "report.md"));
    const metOut = await runtimeFor(withContract).run(pinned, input, contract({ requiredOutputs: ["report.md"] }));

    const shape = (requests: readonly ModelRequest[]) =>
      JSON.stringify(requests.map((request) => ({
        messages: request.messages.map((message) => [message.role, message.content, message.metadata ?? null]),
        tools: request.tools.map((tool) => tool.name),
        toolChoice: request.toolChoice ?? null
      })));
    expect(plain.requests).toHaveLength(2);
    expect(shape(withContract.requests)).toBe(shape(plain.requests));
    expect(metOut.content).toBe(plainOut.content);
    expect(plainOut.metadata?.completionContract).toBeUndefined();
    expect(metOut.metadata?.completionContract).toMatchObject({ status: "met", continuations: 0 });
  });

  it("never sends back a decline, a turn with no tool turn after it, an agent without tools, or an unlistable path", async () => {
    const required = contract({ requiredOutputs: ["report.md"] });

    const declining = new ScriptedProvider([
      { content: "I can't help with that.", decline: { kind: "classifier_refusal", providerReason: "refusal" } }
    ]);
    const declined = await runtimeFor(declining).run(agentIn(root), { input: "Write report.md." }, required);
    expect(declining.requests).toHaveLength(1);
    expect(declined.metadata?.completionContract).toMatchObject({ status: "unmet", continuations: 0 });

    const lastTurn = new ScriptedProvider([{ content: "Done." }]);
    const capped = await runtimeFor(lastTurn, { maxTurns: 1 }).run(agentIn(root), { input: "Write report.md." }, required);
    expect(lastTurn.requests).toHaveLength(1);
    expect(capped.metadata?.completionContract).toMatchObject({ status: "unmet", continuations: 0 });

    const toolless = new ScriptedProvider([{ content: "Done." }]);
    const noTools = await runtimeFor(toolless).run(agentIn(root, []), { input: "Write report.md." }, required);
    expect(toolless.requests).toHaveLength(1);
    expect(noTools.metadata?.completionContract).toMatchObject({ status: "unmet", continuations: 0 });

    // A sandbox that cannot list (mode "none") proves nothing missing: unchecked, never sent back.
    const blind = new ScriptedProvider([{ content: "Done." }]);
    const unchecked = await runtimeFor(blind).run(
      { ...agentIn(root), sandbox: { mode: "none" } },
      { input: "Write report.md." },
      required
    );
    expect(blind.requests).toHaveLength(1);
    expect(unchecked.metadata?.completionContract).toEqual({
      protocol: "omega-completion-contract/v1",
      status: "unchecked",
      continuations: 0,
      missingOutputs: [],
      missingClaimedFiles: [],
      uncheckedPaths: ["report.md"]
    });
  });

  it("refuses a contract it cannot honour before any model call", async () => {
    for (const bad of [
      { requiredOutputs: ["/etc/hosts"] },
      { requiredOutputs: ["../outside.md"] },
      { requiredOutputs: ["out*/memo.docx"] },
      { requiredOutputs: [42] },
      { requiredOutputs: ["report.md"], maxContinuations: 4 },
      { requiredOutputs: ["report.md"], maxContinuations: 1.5 }
    ]) {
      const provider = new ScriptedProvider([{ content: "Done." }]);
      await expect(runtimeFor(provider).run(agentIn(root), { input: "Write report.md." }, contract(bad)))
        .rejects.toThrow(RangeError);
      expect(provider.requests).toHaveLength(0);
    }
  });

  it("withdraws a streamed draft it sends back, and the delivered answer stays on screen", async () => {
    class StreamingScriptedProvider extends ScriptedProvider {
      async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const response = await this.generate(request);
        if (typeof response.content === "string" && response.content.length > 0) {
          yield { kind: "model.stream.delta", content: response.content };
        }
        yield { kind: "model.stream.completed", response };
      }
    }
    const provider = new StreamingScriptedProvider([
      { content: "Done, see report.md." },
      write("w1", "report.md", "# Report\n"),
      { content: "Wrote report.md." }
    ]);
    let draft = "";
    let retractions = 0;
    const provisional: (boolean | undefined)[] = [];
    const output = await runtimeFor(provider).run(
      agentIn(root),
      { input: "Write report.md.", sessionId: "stream" },
      {
        ...contract({ requiredOutputs: ["report.md"] }),
        onModelStreamEvent: (event, context) => {
          provisional.push(context.provisional);
          if (event.kind === "model.stream.delta" && typeof event.content === "string") draft += event.content;
          if (event.kind === "model.stream.retracted") {
            retractions += 1;
            draft = "";
          }
        }
      }
    );

    expect(output.content).toBe("Wrote report.md.");
    expect(retractions).toBe(1);
    expect(draft).toBe("Wrote report.md.");
    // Provisional only while a continuation was still possible: the first turn's events.
    expect(provisional[0]).toBe(true);
    expect(provisional.at(-1)).toBeUndefined();

    // On a run's only turn nothing can send the answer back, so it is not marked provisional.
    const single = new StreamingScriptedProvider([{ content: "Done." }]);
    const lastTurnFlags: (boolean | undefined)[] = [];
    await runtimeFor(single, { maxTurns: 1 }).run(
      agentIn(root),
      { input: "Write notes.md." },
      { ...contract({ requiredOutputs: ["notes.md"] }), onModelStreamEvent: (_event, context) => { lastTurnFlags.push(context.provisional); } }
    );
    expect(lastTurnFlags.length).toBeGreaterThan(0);
    expect(lastTurnFlags.every((flag) => flag === undefined)).toBe(true);
  });
});
