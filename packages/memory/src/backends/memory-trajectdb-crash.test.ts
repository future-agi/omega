/**
 * A program that is killed while its store deletes a record. The file part has its own runs for every other step
 * (`trajectdb/file-crash.test.ts`); here it is the text, the id and the vector of a record, looked for in every file.
 */
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import {
  filesWith,
  TEST_KEY,
  type Writer,
  type WriterRun,
  writerOf,
} from "../trajectdb/file.test-support.js";
import { TrajectDbMemoryStore } from "./memory-trajectdb.js";

/** "a" saves the record a and its vector, "-a" deletes it, "?f" waits for the file f. */
const PROGRAM = `
import { existsSync, writeSync } from "node:fs";
const [module, folder, ...plan] = process.argv.slice(2);
const { TrajectDbMemoryStore } = await import(module);
const say = (line) => writeSync(1, line + "\\n");
const embedder = { id: "made-up", embed: async (text) => [text.length, 0.5] };
const encryption = { key: "${TEST_KEY.toString("base64")}" };
const store = await TrajectDbMemoryStore.open(folder, { embedder, encryption, lexical: null });
const AT = "2026-12-25T00:00:00.000Z";
for (const step of plan) {
  if (step.startsWith("?")) {
    await store.list();
    say("waits");
    while (!existsSync(step.slice(1))) await new Promise((resolve) => setTimeout(resolve, 20));
  } else if (step.startsWith("-")) say("ok " + step + " " + (await store.delete(step.slice(1))));
  else {
    const record = { id: step, scope: "global", content: "text of " + step, tags: [], importance: 0.5, createdAt: AT, updatedAt: AT };
    await store.putExact(record);
    await store.indexVectors();
    say("ok " + step);
  }
}
`;

let scratch: string;
let program: Writer;
beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "omega-trajectdb-store-crash-"));
  const entry = new URL("./memory-trajectdb.ts", import.meta.url);
  program = writerOf(scratch, { entry, script: PROGRAM });
});
afterAll(() => rm(scratch, { recursive: true, force: true }));

const after = async (run: WriterRun) => {
  await run.ended;
  return run;
};
const recordsIn = async (folder: string) => {
  const options = { encryption: { key: TEST_KEY }, embedder: null };
  const store = await TrajectDbMemoryStore.open(folder, options);
  return (await store.list()).map(({ id }) => id);
};
/** The files that have the secret's text, or its id, as the row of its vector does. */
const withSecret = async (folder: string) => [
  ...(await filesWith(folder, "text of secret")),
  ...(await filesWith(folder, `"secret"`)),
];

// Windows ends a process in another way.
describe.skipIf(process.platform === "win32")("a program that deletes a record", () => {
  it("is killed after each step that it does to a file: the next deletion leaves nothing of it, and nothing else is lost", {
    timeout: 120_000,
  }, async () => {
    const stepsOf = async (name: string, plan: readonly string[]) => {
      const log = path.join(scratch, `${name}.log`);
      await after(program(path.join(scratch, `${name}.tedge`), plan, { STEP_LOG: log }));
      return (await readFile(log, "utf8")).trim().split("\n");
    };
    const before = ["a", "secret", "b"];
    const saved = new Set(await stepsOf("before", before));
    const points = (await stepsOf("whole", [...before, "-secret"]))
      .filter((step) => !saved.has(step))
      .map((step) => step.split(" ")[0] as string);
    expect(points.length).toBeGreaterThan(12);
    expect(points.some((point) => point.startsWith("w"))).toBe(true); // in the engine's thread

    const wrong: string[] = [];
    let found = 0;
    const waiting = [...points];
    const killEach = async () => {
      for (let point = waiting.shift(); point !== undefined; point = waiting.shift()) {
        const folder = path.join(scratch, `kill-${point}.tedge`);
        const killed = await after(program(folder, [...before, "-secret"], { STEP_AT: point }));
        if (killed.child.signalCode !== "SIGKILL") wrong.push(`${point}: was not killed`);
        if ((await withSecret(folder)).length > 0) found += 1;
        await rm(`${folder}.lock`, { force: true }); // a dead process's lock lasts 10 s: not waited for here
        const next = await after(program(folder, ["-secret", "c"]));
        const [left, records] = [await withSecret(folder), await recordsIn(folder)];
        if (left.length > 0 || records.join() !== "a,b,c" || !next.output.includes("ok c"))
          wrong.push(`${point}: left ${left}, records ${records}, ${next.output}`);
      }
    };
    await Promise.all(Array.from({ length: 6 }, killEach));
    expect(wrong).toEqual([]);
    expect(found).toBeGreaterThan(points.length / 2); // the search finds it while it is there
  });

  it("does so while another program has the memory open: that one does not bring it back", async () => {
    const folder = path.join(scratch, "open.tedge");
    await after(program(folder, ["a", "secret"]));
    expect((await withSecret(folder)).length).toBeGreaterThan(1);
    const go = path.join(scratch, "go");
    const other = program(folder, [`?${go}`, "b", "-nothing"]);
    onTestFinished(() => void other.child.kill());
    while (!other.output.includes("waits")) await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await after(program(folder, ["-secret"]))).output).toContain("ok -secret true");
    expect(await withSecret(folder)).toEqual([]);
    expect(await readdir(folder)).toHaveLength(1);
    await writeFile(go, "");
    expect((await after(other)).output).toContain("ok -nothing false");
    expect(await withSecret(folder)).toEqual([]);
    expect(await recordsIn(folder)).toEqual(["a", "b"]);
  }, 60_000);
});
