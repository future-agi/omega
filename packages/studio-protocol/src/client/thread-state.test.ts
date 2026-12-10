// Browser-safe SDK transport contract; no network, workflow or provider.
import { expect, it } from "vitest";
import { StudioClient } from "./client.js";

it("preserves the default thread-state URL and encodes an optional exact checkpoint id", async () => {
  const seen: Array<{ url: string; authorization: string | null }> = [];
  const body = { threadId: "thread / one", runId: null, state: null };
  const client = new StudioClient({
    baseUrl: "http://127.0.0.1:4190", token: "synthetic-checkpoint-state-token-000000000000000",
    fetch: async (input, init) => {
      seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
      return Response.json(body);
    }
  });
  expect(await client.threadState(body.threadId)).toEqual(body);
  expect(await client.threadState(body.threadId, {})).toEqual(body);
  const checkpointId = "cp /?&=+# %雪";
  expect(await client.threadState(body.threadId, { checkpointId })).toEqual(body);
  const base = "http://127.0.0.1:4190/studio/v1/threads/thread%20%2F%20one/state";
  expect(seen.map((request) => request.url)).toEqual([base, base, `${base}?checkpointId=${encodeURIComponent(checkpointId)}`]);
  expect(new URL(seen[2]!.url).searchParams.getAll("checkpointId")).toEqual([checkpointId]);
  expect(seen.every((request) => request.authorization === "Bearer synthetic-checkpoint-state-token-000000000000000")).toBe(true);
});

it("sends blank checkpoint ids to the server instead of silently choosing latest state", async () => {
  const urls: string[] = [];
  const client = new StudioClient({ baseUrl: "http://127.0.0.1:4190", token: "synthetic-checkpoint-state-token-000000000000000", fetch: async (input) => {
    urls.push(String(input));
    return Response.json({ error: { code: "invalid_request", message: "blank checkpointId", details: { field: "checkpointId" } } }, { status: 400 });
  } });
  await expect(client.threadState("thread", { checkpointId: "" })).rejects.toMatchObject({ status: 400, code: "invalid_request", details: { field: "checkpointId" } });
  expect(urls).toEqual(["http://127.0.0.1:4190/studio/v1/threads/thread/state?checkpointId="]);
});
