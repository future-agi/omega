/** One number over two vendors, when one of them (the gateway) has a retry of its own. */
import {
  chatCompletionsModel,
  createRetryingModelProvider,
  type ModelProvider,
  type ModelRequest,
  namedModelRetries,
} from "@omega/core";
import { expect, it } from "vitest";
import { reportSends } from "../model-sends.js";
import { createTypedRetryCount, type TypedRetryCount } from "./typed-retry-count.js";

const request = { messages: [{ role: "user", content: "hi" }] } as unknown as ModelRequest;
const always503 = (sent: () => void): ModelProvider =>
  chatCompletionsModel({
    baseUrl: "http://127.0.0.1:9/v1",
    model: "m",
    retry: false,
    fetch: async () => {
      sent();
      return new Response("{}", { status: 503 });
    },
  });
const retrying = (provider: ModelProvider, most: number): ModelProvider =>
  createRetryingModelProvider(provider, {
    ...namedModelRetries(most),
    isAdditionalReplaySafe: () => true,
    sleep: async () => {},
  });

/** Two vendors that always fail, each as the chat holds it, and how often each was asked. */
function vendors(most: number, ownRetry: { first: boolean; second: boolean }) {
  const asked = { first: 0, second: 0 };
  const count = createTypedRetryCount({
    most: () => most,
    isForeground: () => true,
    keepsLast: () => false,
  });
  const build = (name: "first" | "second") => {
    const leaf = always503(() => void (asked[name] += 1));
    const given = ownRetry[name] ? retrying(leaf, most) : leaf;
    const fresh: ModelProvider = {
      id: given.id,
      supports: given.supports,
      generate: (call) => given.generate(call),
      stream: (call) => given.stream!(call),
    };
    count.count(fresh, ownRetry[name]);
    return retrying(fresh, most);
  };
  return { asked, count, first: build("first"), second: build("second") };
}
async function pass(count: TypedRetryCount, provider: ModelProvider): Promise<void> {
  count.beginPass();
  await expect(
    (async () => {
      for await (const event of provider.stream!(request)) void event;
    })(),
  ).rejects.toThrow();
}

it("uses the number up at a first vendor with a retry of its own", async () => {
  const { asked, count, first } = vendors(2, { first: true, second: false });
  await pass(count, first);
  expect(asked.first).toBe(3);
  expect(count.left()).toBe(0);
});

it("leaves a second vendor with a retry of its own only the rest", async () => {
  const { asked, count, second } = vendors(3, { first: false, second: true });
  // The first vendor took two of the four requests, and the chat goes on with the second.
  const taken: ModelProvider = {
    id: "x",
    supports: ["text"],
    generate: async () => {
      throw new Error("busy");
    },
  };
  count.count(taken, false);
  count.beginPass();
  await expect(taken.generate(request)).rejects.toThrow("busy");
  await expect(taken.generate(request)).rejects.toThrow("busy");
  expect(count.left()).toBe(2);
  count.goOn();
  await pass(count, second);
  expect(asked.second).toBe(2);
  expect(count.left()).toBe(0);
});

it("counts what a vendor with a retry of its own reports, and leaves the rest", async () => {
  // Its own retry gives up after one resend, although three more requests are allowed.
  const count = createTypedRetryCount({
    most: () => 4,
    isForeground: () => true,
    keepsLast: () => false,
  });
  let asked = 0;
  const leaf = chatCompletionsModel({
    baseUrl: "http://127.0.0.1:9/v1",
    model: "m",
    retry: false,
    fetch: reportSends(async () => {
      asked += 1;
      return new Response("{}", { status: 503 });
    }),
  });
  const own = retrying(leaf, 1);
  const { id, supports } = own;
  const fresh: ModelProvider = {
    id,
    supports,
    generate: (call) => own.generate(call),
    stream: (call) => own.stream!(call),
  };
  count.count(fresh, true);
  count.beginCall();
  await pass(count, fresh);
  expect(asked).toBe(2);
  expect(count.left()).toBe(3);
  count.goOn();
  count.beginPass();
  await expect(fresh.generate(request)).rejects.toThrow();
  expect(asked).toBe(3);
  expect(count.left()).toBe(2);
});

it("gives a request back when a vendor refuses the key, once for each vendor and call", async () => {
  const { count } = vendors(1, { first: false, second: false });
  const refusing = (id: string, status: number, message = "no"): ModelProvider => {
    const provider: ModelProvider = {
      id,
      supports: ["text"],
      generate: async () => {
        throw Object.assign(new Error(message), { status });
      },
    };
    count.count(provider, false);
    return provider;
  };
  const left = async (provider: ModelProvider): Promise<readonly number[]> => {
    await expect(provider.generate(request)).rejects.toThrow();
    return [count.left(), count.leftForOther()];
  };
  count.beginCall();
  const second = refusing("second", 401);
  expect(await left(second)).toEqual([2, 1]);
  expect(await left(second)).toEqual([1, 0]);
  expect(await left(refusing("first", 503))).toEqual([0, 0]);
  count.beginCall();
  expect(await left(second)).toEqual([2, 1]);
  expect(await left(refusing("third", 403))).toEqual([1, 0]);
  count.beginCall();
  expect(await left(refusing("third", 400, "API key not valid."))).toEqual([2, 1]);
  const none = vendors(0, { first: false, second: false });
  none.count.count(second, false);
  await expect(second.generate(request)).rejects.toThrow();
  expect(none.count.left()).toBe(0);
});

it("starts again for a new call, also when the last one was to go on", async () => {
  const { asked, count, first } = vendors(1, { first: false, second: false });
  await pass(count, first);
  expect(count.left()).toBe(0);
  count.goOn();
  count.beginCall();
  await pass(count, first);
  expect(asked.first).toBe(4);
});
