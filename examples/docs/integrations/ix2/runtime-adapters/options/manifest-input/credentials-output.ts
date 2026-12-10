// Run credentials.ts against a stand-in runtime on 127.0.0.1 and print the headers each call carried.
import { startStandInRuntime } from "../../stand-in-runtime.ts";
import { main as example } from "./credentials.ts";

export async function main() {
  const runtime = await startStandInRuntime();
  try {
    const { outcomes } = await example(runtime.url);
    const failed = outcomes.find((invocation) => invocation.status === "failed");
    const invalid = String(failed?.output ?? "").includes("is an invalid header name");
    console.log(`by-refs was not sent: ${invalid ? "its second header name is not a valid HTTP header name" : "?"}`);
    for (const request of runtime.invocations()) {
      const names = Object.keys(request.headers).filter((name) => /authorization|x-(omega-runtime-credential|billing|tenant)/.test(name));
      console.log(`${request.body.adapterId} sent: ${names.map((name) => `${name}: ${request.headers[name]}`).join(", ")}`);
    }
    return runtime;
  } finally {
    await runtime.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
