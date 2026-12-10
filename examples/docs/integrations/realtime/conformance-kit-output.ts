// The command behind the realtime rooms page's kit output block: the kit run twice, with and without
// the room's API secret in the environment.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/realtime/conformance-kit-output.ts
import { certify } from "./conformance-kit.ts";
import { FakeRoom } from "./fake-room.ts";

export async function main() {
  const results = [];
  for (const secret of ["room-secret", undefined]) {
    process.env.ROOM_API_KEY = "room-key";
    if (secret === undefined) delete process.env.ROOM_API_SECRET;
    else process.env.ROOM_API_SECRET = secret;
    const result = await certify(new FakeRoom());
    console.log(`${secret === undefined ? "without" : "with"} ROOM_API_SECRET: ${result.status}, ready ${result.ready}`);
    const passed = result.report.gates.filter((gate) => gate.status === "passed");
    if (secret !== undefined) console.log(`  ${passed.length} gates passed, among them ${passed.filter((gate) => gate.id.includes("_probe:")).map((gate) => gate.id).join(", ")}`);
    for (const gate of result.report.gates) {
      if (gate.status === "passed" || (secret === undefined && gate.status === "unverified")) continue;
      console.log(`  ${gate.id.padEnd(36)} ${gate.status}`);
    }
    results.push(result);
  }
  delete process.env.ROOM_API_KEY;
  delete process.env.ROOM_API_SECRET;
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
