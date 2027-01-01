/**
 * A server is killed with SIGKILL while its helpers work, and a new process gets the same call. Two real processes and a file of
 * records between them, over what this package offers to a host.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CHILD = fileURLToPath(
  new URL("./delegate-society-restart-process.child.ts", import.meta.url),
);
let folder: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "omega-restart-"));
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});
const effects = (life: string): string[] => {
  const file = path.join(folder, "effects.txt");
  const lines = existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n") : [];
  return lines
    .filter((line) => line.startsWith(`${life} `))
    .map((line) => line.slice(life.length + 1))
    .sort();
};
function start(life: string, answersWith: string) {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD, folder, life, answersWith], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  const ended = new Promise<{ readonly signal: string | null; readonly out: string }>((resolve) =>
    child.once("close", (_code, signal) => resolve({ signal, out })),
  );
  return { child, ended };
}
/** The first life, killed once one helper has ended and the other works. */
async function killedInTheMiddle(): Promise<void> {
  const { child, ended } = start("first", "yes");
  const isThere = (): boolean => {
    const file = path.join(folder, "records.jsonl");
    const isSaved =
      existsSync(file) && readFileSync(file, "utf8").includes('"outcome":"completed"');
    return isSaved && effects("first").join() === "begins a,begins b,ends a";
  };
  for (let tries = 0; tries < 600 && !isThere(); tries += 1)
    await new Promise((resolve) => setTimeout(resolve, 50));
  child.kill("SIGKILL");
  expect((await ended).signal).toBe("SIGKILL");
  expect(effects("first")).toEqual(["begins a", "begins b", "ends a"]);
}

describe("a hand-off after its server was killed", () => {
  it("starts no helper again when the host hands over its records, and ends the open ones", async () => {
    await killedInTheMiddle();
    const { result, records } = JSON.parse((await start("second", "records").ended).out);
    expect(effects("second")).toEqual([]);
    expect(records.map(({ outcome }: { outcome?: string }) => outcome).sort()).toEqual([
      "completed",
      "failed",
      "failed",
    ]);
    expect(result).toMatchObject({
      control: "return_to_root",
      admission: { reason: "interrupted-delegation" },
      earlierHelpers: [
        { id: "a", status: "completed", evidence: expect.stringContaining("answer of a") },
        { id: "b", status: "interrupted" },
      ],
    });
    // And a third life finds everything ended: nobody starts, nothing ends twice.
    const third = JSON.parse((await start("third", "records").ended).out);
    expect([effects("third"), third.records]).toEqual([[], records]);
  }, 90_000);

  it("starts them a second time where the host only says yes: what the records are for", async () => {
    await killedInTheMiddle();
    await start("second", "yes").ended;
    expect(effects("second")).toEqual(["begins a", "begins b", "ends a", "ends b"]);
  }, 90_000);
});
