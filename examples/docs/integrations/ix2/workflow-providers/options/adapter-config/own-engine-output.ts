// Run own-engine.ts against the stand-in runtime from the runtime adapters page, which requires the
// bearer token, with both variables set; then print the headers it received.
import { startStandInRuntime } from "../../../runtime-adapters/stand-in-runtime.ts";
import { main as example } from "./own-engine.ts";

export async function main(env: Record<string, string> = { ENGINE_TOKEN: "tok-1", ENGINE_TENANT: "acme" }) {
  const runtime = await startStandInRuntime({ token: "tok-1" });
  try {
    const kit = await example(runtime.url, env);
    const [invoke] = runtime.invocations();
    if (invoke) console.log(`engine got: authorization ${invoke.headers.authorization === "Bearer tok-1" ? "Bearer <token>" : "none"}, x-tenant ${invoke.headers["x-tenant"]}`);
    return { kit, runtime };
  } finally {
    await runtime.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
