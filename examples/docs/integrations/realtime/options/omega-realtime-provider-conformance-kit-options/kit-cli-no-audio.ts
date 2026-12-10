// The command behind the kit CLI output block on the realtime room options and upgrading pages: the kit CLI
// runs room-kit.ts's `cameraOnly` export, a binding with the caller's camera and no microphone, and
// prints what it prints to a terminal. The last line counts what the run did with the room.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/realtime/options/omega-realtime-provider-conformance-kit-options/kit-cli-no-audio.ts
import { realtimeProviderKitCli } from "@omega/realtime-adapter/cli";
import { served } from "./room-kit.ts";

export async function main(exportName = "cameraOnly", stdout: { write(chunk: string): unknown } = process.stdout) {
  const code = await realtimeProviderKitCli(["run", new URL("./room-kit.ts", import.meta.url).href, "--export", exportName], { stdout });
  stdout.write(`exit code ${code}; served: audio frames ${served.frames}, stats samples ${served.stats}, interrupts ${served.interrupts}\n`);
  return code;
}

if (process.argv[1] === import.meta.filename) await main();
