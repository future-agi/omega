// SocietyRuntimeOptions: sharedMemory and memoryPolicy (LayeredMemoryPolicy). What a member recalls
// with the default plane, with no plane, and with a host-bound plane that outlives one run.
import {
  InMemorySharedMemoryPlanePersistence,
  runSociety,
  type SocietyRuntimeOptions
} from "@omega/core";
import { base, CANDIDATES, GOAL } from "../crew.ts";

async function recalls(options: Partial<SocietyRuntimeOptions>, label = "notes") {
  const seen: string[] = [];
  const result = await runSociety(GOAL, CANDIDATES, { societyId: "sqlite-desk" }, {
    ...base(),
    workerExecutor: async ({ subtaskId, context }) => {
      const hits = context.recalledMemory.split(/ (?=artifact: |society specialization flag )/).sort(); // (1)
      seen.push(`${subtaskId} recalled [${hits.join("; ")}]`);
      return `artifact: ${label}: ${subtaskId}`;
    },
    ...options
  });
  const receipt = result.sharedMemory;
  return {
    status: result.status,
    terminatedBy: result.terminatedBy ?? "-",
    memory: receipt ? `${receipt.status}, required=${receipt.required}` : "no receipt",
    seen
  };
}

export async function main() {
  const persistence = new InMemorySharedMemoryPlanePersistence(); // (2)
  const hostBound = { tenantId: "acme", persistence };
  // Later runs read artifacts, not learning flags. Try the denied writes before adding Tuesday's notes.
  const artifactPolicy = (write: boolean) => ({
    scopes: { society: { read: false, write: true }, shared: { read: true, write } }
  }); // (3)
  let mismatch = "";
  try {
    const policy = { tenantId: "globex" };
    await runSociety(GOAL, CANDIDATES, policy, { ...base(), sharedMemory: hostBound });
  } catch (error) {
    mismatch = (error as Error).message;
  }
  return {
    byDefault: await recalls({}),
    off: await recalls({ sharedMemory: false }), // (4)
    firstRun: await recalls({ sharedMemory: hostBound }, "monday"),
    readOnlyRequired: await recalls({ sharedMemory: hostBound, memoryPolicy: artifactPolicy(false) }),
    readOnlyOptional: await recalls({
      sharedMemory: { ...hostBound, required: false }, // (5)
      memoryPolicy: artifactPolicy(false)
    }),
    secondRun: await recalls({ sharedMemory: hostBound, memoryPolicy: artifactPolicy(true) }, "tuesday"),
    mismatch
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
