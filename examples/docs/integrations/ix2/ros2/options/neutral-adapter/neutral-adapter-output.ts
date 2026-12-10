// Run neutral-adapter.ts with a stand-in arm that reports three joint angles.
import { main as example } from "./neutral-adapter.ts";

export async function main() {
  return example(() => ({ angles: [0, 90, 45] }), () => {});
}

if (process.argv[1] === import.meta.filename) await main();
