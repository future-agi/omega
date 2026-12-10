// LocalSandboxPolicy.tempDirectory: by default ("private") each sandbox's commands get a temp directory
// of their own, so two sandboxes that write the same temp name each read back their own file; dispose()
// deletes it. tempDirectory: "shared" passes the host's TMPDIR, TMP and TEMP through instead.
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { LocalSandbox } from "@omega/core";

const SCRIPT = 'const f = require("path").join(process.env.TMPDIR, "draft.txt");'; // (1)
const write = (text: string) => ({ command: process.execPath, args: ["-e", `${SCRIPT} require("fs").writeFileSync(f, process.argv[1])`, text] });
const read = { command: process.execPath, args: ["-e", `${SCRIPT} process.stdout.write(require("fs").readFileSync(f, "utf8"))`] };

export async function main() {
  const roots = [await mkdtemp(join(tmpdir(), "omega-temp-a-")), await mkdtemp(join(tmpdir(), "omega-temp-b-"))];
  const [a, b] = roots.map((root) => new LocalSandbox({ mode: "local", root })); // (2)
  const lines: string[] = [];
  try {
    await a!.inspectCommand(read); // (3)
    const { withheld } = a!.describeTempDirectory();
    if (withheld !== undefined) throw new Error(withheld);
    await a!.run(write("from a"));
    await b!.run(write("from b"));
    lines.push(`a reads "${(await a!.run(read)).stdout}", b reads "${(await b!.run(read)).stdout}"`);
    const directory = a!.describeTempDirectory().path!;
    lines.push(`a's TMPDIR: ${basename(directory).slice(0, "omega-tmp-".length)}…, inside its root: ${directory.startsWith(roots[0]!)}`);
    await a!.dispose(); // (4)
    lines.push(`after dispose: ${existsSync(directory) ? "still there" : "deleted"}`);
  } finally {
    await a!.dispose();
    await b!.dispose();
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
