// Run call-a-runtime.ts against a stand-in runtime on 127.0.0.1 that requires a bearer token, with
// SUMMARIZER_TOKEN set, and print what the runtime received.
import { startStandInRuntime } from "./stand-in-runtime.ts";
import { main as example } from "./call-a-runtime.ts";

export const TOKEN = "demo-token-not-a-secret";

export async function main() {
  const runtime = await startStandInRuntime({ token: TOKEN });
  try {
    const result = await example(runtime.url, { SUMMARIZER_TOKEN: TOKEN });
    const [invoke] = runtime.invocations();
    const body = invoke!.body;
    console.log(`runtime got: POST /invoke, protocol ${body.protocol}, adapter ${body.adapterId}`);
    console.log(`  invocation: ${body.invocation.id} ${body.invocation.operation} "${body.invocation.objective}"`);
    console.log(`  authorization: ${invoke!.headers.authorization === `Bearer ${TOKEN}` ? "Bearer <token>" : "missing"}`);
    const credential = body.credentials[0];
    console.log(`  credential evidence: ${credential.ref} ${credential.status}, value sent in body: ${invoke!.raw.includes(TOKEN)}`);
    console.log(`runtime got: GET ${runtime.requests[1]!.path}`);
    return { result, runtime };
  } finally {
    await runtime.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
