// The output block under "Write your own provider": starts a stand-in for the in-house model service
// on a free loopback port, runs own-provider.ts against it, and prints what the example prints and
// the prompt the service received.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { main as example } from "./own-provider.ts";

export async function main(): Promise<void> {
  const prompts: string[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      prompts.push(String(JSON.parse(raw).prompt));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: "Lisbon is the capital of Portugal.", tokensIn: 21, tokensOut: 8 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await example(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  console.log("the service received:");
  for (const line of prompts[0]!.split("\n")) console.log(`  ${line}`);
}

if (process.argv[1] === import.meta.filename) await main();
