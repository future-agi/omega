// The CLI side of two entries: `omega run` against an OpenAI-compatible endpoint that refuses the
// key (`401`), and against a port where nothing listens (`no-connection`). The endpoint is a
// loopback server this script serves, so nothing leaves the machine.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <401|no-connection>
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { CliSession } from "../omega-cli.ts";
import { deadBaseUrl } from "./vendor-errors.ts";

const REFUSAL = { error: { message: "Invalid API key", type: "invalid_request_error", code: "invalid_api_key" } };
const RUN = ["run", "--spec", "agent.json", "--input", "What is the capital of Portugal?", "--backend", "gateway"];

async function refusingEndpoint() {
  const server = createServer((request, response) => {
    request.resume().on("end", () => {
      response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify(REFUSAL));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, close: () => server.close() };
}

export async function main(name = "401") {
  const cli = new CliSession();
  const agent = { id: "helper", name: "Helper", instructions: "Answer in one sentence.", model: "echo" };
  cli.writeFile("agent.json", JSON.stringify(agent));
  try {
    if (name === "401") {
      const endpoint = await refusingEndpoint();
      try {
        const env = { OMEGA_MODEL_BASE_URL: endpoint.baseUrl, OMEGA_MODEL: "my-model", OMEGA_MODEL_API_KEY: "wrong-key" };
        await cli.runAsync(RUN, { env });
      } finally {
        endpoint.close();
      }
    } else if (name === "no-connection") {
      await cli.runAsync(RUN, { env: { OMEGA_MODEL_BASE_URL: await deadBaseUrl(), OMEGA_MODEL: "my-model" } });
    } else {
      throw new RangeError(`Unknown case ${name}: use 401 or no-connection.`);
    }
    return { transcript: cli.transcript, runs: cli.runs };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main(process.argv[2])).transcript);
