import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPlacesLook, type PlacesLook } from "./places-look.js";

const drive = vi.hoisted(() => ({ asked: 0, open: 0, isSilent: false }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const stat = (async (...args: Parameters<typeof real.stat>) => {
    drive.asked += 1;
    if (drive.isSilent) return new Promise(() => undefined);
    drive.open += 1;
    return real.stat(...args).finally(() => (drive.open -= 1));
  }) as typeof real.stat;
  return { ...real, stat };
});

let folder: string;
let look: PlacesLook | undefined;
let reads: string[][];
const file = (name: string): string => path.join(folder, name);

/** Reads the folder and each file in it, as the list of `/` commands does. */
function read(): readonly string[] {
  const names = readdirSync(folder).sort();
  reads.push(names.map((name) => `${name}: ${readFileSync(file(name), "utf8")}`));
  return [folder, file("missing/settings.json"), ...names.map(file)];
}
async function answered(): Promise<void> {
  do await new Promise((resolve) => setImmediate(resolve));
  while (drive.open > 0);
}

beforeEach(async () => {
  folder = mkdtempSync(path.join(tmpdir(), "omega-places-"));
  writeFileSync(file("a.json"), "one");
  reads = [];
  Object.assign(drive, { asked: 0, open: 0, isSilent: false });
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "setInterval"] });
  look = createPlacesLook(read);
  await answered();
  reads = [];
  drive.asked = 0;
});
afterEach(() => {
  look?.stop();
  vi.useRealTimers();
  rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
});

it("asks nothing while nobody does anything", async () => {
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(drive.asked).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ["a new file", () => writeFileSync(file("b.json"), "two"), ["a.json: one", "b.json: two"]],
  ["another text of the same length", () => writeFileSync(file("a.json"), "two"), ["a.json: two"]],
  ["a file that is gone", () => rmSync(file("a.json")), []],
])("reads again after %s, once, and not without a change", async (_what, change, expected) => {
  look!.look(true);
  await answered();
  expect(reads).toEqual([]);
  change();
  expect(reads).toEqual([]);
  look!.look(true);
  expect(reads).toEqual([]); // not while a key waits
  await answered();
  expect(reads.at(-1)).toEqual(expected);
  const before = reads.length;
  look!.look(true);
  await answered();
  expect(reads).toHaveLength(before);
});

it("notices a file that was missing", async () => {
  mkdirSync(file("missing"));
  look!.stop();
  reads = [];
  const places = [file("missing/settings.json")];
  look = createPlacesLook(() => {
    reads.push([]);
    return places;
  });
  await answered();
  reads = [];
  writeFileSync(places[0]!, "{}");
  look.look(true);
  await answered();
  expect(reads).toHaveLength(1);
});

it("looks at most every two seconds while somebody types, and at once for what is shown", async () => {
  vi.advanceTimersByTime(10_000);
  for (let key = 0; key < 20; key += 1) {
    look!.look();
    await answered();
    vi.advanceTimersByTime(100);
  }
  const places = 3;
  expect(drive.asked).toBe(places);
  look!.look(true);
  await answered();
  expect(drive.asked).toBe(2 * places);
});

it("puts no second question while the drive does not answer, and changes nothing", async () => {
  drive.isSilent = true;
  writeFileSync(file("b.json"), "two");
  for (let key = 0; key < 20; key += 1) {
    look!.look(true);
    await vi.advanceTimersByTimeAsync(5_000);
  }
  expect(drive.asked).toBe(3);
  expect(reads).toEqual([]);
});

it("reads again without a change when it is told to, also in the middle of a look", async () => {
  look!.renew();
  await answered();
  expect(reads).toHaveLength(1);
  look!.look(true);
  look!.renew();
  await answered();
  expect(reads).toHaveLength(2);
});

it("does nothing more after it was stopped", async () => {
  writeFileSync(file("b.json"), "two");
  look!.look(true);
  look!.stop();
  await answered();
  look!.look(true);
  await answered();
  expect(reads).toEqual([]);
});
