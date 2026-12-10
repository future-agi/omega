import { describe, expect, it } from "vitest";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { isOneKeyReplayForbidden, withOneKeyGatewayEvidence, type OneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";
import { OneKeyGatewayRefusalError } from "./one-key-gateway.js";
import { promptTemplate } from "./prompt-templates.js";
import {
  modelRunnable, parserRunnable, promptRunnable, runnableBranch, runnableLambda, runnableParallel, runnablePassthrough, type Runnable
} from "./runnables.js";
import type { ModelProvider, ModelProviderBillingSource, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

// Plain-step retries and fallbacks stop at the same one-key replay, resend and failover refusals as the
// model wrappers, so a dispatched or final gateway failure is not billed again.

type Mode = "invoke" | "stream";
const MODES: readonly Mode[] = ["invoke", "stream"];
const OK: ModelResponse = { content: "ok" };
const noSleep = () => Promise.resolve();

/** How a failing provider fails: a thrown error, or (stream only) a failed event, with or without evidence. */
type Failure = { readonly error: unknown; readonly asEvent?: OneKeyGatewayEvidence | "plain" };

/** A counting fake provider. Each call fails with the next scripted failure, then answers OK. */
function counting(id: string, failures: readonly Failure[], billingSource?: ModelProviderBillingSource) {
  const calls = { generate: 0, stream: 0 };
  let next = 0;
  const take = (): Failure | undefined => failures[next++];
  const provider: ModelProvider = {
    id, supports: ["text"],
    ...(billingSource === undefined ? {} : { billingSource }),
    async generate(_request: ModelRequest) {
      calls.generate += 1;
      const failure = take();
      if (failure !== undefined) throw failure.error;
      return OK;
    },
    async *stream(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      calls.stream += 1;
      const failure = take();
      // The request is on the wire: the stream started, then fails before its first delta.
      yield { kind: "model.stream.started" };
      if (failure !== undefined) {
        if (failure.asEvent !== undefined) {
          const event = { kind: "model.stream.failed" as const, error: "gateway failed" };
          yield failure.asEvent === "plain" ? event : withOneKeyGatewayEvidence(event, failure.asEvent);
          return;
        }
        throw failure.error;
      }
      yield { kind: "model.stream.delta", content: "ok" };
      yield { kind: "model.stream.completed", response: OK };
    }
  };
  return { provider, calls, sends: () => calls.generate + calls.stream };
}

function chainOf(provider: ModelProvider): Runnable<{ topic: string }, ModelResponse> {
  return promptRunnable(promptTemplate("Explain {topic}.")).pipe(modelRunnable(provider)) as Runnable<{ topic: string }, ModelResponse>;
}

async function run(runnable: Runnable<{ topic: string }, ModelResponse>, mode: Mode): Promise<unknown> {
  if (mode === "invoke") return runnable.invoke({ topic: "x" });
  const out: ModelResponse[] = [];
  for await (const chunk of runnable.stream({ topic: "x" })) out.push(chunk);
  return out;
}

async function settle(promise: Promise<unknown>): Promise<{ readonly error: unknown } | { readonly value: unknown }> {
  try { return { value: await promise }; } catch (error) { return { error }; }
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try { await promise; } catch (error) { return error; }
  throw new Error("expected a rejection");
}

const dispatchedError = (dispatched: OneKeyGatewayEvidence["dispatched"]) =>
  withOneKeyGatewayEvidence(new ModelProviderHttpError("gateway failed", 502), { dispatched });

function velocity(retry: "retry-after" | "no-retry" = "retry-after"): OneKeyGatewayRefusalError {
  return new OneKeyGatewayRefusalError({
    providerId: "a", status: 429, gatewayCode: "managed_spend_velocity", code: "ONE_KEY_GATEWAY_REFUSED", retry,
    retryAfterMs: 1000, gatewayEvidence: { dispatched: false }
  });
}

function budgetExceeded(): OneKeyGatewayRefusalError {
  return new OneKeyGatewayRefusalError({
    providerId: "a", status: 429, gatewayCode: "budget_exceeded", code: "ONE_KEY_GATEWAY_REFUSED", retry: "no-retry",
    gatewayEvidence: { dispatched: false }
  });
}

describe("withRetry on a plain step stops at one-key replay refusals", () => {
  const refused: ReadonlyArray<readonly [string, () => unknown]> = [
    ["a dispatched one-key failure", () => dispatchedError(true)],
    ["a one-key failure whose dispatch state is unknown", () => dispatchedError("unknown")],
    ["a final one-key failure", () => withOneKeyGatewayEvidence(new ModelProviderHttpError("gateway failed", 503), { dispatched: false, final: true })],
    ["a dispatched one-key failure behind a cause", () => new Error("step failed", { cause: dispatchedError(true) })]
  ];
  for (const mode of MODES) for (const [name, make] of refused) {
    it(`${mode}: ${name} through prompt.pipe(modelRunnable(p)).withRetry({ maxAttempts: 3 }) sends once`, async () => {
      const error = make();
      const fake = counting("p", [{ error }, { error }, { error }]);
      const result = await caught(run(chainOf(fake.provider).withRetry({ maxAttempts: 3, sleep: noSleep }), mode));
      expect(result).toBe(error);
      expect(fake.sends()).toBe(1);
    });
  }

  for (const dispatched of [true, "unknown"] as const) {
    it(`stream: a failed event with ${String(dispatched)} dispatch evidence before the first delta sends once`, async () => {
      const fake = counting("p", [0, 1, 2].map(() => ({ error: undefined, asEvent: { dispatched } })));
      const result = await caught(run(chainOf(fake.provider).withRetry({ maxAttempts: 3, sleep: noSleep }), "stream"));
      expect(fake.calls.stream).toBe(1);
      expect(isOneKeyReplayForbidden(result)).toBe(true);
    });
  }

  for (const mode of MODES) {
    it(`${mode}: a dispatched one-key failure on a later attempt stops the retries there`, async () => {
      const error = dispatchedError(true);
      const fake = counting("p", [{ error: new Error("plain failure") }, { error }, { error: new Error("plain failure") }]);
      expect(await caught(run(chainOf(fake.provider).withRetry({ maxAttempts: 3, sleep: noSleep }), mode))).toBe(error);
      expect(fake.sends()).toBe(2);
    });
  }

  for (const mode of MODES) {
    it(`${mode}: a shouldRetry that returns true cannot override the one-key checks`, async () => {
      const error = dispatchedError(true);
      let asked = 0;
      const fake = counting("p", [{ error }, { error }, { error }]);
      const retrying = chainOf(fake.provider).withRetry({ maxAttempts: 3, sleep: noSleep, shouldRetry: () => { asked += 1; return true; } });
      expect(await caught(run(retrying, mode))).toBe(error);
      expect(fake.sends()).toBe(1);
      expect(asked).toBe(0);
    });
  }
});

describe("withFallbacks on a plain step stops at one-key failover refusals", () => {
  const forbidden: ReadonlyArray<readonly [string, () => unknown, ModelProviderBillingSource | undefined, ModelProviderBillingSource | undefined]> = [
    ["a managed_spend_velocity refusal to a caller-billed step", () => velocity(), "managed", "caller"],
    ["a managed_spend_velocity refusal to a step of unknown billing", () => velocity(), "managed", undefined],
    ["a managed_spend_velocity refusal from a caller-billed step to a managed one", () => velocity(), "caller", "managed"],
    ["a managed_spend_velocity refusal from a step of unknown billing to a managed one", () => velocity(), undefined, "managed"],
    ["a no-retry managed_spend_velocity refusal, managed to managed", () => velocity("no-retry"), "managed", "managed"],
    ["a no-retry budget_exceeded refusal", () => budgetExceeded(), "managed", "managed"],
    ["a dispatched one-key failure", () => dispatchedError(true), "managed", "managed"],
    ["a one-key failure whose dispatch state is unknown", () => dispatchedError("unknown"), "managed", "managed"]
  ];
  for (const mode of MODES) for (const [name, make, from, to] of forbidden) {
    it(`${mode}: chain.withFallbacks([other]) does not run other after ${name}`, async () => {
      const error = make();
      const primary = counting("a", [{ error }], from);
      const other = counting("b", [], to);
      const result = await settle(run(chainOf(primary.provider).withFallbacks([chainOf(other.provider)]), mode));
      expect(other.sends()).toBe(0);
      expect(primary.sends()).toBe(1);
      expect(result).toEqual({ error });
    });
  }

  for (const mode of MODES) {
    it(`${mode}: an earlier spend refusal still blocks a later caller-billed fallback after a plain failure in between`, async () => {
      const refusal = velocity();
      const a = counting("a", [{ error: refusal }], "managed");
      const b = counting("b", [{ error: new Error("plain failure") }], "managed");
      const c = counting("c", [], "caller");
      const result = await settle(run(chainOf(a.provider).withFallbacks([chainOf(b.provider), chainOf(c.provider)]), mode));
      expect(c.sends()).toBe(0);
      expect(b.sends()).toBe(1);
      expect(result).toEqual({ error: refusal });
    });

    it(`${mode}: an earlier spend refusal blocks a caller-billed fallback behind a nested withFallbacks`, async () => {
      const refusal = velocity();
      const a = counting("a", [{ error: refusal }], "managed");
      const b = counting("b", [{ error: new Error("plain failure") }], "managed");
      const c = counting("c", [], "caller");
      const nested = chainOf(a.provider).withFallbacks([chainOf(b.provider)]).withFallbacks([chainOf(c.provider)]);
      const result = await settle(run(nested, mode));
      expect(c.sends()).toBe(0);
      expect(b.sends()).toBe(1);
      expect(result).toEqual({ error: refusal });
    });

    it(`${mode}: an earlier retry-after spend refusal still lets a later managed fallback run`, async () => {
      const a = counting("a", [{ error: velocity() }], "managed");
      const b = counting("b", [{ error: new Error("plain failure") }], "managed");
      const c = counting("c", [], "managed");
      await run(chainOf(a.provider).withFallbacks([chainOf(b.provider), chainOf(c.provider)]), mode);
      expect(c.sends()).toBe(1);
    });

    it(`${mode}: a spend refusal does not fall back into a chain that holds a managed and a caller-billed model`, async () => {
      const refusal = velocity();
      const a = counting("a", [{ error: refusal }], "managed");
      const m = counting("m", [], "managed");
      const c = counting("c", [], "caller");
      const mixed = chainOf(m.provider).pipe(runnableLambda((r: ModelResponse) => String(r.content))).pipe(modelRunnable(c.provider));
      const result = await settle(run(chainOf(a.provider).withFallbacks([mixed]), mode));
      expect(m.sends() + c.sends()).toBe(0);
      expect(result).toEqual({ error: refusal });
    });

    const opaque: ReadonlyArray<readonly [string, (provider: ModelProvider) => Runnable<ModelResponse, ModelResponse>]> = [
      ["a function step", (provider) => runnableLambda(async () => provider.generate({ agent: { id: "x", name: "x", instructions: "", model: "x" }, messages: [], tools: [], modalities: ["text"] }))],
      ["a nested withFallbacks", (provider) => runnableLambda((r: ModelResponse) => String(r.content)).pipe(modelRunnable(counting("bad", [{ error: new Error("plain failure") }], "managed").provider).withFallbacks([modelRunnable(provider)]))],
      ["a runnableBranch", (provider) => runnableBranch<ModelResponse, ModelResponse>([() => true, runnableLambda((r: ModelResponse) => String(r.content)).pipe(modelRunnable(provider))], (r) => r)],
      ["a runnableParallel", (provider) => runnableParallel({ answer: runnableLambda((r: ModelResponse) => String(r.content)).pipe(modelRunnable(provider)) }).pipe((out) => out.answer)]
    ];
    for (const [name, wrap] of opaque) {
      it(`${mode}: a spend refusal does not fall back past ${name} that could run a caller-billed model`, async () => {
        const refusal = velocity();
        const a = counting("a", [{ error: refusal }], "managed");
        const m = counting("m", [], "managed");
        const c = counting("c", [], "caller");
        const fallback = chainOf(m.provider).pipe(wrap(c.provider));
        const result = await settle(run(chainOf(a.provider).withFallbacks([fallback]), mode));
        expect(m.sends() + c.sends()).toBe(0);
        expect(result).toEqual({ error: refusal });
      });
    }

    const transparent: ReadonlyArray<readonly [string, (provider: ModelProvider) => Runnable<{ topic: string }, ModelResponse>]> = [
      ["ending in a parser", (provider) => chainOf(provider).pipe(parserRunnable()) as unknown as Runnable<{ topic: string }, ModelResponse>],
      ["starting with a passthrough", (provider) => runnablePassthrough<{ topic: string }>().pipe(chainOf(provider))],
      ["wrapped in withRetry", (provider) => chainOf(provider).withRetry({ maxAttempts: 1 })]
    ];
    for (const [name, shape] of transparent) {
      it(`${mode}: a retry-after spend refusal still falls back managed to managed with both chains ${name}`, async () => {
        const a = counting("a", [{ error: velocity() }], "managed");
        const b = counting("b", [], "managed");
        await run(shape(a.provider).withFallbacks([shape(b.provider)]), mode);
        expect(a.sends()).toBe(1);
        expect(b.sends()).toBe(1);
      });
    }

    it(`${mode}: a retry-after spend refusal may still fall back managed to managed`, async () => {
      const a = counting("a", [{ error: velocity() }], "managed");
      const b = counting("b", [], "managed");
      await run(chainOf(a.provider).withFallbacks([chainOf(b.provider)]), mode);
      expect(b.sends()).toBe(1);
    });
  }
});

describe("plain errors keep today's retry and fallback", () => {
  for (const mode of MODES) {
    it(`${mode}: a plain error is retried up to maxAttempts`, async () => {
      const error = new Error("plain failure");
      const fake = counting("p", [{ error }, { error }, { error }]);
      expect(await caught(run(chainOf(fake.provider).withRetry({ maxAttempts: 3, sleep: noSleep }), mode))).toBe(error);
      expect(fake.sends()).toBe(3);
    });

    it(`${mode}: a plain error is retried until it succeeds`, async () => {
      const fake = counting("p", [{ error: new Error("plain failure") }]);
      await run(chainOf(fake.provider).withRetry({ maxAttempts: 3, sleep: noSleep }), mode);
      expect(fake.sends()).toBe(2);
    });

    it(`${mode}: a one-key failure that was not dispatched is retried`, async () => {
      const error = dispatchedError(false);
      const fake = counting("p", [{ error }]);
      await run(chainOf(fake.provider).withRetry({ maxAttempts: 3, sleep: noSleep }), mode);
      expect(fake.sends()).toBe(2);
    });

    it(`${mode}: a retry-after spend refusal is still retried on the same step`, async () => {
      const fake = counting("p", [{ error: velocity() }], "managed");
      await run(chainOf(fake.provider).withRetry({ maxAttempts: 3, sleep: noSleep }), mode);
      expect(fake.sends()).toBe(2);
    });

    it(`${mode}: a one-key failure that was not dispatched still falls back when billing is unknown`, async () => {
      const a = counting("a", [{ error: dispatchedError(false) }]);
      const b = counting("b", []);
      await run(chainOf(a.provider).withFallbacks([chainOf(b.provider)]), mode);
      expect(b.sends()).toBe(1);
    });

    it(`${mode}: shouldRetry still narrows retries of a plain error`, async () => {
      const error = new Error("plain failure");
      const fake = counting("p", [{ error }, { error }, { error }]);
      expect(await caught(run(chainOf(fake.provider).withRetry({ maxAttempts: 3, sleep: noSleep, shouldRetry: () => false }), mode))).toBe(error);
      expect(fake.sends()).toBe(1);
    });

    it(`${mode}: a plain error falls back`, async () => {
      const a = counting("a", [{ error: new Error("plain failure") }]);
      const b = counting("b", []);
      await run(chainOf(a.provider).withFallbacks([chainOf(b.provider)]), mode);
      expect(a.sends()).toBe(1);
      expect(b.sends()).toBe(1);
    });

    if (mode === "stream") {
      for (const asEvent of ["plain", { dispatched: false }] as const) {
        it(`stream: a failed event with ${asEvent === "plain" ? "no" : "not-dispatched"} evidence is still retried and still falls back`, async () => {
          const fake = counting("p", [0, 1, 2].map(() => ({ error: undefined, asEvent })));
          await caught(run(chainOf(fake.provider).withRetry({ maxAttempts: 3, sleep: noSleep }), "stream"));
          expect(fake.calls.stream).toBe(3);
          const a = counting("a", [{ error: undefined, asEvent }]);
          const b = counting("b", []);
          await run(chainOf(a.provider).withFallbacks([chainOf(b.provider)]), "stream");
          expect(b.sends()).toBe(1);
        });
      }
    }

    it(`${mode}: an error whose errors list is too large for the one-key checks to read counts as unknown and is not sent again`, async () => {
      const error = new AggregateError(Array.from({ length: 33 }, (_, i) => new Error(`plain failure ${i}`)), "many failures");
      const fake = counting("p", [{ error }, { error }, { error }]);
      expect(await caught(run(chainOf(fake.provider).withRetry({ maxAttempts: 3, sleep: noSleep }), mode))).toBe(error);
      expect(fake.sends()).toBe(1);
    });

    it(`${mode}: every step failing with plain errors still throws an AggregateError of all of them`, async () => {
      const first = new Error("first"); const second = new Error("second");
      const a = counting("a", [{ error: first }]);
      const b = counting("b", [{ error: second }]);
      const result = await caught(run(chainOf(a.provider).withFallbacks([chainOf(b.provider)]), mode));
      expect(result).toBeInstanceOf(AggregateError);
      expect((result as AggregateError).errors).toEqual([first, second]);
    });
  }
});
