// Omega can be started on one drive and work in a folder on another one: `omega --workspace D:\shop`, typed on `C:`.
import { homedir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { guardShellCommand } from "./shell-line-guard.js";

/** No drive that a test machine has, so it is never the one of this process. */
const FOLDER = "Q:\\shop";
const FILE = "Q:\\shop\\.env";

async function meets(line: string, file: string = FILE): Promise<boolean> {
  const verdict = await guardShellCommand(["bash", "-lc", line], {
    root: FOLDER,
    cwd: FOLDER,
    env: {},
    denylist: [],
    deniedProgram: () => false,
    protectedPathOf: async (place: string) =>
      place.toLowerCase() === file.toLowerCase() ? ".env" : undefined,
  });
  return verdict.protectedPath !== undefined;
}

it
  .runIf(process.platform === "win32")
  .each([
    "cat .env",
    "cat /shop/.env",
    "cat '\\shop\\.env'",
    "head -1 < '\\shop\\.env'",
    "cp '\\shop\\.env' a.txt",
    "cat /shop/sub/../.env",
    "cd sub && cat /shop/.env",
    "cd /shop && cat .env",
    "cat /q/shop/.env",
    "cat Q:/shop/.env",
    `node -e "require('fs').readFileSync('/shop/.env')"`,
  ])("a path without a drive lies on the drive of the open folder: %s", async (line) => {
  expect(await meets(line)).toBe(true);
});

it.runIf(process.platform === "win32")(
  "what is protected on the drive of Omega or of the home folder is still found",
  async () => {
    const own = path.join(homedir(), ".ssh", "id_rsa");
    const bare = own.slice(2);
    for (const line of [
      `cat ${bare.replaceAll("\\", "/")}`,
      `cat '${bare}'`,
      `cd $X && cat '${bare}'`,
      `cmd /c "C: & type ${bare}"`,
      `cmd //c "C: && type ${bare}"`,
      `cmd //c "(C: & cd \\ & type ${bare.slice(1)})"`,
      `cmd //c "type C:${bare.slice(1)}"`,
      `git diff --no-index a.txt 'C:${bare.slice(1)}'`,
      `node -e "require('fs').readFileSync('C:${bare.slice(1).replaceAll("\\", "/")}')"`,
    ])
      expect(await meets(line, own), line).toBe(true);
    const { root } = path.parse(process.cwd());
    expect(await meets("cat /shop/.env", `${root}shop\\.env`)).toBe(true);
    expect(await meets("cat /shop/b.txt")).toBe(false);
  },
);
