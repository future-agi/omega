/** A look at a finished answer that says nothing is dropped after 20 seconds, and the answer is shown as it stands. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  type ToolDefinition,
} from "@omega/core";
import { formatVerificationCaveat } from "./interactive-verification.js";
import { LOOK_MS } from "./look-clock.js";
import { createChatModelSkepticVerifier, createChatOmegaRuntime } from "./omega-runtime.js";
import { loopTurn } from "../loop-turn.js";

const SKEPTIC_ID = "chat-model-skeptic-verifier";
type Verdict = { readonly accept: boolean; readonly verificationUnavailable?: string };

const silent = (): Promise<never> => new Promise(() => undefined);
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Begins a look, and comes back when its model has been asked and its clock runs. */
async function look(provider: Partial<ModelProvider>, turn?: AbortSignal, endsInTime = true) {
  const asked: ModelRequest[] = [];
  const said: string[] = [];
  const heard =
    <Result>(way: ((request: ModelRequest) => Result) | undefined) =>
    (request: ModelRequest): Result => {
      asked.push(request);
      return way!(request);
    };
  const whole: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: heard(provider.generate ?? silent),
    ...(provider.stream !== undefined ? { stream: heard(provider.stream) } : {}),
  };
  const { verifier } = createChatModelSkepticVerifier({
    provider: whole,
    getProvider: () => whole,
    getRunSignal: () => turn,
    model: "fixture",
    endsInTime,
    onCheck: () => {
      said.push("begins");
      return () => void said.push("ends");
    },
  }) as { verifier: { verify(input: object): Promise<Verdict> } };
  const verdict = verifier.verify({
    task: "make add.js",
    claimedSolution: "Made it.",
    toolCalls: [{ name: "file_write", readOnly: false, ok: true }],
  });
  await loopTurn(); // the look lets the real event loop turn before it begins, and the set clock does not move that
  return { verdict, asked, said };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("a look that says nothing", () => {
  it("is dropped after 20 seconds: its request is ended, and nothing is asked again", async () => {
    const stream = vi.fn(async function* (): AsyncIterable<ModelStreamEvent> {});
    const { verdict, asked, said } = await look({ stream });
    await vi.advanceTimersByTimeAsync(LOOK_MS - 1);
    expect(asked[0]?.signal?.aborted).toBe(false);
    expect(said).toEqual(["begins"]);
    await vi.advanceTimersByTimeAsync(1);
    // As where no look can run: the answer stands, and nobody calls it verified.
    expect(await verdict).toMatchObject({
      accept: true,
      verdict: "uncertain",
      verificationUnavailable: "verifier_judgement",
    });
    expect(await verdict).not.toHaveProperty("repair");
    expect(asked).toHaveLength(1);
    expect(asked[0]?.signal?.aborted).toBe(true);
    expect(stream).not.toHaveBeenCalled();
    expect(said).toEqual(["begins", "ends"]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(asked).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is dropped as well when its first form is refused and the second one says nothing", async () => {
    const stream = async function* (): AsyncIterable<ModelStreamEvent> {
      await silent();
    };
    const { verdict, asked } = await look({
      generate: () => wait(5_000).then(() => Promise.reject(new Error("not in this form"))),
      stream,
    });
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    expect(await verdict).toMatchObject({ accept: true });
    expect(asked).toHaveLength(2);
    expect(asked[1]?.signal?.aborted).toBe(true);
  });

  it("ends at once when the person stops the turn", async () => {
    const turn = new AbortController();
    const generate: ModelProvider["generate"] = ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      });
    const { verdict, asked, said } = await look({ generate }, turn.signal);
    await vi.advanceTimersByTimeAsync(3_000);
    turn.abort();
    await vi.advanceTimersByTimeAsync(0);
    await verdict;
    expect(asked[0]?.signal?.aborted).toBe(true);
    expect(said).toEqual(["begins", "ends"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits as before where no time is set, as in a benchmark", async () => {
    const { verdict, asked } = await look(
      { generate: () => wait(300_000).then(() => ({ content: "VERDICT: CORRECT" })) },
      undefined,
      false,
    );
    await vi.advanceTimersByTimeAsync(300_000);
    expect(await verdict).toMatchObject({ accept: true, verdict: "likely_correct" });
    expect(asked[0]?.signal).toBeUndefined();
  });
});

describe("a look that ends in time", () => {
  it.each([
    ["VERDICT: CORRECT", { accept: true, verdict: "likely_correct" }],
    ["VERDICT: WRONG\nFLAW: no b.js", { accept: false, refutation: "no b.js" }],
  ])("counts as before: %s", async (content, expected) => {
    const { verdict, asked } = await look({
      generate: () => wait(19_000).then(() => ({ content })),
    });
    await vi.advanceTimersByTimeAsync(19_000);
    expect(await verdict).toMatchObject(expected);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.signal?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("has more time as long as it speaks", async () => {
    const stream = async function* (): AsyncIterable<ModelStreamEvent> {
      for (const content of ["VERDICT: ", "WRONG\n", "FLAW: no b.js"]) {
        await wait(15_000);
        yield { kind: "model.stream.delta", content };
      }
    };
    const { verdict } = await look({ generate: () => Promise.reject(new Error("no")), stream });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await verdict).toMatchObject({ accept: false, refutation: "no b.js" });
  });
});

/** One turn of a chat that writes a file and answers. `looks`: what each look says, `undefined` for nothing at all. */
async function chat(looks: readonly (string | undefined)[], doesItAgain = false) {
  const write: ToolDefinition = {
    name: "write_it",
    description: "Writes a file.",
    inputSchema: { type: "object", properties: {} },
    execute: () => ({ ok: true }),
  };
  let looked = 0;
  let written = 0;
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async (request) => {
      if (request.agent.id === SKEPTIC_ID) {
        const content = looks[looked++];
        return content === undefined ? await silent() : { content };
      }
      if (request.agent.id === "chat-finding-kind") return { content: "KIND: MISSING" };
      if (request.agent.id !== "chat-probe") return { content: "{}" };
      const isSentBack = JSON.stringify(request.messages).includes("[ADVERSARIAL-VERIFY]");
      if (written > (isSentBack && doesItAgain ? 1 : 0)) return { content: "Made add.js." };
      written += 1;
      return { content: "", toolCalls: [{ id: `w${written}`, name: write.name, arguments: {} }] };
    },
  };
  const { app } = createChatOmegaRuntime({
    args: [],
    cfgArgs: [],
    provider,
    model: provider.id,
    tools: [write],
    memory: new InMemoryMemoryStore(),
    approveTool: () => ({ approved: true }),
    sandboxFactory: () => new NoopSandbox(),
    trace: new InMemoryTraceSink(),
    isTty: true,
    json: false,
    io: { env: { OMEGA_CHAT_VERIFY_RETRIES: "1" } }, // each answer is looked at
  });
  const spec = {
    id: "chat-probe",
    name: "ChatProbe",
    instructions: "Do the work.",
    model: provider.id,
    sandbox: { mode: "none" as const },
    tools: [write.name],
  };
  app.registerAgent({ spec, tools: [write] });
  const { signal } = new AbortController();
  const run = app.runtime.run(spec, { input: "make add.js" }, { signal });
  await vi.waitFor(() => expect(looked).toBe(looks.length));
  await vi.advanceTimersByTimeAsync(LOOK_MS);
  const output = await run;
  expect(output.content).toBe("Made add.js.");
  expect(looked).toBe(looks.length);
  const record = output.metadata?.["adversarialVerification"] as { readonly status?: string };
  return { status: record.status, line: formatVerificationCaveat(output) };
}

describe("a chat whose look says nothing", () => {
  it("shows its answer, calls it unverified in its record, and says nothing of a check", async () => {
    expect(await chat([undefined])).toEqual({ status: "abstained", line: undefined });
  });

  it("still says what an earlier look found in the same answer", async () => {
    const { status, line } = await chat(["VERDICT: WRONG\nFLAW: add.js is empty", undefined]);
    expect(status).toBe("refuted");
    expect(line).toBe("Still open: add.js is empty");
  });

  it("says that nobody looked at a repair", async () => {
    const { status, line } = await chat(["VERDICT: WRONG\nFLAW: add.js is empty", undefined], true);
    expect(status).toBe("abstained");
    expect(line).toMatch(/^⚠ Not verified: /u);
  });
});
