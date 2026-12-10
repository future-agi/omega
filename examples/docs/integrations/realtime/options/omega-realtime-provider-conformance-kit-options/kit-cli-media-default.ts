// The command behind the kit CLI output block for a run that requires no media source, on the realtime room
// options page: the kit CLI runs room-kit.ts's `cameraNoRequirement` export, the camera-only module without
// its two media options, and prints what it prints to a terminal. The last line counts the listeners the
// run left on the caller's tracks: the kit stopped the binding it built.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/realtime/options/omega-realtime-provider-conformance-kit-options/kit-cli-media-default.ts
import { realtimeProviderKitCli } from "@omega/realtime-adapter/cli";
import { listenersLeft } from "./room-kit.ts";

export async function main(exportName = "cameraNoRequirement", stdout: { write(chunk: string): unknown } = process.stdout, args: readonly string[] = []) {
  const code = await realtimeProviderKitCli(["run", new URL("./room-kit.ts", import.meta.url).href, "--export", exportName, ...args], { stdout });
  if (args.length === 0) stdout.write(`exit code ${code}; listeners left on the caller's tracks: ${listenersLeft()}\n`);
  return code;
}

if (process.argv[1] === import.meta.filename) await main();
