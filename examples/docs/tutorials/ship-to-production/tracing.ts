// Ship to production, step 4: send every run's trace to an OpenTelemetry collector over OTLP/HTTP,
// configured by the standard OTEL_* environment variables.
import { resolveOtelEgressFromEnv } from "@future-agi/omega-core";
import { createDesk } from "./desk.ts";

type Env = Readonly<Record<string, string | undefined>>;

export function createTraceExporter(env: Env = process.env) {
  return resolveOtelEgressFromEnv(env, { serviceVersion: env.DESK_VERSION ?? "dev" }); // (1)
}

export async function main(env: Env = process.env) {
  const exporter = createTraceExporter(env);
  if (exporter === undefined) throw new Error("Set OTEL_EXPORTER_OTLP_ENDPOINT to export traces.");
  const app = createDesk({ trace: exporter }); // (2)
  const result = await app.run("Where is my order C-300?");
  await exporter.flush(); // (3)
  exporter.close();
  const { exported, failedPosts } = exporter.stats();
  console.log(`answer: ${result.content}`);
  console.log(`spans exported: ${exported}, failed posts: ${failedPosts}`);
  return { result, stats: exporter.stats() };
}
