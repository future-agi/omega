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

describe.skipIf(process.platform === "win32")("readProcessTable with the ps of Alpine", () => {
  it("reads the process table and prints none of ps's usage text", () => {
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
          `const { readProcessTable } = await import(${module}); console.log(JSON.stringify(readProcessTable()));`,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
        },
      );
      expect(child.stderr).not.toContain("unrecognized option");
      expect(JSON.parse(child.stdout)).toEqual([
        { pid: 1, pgid: 1, ppid: 0, command: "sh" },
        { pid: 42, pgid: 42, ppid: 1, command: "bash -lc sleep 60" },
      ]);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
