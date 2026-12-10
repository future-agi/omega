// Options shared by the four fleet clients (OmegaRemoteModelPool, OmegaRemoteCapabilityPlane,
// OmegaRemoteCapabilityRegistry, OmegaRemoteLedger): baseUrl, fetch and token. Shown on the
// capability plane; the other three behave the same way.
import {
  OmegaRemoteCapabilityPlane,
  capabilityPlaneHandlerToFetch,
  createCapabilityPlaneHttpHandler,
  createInMemoryCapabilityPlane
} from "@omega/core";

export async function main() {
  const server = capabilityPlaneHandlerToFetch( // (1)
    createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), {
      token: "placeholder-token", tenantId: "acme", authorize: () => ({ tenantId: "acme" })
    }),
    "http://plane.local");
  const seen: string[] = [];
  const recording: typeof server = async (url, init) => { // (2)
    seen.push(`${url} auth=${init?.headers?.authorization ?? "none"}`);
    return server(url, init);
  };
  const cap = { id: "json-repair", goalId: "ingest", name: "repair", payload: "", fitness: 0.9 };

  const withToken = new OmegaRemoteCapabilityPlane({
    baseUrl: "http://plane.local/", fetch: recording, token: "placeholder-token" // (3)
  });
  const published = await withToken.publish(cap); // (4)
  const noToken = new OmegaRemoteCapabilityPlane({ baseUrl: "http://plane.local", fetch: server });
  const wrongBase = new OmegaRemoteCapabilityPlane({
    baseUrl: "http://elsewhere", fetch: server, token: "placeholder-token"
  });

  const lines = [
    ...seen,
    `publish resolved: ${JSON.stringify(published)}`,
    `with the token recalls: ${(await withToken.recall(8)).map((c) => c.id).join(", ")}`,
    `no token publish resolved: ${JSON.stringify(await noToken.publish(cap))}`, // (5)
    `no token recalls: ${(await noToken.recall(8)).length} capabilities`,
    `wrong baseUrl recalls: ${(await wrongBase.recall(8)).length} capabilities`
  ];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
