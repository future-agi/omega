import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Alpine's ps is BusyBox: no -ax, no `command` column, and its usage text on stderr for either.
const BUSYBOX_PS = `#!/bin/sh
if [ "$1 $2" = "-o pid,pgid,ppid,args" ]; then
  echo "PID   PGID  PPID  COMMAND"
  echo "    1     1     0 sh"
  echo "   42    42     1 bash -lc sleep 60"
  exit 0
fi
echo "ps: unrecognized option: x" >&2
echo "Usage: ps [-o COL1,COL2=HEADER] [-T]" >&2
exit 1
`;

/** What `body` prints as JSON in a process that finds only the ps of Alpine. */
function onAlpine(body: string): { readonly out: unknown; readonly stderr: string } {
  const bin = mkdtempSync(path.join(tmpdir(), "omega-busybox-ps-"));
  try {
    writeFileSync(path.join(bin, "ps"), BUSYBOX_PS);
    chmodSync(path.join(bin, "ps"), 0o755);
    const module = JSON.stringify(fileURLToPath(new URL("./kill-tree.ts", import.meta.url)));
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `const killTree = await import(${module}); ${body}`,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
      },
    );
    return { out: JSON.parse(child.stdout) as unknown, stderr: child.stderr };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")("the process table with the ps of Alpine", () => {
  it.each(["readProcessTable", "readProcessTableAsync"])(
    "%s reads it and prints none of ps's usage text",
    (reader) => {
      const { out, stderr } = onAlpine(`console.log(JSON.stringify(await killTree.${reader}()));`);
      expect(stderr).not.toContain("unrecognized option");
      expect(out).toEqual([
        { pid: 1, pgid: 1, ppid: 0, command: "sh" },
        { pid: 42, pgid: 42, ppid: 1, command: "bash -lc sleep 60" },
      ]);
    },
  );

  it("an interrupt finds the running command and ends it", () => {
    const { out } = onAlpine(`const sent = [];
      const kill = (pid, signal) => { if (signal !== 0) sent.push([pid, signal]); };
      const result = await killTree.killGovernedShellTree({ rootPid: 1, commandHints: ["sleep 60"], io: { kill, graceMs: 1 } });
      console.log(JSON.stringify({ sent: sent[0], killed: result.killedProcesses }));`);
    expect(out).toEqual({ sent: [-42, "SIGTERM"], killed: 1 });
  });
});
