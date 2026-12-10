import { describe, expect, it } from "vitest";
import { collectModelStream, modelRouter, type ModelRequest, type ModelStreamEvent, type StreamingModelProvider } from "./index.js";

const request = { agent: { id: "a", name: "A", instructions: "x", model: "router" }, messages: [{ role: "user", content: "hi" }] } as unknown as ModelRequest;

function flaky(id: string): StreamingModelProvider {
  return {
    id,
    supports: ["text"],
    async generate() {
      throw new Error(`${id} down`);
    },
    async *stream() {
      yield { kind: "model.stream.delta", content: "partial " };
      throw new Error(`${id} dropped the connection`);
    }
  };
}

// Yields one delta, then waits for `release()` before completing, so a test can see what arrived first.
function gated(id: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider: StreamingModelProvider = {
    id,
    supports: ["text"],
    async generate() {
      return { content: "good answer" };
    },
    async *stream() {
      yield { kind: "model.stream.delta", content: "good " };
      await gate;
      yield { kind: "model.stream.delta", content: "answer" };
      yield { kind: "model.stream.completed", response: { content: "good answer" } };
    }
  };
  return { provider, release };
}

describe("modelRouter stream: streamLive", () => {
  it("live mode yields a route's first delta before the route finishes", async () => {
    const { provider, release } = gated("slow");
    const router = modelRouter({ providers: [provider], streamLive: true });
    const iterator = router.stream!(request)[Symbol.asyncIterator]();
    const seen: ModelStreamEvent[] = [];
    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      seen.push(next.value);
      if (next.value.kind === "model.stream.delta") break;
    }
    expect(seen.at(-1)).toMatchObject({ kind: "model.stream.delta", content: "good ", metadata: { providerId: "slow", routed: true } });
    release();
    while (!(await iterator.next()).done) {
      // drain
    }
  });

  it("a failed route's partial stream is retracted before the next route, and collection keeps only the answer", async () => {
    const { provider, release } = gated("backup");
    release();
    const router = modelRouter({ providers: [flaky("primary"), provider], streamLive: true });
    const events: ModelStreamEvent[] = [];
    const response = await collectModelStream(router.stream!(request), { onEvent: (event) => void events.push(event) });
    expect(response.content).toBe("good answer");
    const kinds = events.map((event) => `${event.kind}:${String(event.metadata?.providerId ?? "")}`);
    expect(kinds).toEqual([
      "model.stream.started:primary",
      "model.stream.delta:primary",
      "model.stream.retracted:primary",
      "model.stream.started:backup",
      "model.stream.delta:backup",
      "model.stream.delta:backup",
      "model.stream.completed:backup"
    ]);
    expect(events[2]?.metadata?.reason).toContain("primary dropped the connection");
  });

  it("the default stays buffered: a failed route's partial text never reaches the consumer", async () => {
    const { provider, release } = gated("backup");
    release();
    const router = modelRouter({ providers: [flaky("primary"), provider] });
    const events: ModelStreamEvent[] = [];
    const response = await collectModelStream(router.stream!(request), { onEvent: (event) => void events.push(event) });
    expect(response.content).toBe("good answer");
    expect(events.some((event) => event.metadata?.providerId === "primary")).toBe(false);
  });

  it("a route that reports a failure event without throwing still fails in live mode, as it does buffered", async () => {
    // The stream yields a failure event and then ends normally: no fallback runs, and the failure must
    // reach the consumer instead of the partial text being returned as the answer.
    const reportsFailure: StreamingModelProvider = {
      id: "reports-failure",
      supports: ["text"],
      async generate() {
        return { content: "unused" };
      },
      async *stream() {
        yield { kind: "model.stream.delta", content: "partial " };
        yield { kind: "model.stream.failed", error: "upstream said incomplete" };
      }
    };
    for (const streamLive of [false, true]) {
      const router = modelRouter({ providers: [reportsFailure], streamLive });
      await expect(collectModelStream(router.stream!(request))).rejects.toThrow("upstream said incomplete");
    }
  });

  it("a retracted event resets what collectModelStream has gathered", async () => {
    const response = await collectModelStream([
      { kind: "model.stream.delta", content: "draft" },
      { kind: "model.stream.failed", error: "dropped" },
      { kind: "model.stream.retracted" },
      { kind: "model.stream.delta", content: "final" }
    ]);
    expect(response.content).toBe("final");
  });
});
