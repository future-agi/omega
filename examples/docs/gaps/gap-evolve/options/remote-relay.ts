// A relay: a capability plane handler whose plane is the stock client of another server, its upstream. When the
// upstream does not take a publish, the relay answers 502 with the upstream's status and error code, and the relay's
// own client rejects with a RemoteCapabilityError instead of resolving the id it sent. The registry relays the same way.
import {
  OmegaRemoteCapabilityPlane,
  RemoteCapabilityError,
  capabilityPlaneHandlerToFetch,
  createCapabilityPlaneHttpHandler,
  createInMemoryCapabilityPlane
} from "@omega/core";

export async function main() {
  const canonical = createInMemoryCapabilityPlane();
  const upstream = createCapabilityPlaneHttpHandler(canonical, { // (1)
    tenantId: "acme",
    authorize: (req) => {
      const headers: Readonly<Record<string, string>> = req.headers ?? {};
      const relay = Object.hasOwn(headers, "authorization") && headers["authorization"] === "Bearer relay-token";
      return relay ? { principal: "ingest", tenantId: "acme" } : false;
    }
  });
  const heard: string[] = [];
  const relayPlane = new OmegaRemoteCapabilityPlane({ // (2)
    baseUrl: "http://upstream.local",
    fetch: capabilityPlaneHandlerToFetch(upstream, "http://upstream.local"),
    token: "relay-token",
    onError: (failure) => heard.push(`relay onError: ${failure.message}`)
  });
  const relay = createCapabilityPlaneHttpHandler(relayPlane, {
    token: "team-token", tenantId: "acme", authorize: () => ({ tenantId: "acme" })
  });
  const client = new OmegaRemoteCapabilityPlane({
    baseUrl: "http://relay.local",
    fetch: capabilityPlaneHandlerToFetch(relay, "http://relay.local"),
    token: "team-token"
  });
  const tool = { id: "c-1", goalId: "ingest", name: "json-repair", payload: "repair.mjs", fitness: 0.9 };

  const lines = [`published: ${JSON.stringify(await client.publish(tool))}`]; // (3)
  const reply = await relay({
    method: "POST",
    path: "/capability-plane/publish",
    body: { capability: { ...tool, goalId: "billing" } },
    headers: { authorization: "Bearer team-token" }
  });
  lines.push(`relay answered: ${reply.status} ${JSON.stringify(reply.body)}`); // (4)
  try {
    await client.publish({ ...tool, id: "billing/c-2" });
  } catch (error) {
    if (!(error instanceof RemoteCapabilityError)) throw error;
    lines.push(`client rejected: ${error.upstreamStatus} ${error.upstreamError}: ${error.message}`); // (5)
  }
  lines.push(...heard); // (6)
  lines.push(`upstream holds: ${canonical.all().map((c) => c.id).join(", ")}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
