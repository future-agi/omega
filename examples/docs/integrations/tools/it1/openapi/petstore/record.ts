// Run petstore.ts against a running Swagger Petstore and save the run to recorded/petstore.json.
//
//   docker run -d --name omega-petstore --platform linux/amd64 -m 1g -p 61081:8080 swaggerapi/petstore3:1.0.28
//   PETSTORE_IMAGE=swaggerapi/petstore3:1.0.28 \
//     node --import tsx examples/docs/integrations/tools/it1/openapi/petstore/record.ts http://127.0.0.1:61081
//
// Run it without the docs preload, whose network guard is for the replay tests.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "./petstore.ts";
import { RECORDING, recordingFetch, type RecordedExchange, type Recording } from "./recording.ts";

export async function record(server: string, file: string, image = "swaggerapi/petstore3"): Promise<Recording> {
  const exchanges: RecordedExchange[] = [];
  const { lines } = await main(server, recordingFetch(exchanges));
  const recording: Recording = { server, image, recordedOn: new Date().toISOString().slice(0, 10), exchanges, printed: lines };
  writeFileSync(file, `${JSON.stringify(recording, null, 1)}\n`);
  return recording;
}

if (process.argv[1] === import.meta.filename) {
  const recording = await record(process.argv[2] ?? "http://127.0.0.1:61081", RECORDING, process.env["PETSTORE_IMAGE"]);
  console.log(`recorded ${recording.exchanges.length} exchanges to ${path.relative(process.cwd(), RECORDING)}`);
}
