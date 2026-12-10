// The caller checks of the four fleet request handlers (createModelPoolHttpHandler,
// createCapabilityPlaneHttpHandler, createCapabilityRegistryHttpHandler, createLedgerHttpHandler).
// Each refuses to start without one. Shown on the ledger and the registry, called in-process.
import {
  createCapabilityRegistryHttpHandler,
  createInMemoryCapabilityRegistry,
  createLedgerHttpHandler,
  createSelfImprovementLedger
} from "@omega/core";

const token = "placeholder-fleet-token";
const bearer = { authorization: `Bearer ${token}` };

export async function main() {
  const lines: string[] = [];
  try {
    createLedgerHttpHandler(createSelfImprovementLedger()); // (1)
  } catch (error) {
    lines.push(`no check: ${(error as Error).message.split(". ")[0]}`);
  }

  const ledger = createLedgerHttpHandler(createSelfImprovementLedger(), { // (2)
    token, tenantId: "acme", authorize: () => ({ tenantId: "acme" })
  });
  const summary = { method: "POST", path: "/ledger/summary" };
  const withToken = (await ledger({ ...summary, headers: bearer })).status;
  lines.push(`token: with it ${withToken}, without it ${(await ledger(summary)).status}`);

  const registry = createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), {
    token,
    tenantId: "acme",
    authorize: (req) => (req.path.endsWith("/list") || req.path.endsWith("/get")) && { tenantId: "acme" }, // (3)
    basePath: "/registry" // (4)
  });
  const status = async (path: string) =>
    (await registry({ method: "POST", path, body: {}, headers: bearer })).status;
  const [list, publish] = [await status("/registry/capability/list"), await status("/registry/capability/publish")];
  lines.push(`authorize: list ${list}, publish ${publish}`);
  lines.push(`basePath: /registry/capability/list ${list}, /capability/list ${await status("/capability/list")}`);

  const local = createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), {
    dangerouslyAllowUnauthenticated: true // (5)
  });
  const anyone = (await local({ method: "POST", path: "/capability/list" })).status;
  lines.push(`dangerouslyAllowUnauthenticated: a caller with no token gets ${anyone}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
