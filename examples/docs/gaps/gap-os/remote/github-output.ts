// The command behind the GitHub example's output block: it runs the example against the fake GitHub
// API its test uses (no key, no network) and prints what the example prints. From the repository
// root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-os/remote/github-output.ts
import { withFakeGitHub } from "./fake-github.ts";
import { main as example } from "./github.ts";

export async function main() {
  const { result } = await withFakeGitHub(example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
