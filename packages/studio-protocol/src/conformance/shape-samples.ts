// The shape suite's sample pass: the list, a create with no sample id (400), one naming a sample Studio does not ship
// (404), and a real one, which a project with agents refuses (409, sample_not_here). It never writes a sample into the
// project it checks (a server that would create one here is never asked to), so `createSample 201` is not exercised.

import type { StudioShapeCall } from "./shape-runs.js";

export async function exerciseSamples(call: StudioShapeCall): Promise<void> {
  const list = await call("GET", "/studio/v1/samples");
  await call("POST", "/studio/v1/samples", { body: { name: "support-desk" } });
  await call("POST", "/studio/v1/samples", { body: { sample: "no-such-sample" } });
  const canCreate = (list.body as { canCreate?: unknown } | undefined)?.canCreate;
  const first = (list.body as { samples?: Array<{ id?: unknown }> } | undefined)?.samples?.[0]?.id;
  if (canCreate === false && typeof first === "string") await call("POST", "/studio/v1/samples", { body: { sample: first } });
}
