import {
  createRetryingModelProvider,
  ModelProviderHttpError,
  isRetryingModelProvider,
  type ModelProvider,
  type ModelRequest,
  withRefusedRetry,
} from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { wrapCliModelRetry } from "../backend-provider.js";
import { hearInnerWaits, sayProviderPause, tellChatOfWaits } from "./inner-waits.js";

const request = { messages: [], tools: [] } as unknown as ModelRequest;

afterEach(() => void vi.useRealTimers());

it("tells the waits of a retry below another layer, on both ways to call", async () => {
  const answers = [429, 503, 529, 0];
  let sent = 0;
  const reply = () => {
    const status = answers[sent++ % answers.length]!;
    if (status > 0) throw new ModelProviderHttpError(`Model provider m failed: ${status}`, status);
    return { content: "done" };
  };
  const own = createRetryingModelProvider(
    {
      id: "m",
      supports: ["text"],
      generate: async () => reply(),
      async *stream() {
        yield { kind: "model.stream.completed", response: reply() };
      },
    } as ModelProvider,
    withRefusedRetry({ sleep: async () => {}, ...tellChatOfWaits }),
  );
  // A layer that is no retry, as the one that counts the cost of a gateway.
  const around: ModelProvider = {
    ...own,
    generate: (each) => own.generate(each),
    stream: (each) => own.stream!(each),
  };
  const said: string[] = [];
  const chat = hearInnerWaits(around, {
    onRetry: ({ attempt, error }) => said.push(`${attempt}: ${(error as Error).message}`),
    onRetryResume: ({ attempt }) => said.push(`${attempt} goes out`),
  });
  await chat.generate(request);
  for await (const _ of chat.stream!(request)) void _;
  const one = [
    "1: Model provider m failed: 429",
    "1 goes out",
    "2: Model provider m failed: 503",
    "2 goes out",
    "3: Model provider m failed: 529",
    "3 goes out",
  ];
  expect(said).toEqual([...one, ...one]);
  await own.generate(request); // without a listener nothing is said, and nothing breaks
});

it("hears a provider that retries by itself without changing it, also one that is frozen", async () => {
  let sent = 0;
  const own = Object.freeze(
    createRetryingModelProvider(
      {
        id: "corp",
        supports: ["text"],
        generate: async () => {
          sent += 1;
          if (sent === 1) throw new ModelProviderHttpError("Model provider corp failed: 429", 429);
          return { content: "done" };
        },
      } as ModelProvider,
      withRefusedRetry({ sleep: async () => {}, ...tellChatOfWaits }),
    ),
  );
  const said: string[] = [];
  const onRetry = ({ error }: { readonly error: unknown }) => said.push((error as Error).message);
  const heard = wrapCliModelRetry(own, {}, undefined, onRetry);
  expect(await heard.generate(request)).toMatchObject({ content: "done" });
  expect({ sent, said }).toEqual({ sent: 2, said: ["Model provider corp failed: 429"] });
  expect({ id: heard.id, supports: heard.supports }).toEqual({ id: "corp", supports: ["text"] });
  expect(isRetryingModelProvider(heard)).toBe(true); // so that no other layer sends its requests again
  expect(wrapCliModelRetry(own, {})).toBe(own);
  expect(wrapCliModelRetry({ ...own, id: "echo" }, {}, undefined, onRetry).id).toBe("echo");
});

it("says one line at a time, however many calls wait, and nothing about other failures", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const said: string[] = [];
  const onRetry = sayProviderPause((text) => said.push(text));
  const wait = (error: Error, delayMs: number) =>
    onRetry({ attempt: 1, delayMs, error, request: {} as ModelRequest });
  const limit = Object.assign(new Error("429 Too Many Requests"), { status: 429 });
  wait(Object.assign(new Error("fetch failed"), { code: "ECONNRESET" }), 500);
  for (const ms of [11_400, 9_000, 12_000]) wait(limit, ms);
  await vi.waitFor(() => expect(said).toHaveLength(1));
  vi.setSystemTime(Date.now() + 11_400);
  wait(Object.assign(new Error("Overloaded"), { status: 529 }), 20_000);
  await vi.waitFor(() => expect(said).toHaveLength(2));
  expect(said).toEqual([
    "omega: The provider asks for a pause; trying again in 12 s.\n",
    "omega: The provider is overloaded; trying again in 20 s.\n",
  ]);
});
