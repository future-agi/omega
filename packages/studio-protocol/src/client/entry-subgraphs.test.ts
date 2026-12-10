// Browser-safe SDK transport contract for entrySubgraphs; no network, workflow or provider.
import { expect, it } from "vitest";
import { StudioClient, StudioClientError } from "./client.js";

function clientWith(urls: string[]): StudioClient {
  return new StudioClient({ baseUrl: "http://127.0.0.1:4190", token: "synthetic-subgraphs-token-0000000000000000000000", fetch: async (input) => {
    urls.push(String(input));
    return Response.json([]);
  } });
}

it("sends a boolean recurse and an encoded namespace", async () => {
  const urls: string[] = [];
  const client = clientWith(urls);
  await client.entrySubgraphs("entry/one");
  await client.entrySubgraphs("entry/one", { recurse: true });
  await client.entrySubgraphs("entry/one", { namespace: "a:b/c", recurse: false });
  const base = "http://127.0.0.1:4190/studio/v1/entries/entry%2Fone/subgraphs";
  expect(urls).toEqual([base, `${base}?recurse=true`, `${base}/a%3Ab%2Fc?recurse=false`]);
});

it("refuses a non-boolean recurse locally, before any request", async () => {
  const urls: string[] = [];
  const client = clientWith(urls);
  for (const recurse of ["yes", 1, null, "true"]) {
    await expect(client.entrySubgraphs("entry", { recurse: recurse as unknown as boolean })).rejects.toBeInstanceOf(StudioClientError);
    await expect(client.entrySubgraphs("entry", { recurse: recurse as unknown as boolean })).rejects.toMatchObject({ status: 400, code: "invalid_request" });
  }
  expect(urls).toEqual([]);
});

it("SUBGRAPHS-CLIENT-RECURSE-FIELD: the local refusal names the field, as the server's 400 does, for every non-boolean own recurse", async () => {
  const urls: string[] = [];
  const client = clientWith(urls);
  for (const recurse of [undefined as unknown, 0, {}, [], "", "false"]) {
    if (recurse === undefined) { await client.entrySubgraphs("entry", { recurse: undefined }); continue; }
    await expect(client.entrySubgraphs("entry", { recurse: recurse as boolean })).rejects.toMatchObject({ status: 400, code: "invalid_request", details: { field: "recurse" } });
  }
  // An inherited recurse is not read.
  await client.entrySubgraphs("entry", Object.create({ recurse: "yes" }) as { recurse?: boolean });
  expect(urls).toEqual(["http://127.0.0.1:4190/studio/v1/entries/entry/subgraphs", "http://127.0.0.1:4190/studio/v1/entries/entry/subgraphs"]);
});

it("SUBGRAPHS-CLIENT-NAMESPACE-LOCAL: an own namespace that is not a non-empty string is refused before any request", async () => {
  const urls: string[] = [];
  const client = clientWith(urls);
  for (const namespace of ["", null, 3, {}]) {
    await expect(client.entrySubgraphs("entry", { namespace: namespace as unknown as string })).rejects.toMatchObject({ status: 400, code: "invalid_request", details: { field: "namespace" } });
  }
  await client.entrySubgraphs("entry", { namespace: undefined });
  expect(urls).toEqual(["http://127.0.0.1:4190/studio/v1/entries/entry/subgraphs"]);
});
