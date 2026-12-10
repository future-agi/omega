import { describe, expect, it } from "vitest";

import { createVertexVeoProvider } from "./vertex-veo.js";

function res(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body, text: async () => JSON.stringify(body) } as unknown as Response;
}

const SA = { client_email: "x@y.iam.gserviceaccount.com", private_key: "k" };

describe("createVertexVeoProvider", () => {
  it("starts a long-running job, polls until done, and returns the inline mp4 bytes", async () => {
    const b64 = Buffer.from("MP4-BYTES").toString("base64");
    const calls: string[] = [];
    let poll = 0;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push(String(url));
      if (String(url).endsWith(":predictLongRunning")) {
        const body = JSON.parse(String(init.body));
        // duration 5 is not a supported Veo length — the adapter must snap it to a valid one.
        expect([4, 6, 8]).toContain(body.parameters.durationSeconds);
        expect(body.instances[0].prompt).toBe("an ocean");
        return res({ name: "projects/p/operations/op-1" });
      }
      // fetchPredictOperation: not done the first time, done the second (proves the poll loop).
      poll += 1;
      return poll < 2 ? res({ done: false }) : res({ done: true, response: { videos: [{ bytesBase64Encoded: b64, mimeType: "video/mp4" }] } });
    }) as unknown as typeof fetch;

    const provider = createVertexVeoProvider({
      serviceAccount: SA, project: "p", location: "us-central1", model: "veo-3.0-fast-generate-001",
      tokenSource: async () => "tok", fetch: fetchImpl, sleep: async () => undefined, pollIntervalMs: 1
    });
    const media = await provider.generateVideo("an ocean", { durationSeconds: 5, aspectRatio: "16:9" });
    expect(Buffer.from(media.bytes).toString()).toBe("MP4-BYTES");
    expect(media.mime).toBe("video/mp4");
    expect(calls.filter((c) => c.endsWith(":fetchPredictOperation")).length).toBe(2); // polled twice
    expect(provider.id).toBe("vertex-veo:veo-3.0-fast-generate-001");
  });

  it("surfaces an operation error (does not hang or return a fake clip)", async () => {
    const fetchImpl = (async (url: string) =>
      String(url).endsWith(":predictLongRunning")
        ? res({ name: "op-1" })
        : res({ done: true, error: { message: "Unsupported output video duration" } })) as unknown as typeof fetch;
    const provider = createVertexVeoProvider({
      serviceAccount: SA, project: "p", location: "us-central1", model: "veo-3.0-fast-generate-001",
      tokenSource: async () => "tok", fetch: fetchImpl, sleep: async () => undefined
    });
    await expect(provider.generateVideo("x")).rejects.toThrow(/operation failed: Unsupported/);
  });

  it("throws (degradable) when the start call is denied — a no-access project", async () => {
    const fetchImpl = (async () => res({ error: { message: "does not have access" } }, false, 404)) as unknown as typeof fetch;
    const provider = createVertexVeoProvider({
      serviceAccount: SA, project: "p", location: "us-central1", model: "veo-3.0-fast-generate-001",
      tokenSource: async () => "tok", fetch: fetchImpl, sleep: async () => undefined
    });
    await expect(provider.generateVideo("x")).rejects.toThrow(/predictLongRunning failed: 404/);
  });
});
