// The app's code in portions, for the first screen of `omega chat`.
//
// Loading a file holds the event loop until that file and everything it needs is read, compiled and run: a letter typed
// meanwhile shows afterwards. The first screen therefore loads the app a portion at a time (src/chat/tui/load-app.ts), and
// which files the app has is known only here. Each file comes after the files it needs, the order a single import of the
// app would run them in.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadedAtOnce } from "./bundle-start-graph.mjs";

const FIRST_SCREEN = [
  "cli/dist/index.js",
  "cli/dist/cli-fast-dispatch.js",
  "cli/dist/chat/tui/fast-boot.js",
];
const APP = ["cli/dist/chat-command.js", "cli/dist/chat/tui/App.js", "cli/dist/chat/tui/entry.js"];
const QUESTION = ["cli/dist/chat/tui/folder-question-first.js"];
const FOLDER = ["cli/dist/chat/tui/use-directory-trust-inventory.js"];
const KEY_QUESTION = ["cli/dist/chat-command/env-key-question.js"];
const FULL_START = ["cli/dist/cli-main.js", "cli/dist/chat-command.js"];
/**
 * The words that stand in place of the portions, the files each one stands for, and those that are loaded by then: the first screen
 * itself (cli-fast-dispatch.ts), the question about a key in the environment that can come before it and the start that asks it
 * (fast-boot-start.ts), the question about a new folder (fast-boot.tsx), and behind that what reads the folder and then the rest (load-app.ts).
 */
const PLACES = [
  {
    place: '["omega-packed-screen"]',
    entries: FIRST_SCREEN.slice(2),
    ahead: FIRST_SCREEN.slice(0, 2),
    portion: 250_000,
  },
  {
    place: '["omega-packed-key-question"]',
    entries: KEY_QUESTION,
    ahead: FIRST_SCREEN.slice(0, 2),
  },
  {
    place: '["omega-packed-full-start"]',
    entries: FULL_START,
    ahead: [...FIRST_SCREEN.slice(0, 2), ...KEY_QUESTION],
  },
  { place: '["omega-packed-question"]', entries: QUESTION, ahead: FIRST_SCREEN },
  { place: '["omega-packed-folder"]', entries: FOLDER, ahead: FIRST_SCREEN },
  { place: '["omega-packed-app"]', entries: APP, ahead: [...FIRST_SCREEN, ...FOLDER] },
];
/** Program text per portion, in bytes. Half a megabyte takes about 0.02 s on a server of 2026, and more on a laptop. */
const PORTION = 500_000;
/** Finding, reading and joining a file takes as long as so much more text in it. */
const PER_FILE = 8_000;
/** The largest file that a start may load: it is a portion of its own, and no key is read meanwhile. */
export const LARGEST_FILE = 2_200_000;

/** The output files `entries` load beyond those of `ahead`, in portions; a portion names only files no other one of it loads. */
export function loadPortions(metafile, entries, ahead, portion = PORTION, perFile = PER_FILE) {
  const { outputs } = metafile;
  const needs = (file) =>
    outputs[file].imports
      .filter(
        ({ kind, external, path: to }) =>
          kind === "import-statement" && external !== true && outputs[to] !== undefined,
      )
      .map(({ path: to }) => to);
  const seen = new Set(loadedAtOnce(metafile, ahead));
  const order = [];
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const needed of needs(file)) visit(needed);
    order.push(file);
  };
  // The entry's own file first: a set keeps the order its files were found in.
  for (const entry of entries) visit([...loadedAtOnce(metafile, [entry])][0]);

  const portions = [];
  let size = Number.POSITIVE_INFINITY;
  for (const file of order) {
    const weight = outputs[file].bytes + perFile;
    if (outputs[file].bytes > LARGEST_FILE)
      throw new Error(
        `a chat's start loads ${file} of ${(outputs[file].bytes / 1e6).toFixed(1)} MB in one piece (limit ${LARGEST_FILE / 1e6}): cut it, see bundle-chat-cuts.mjs`,
      );
    if (size + weight > portion) {
      portions.push([]);
      size = 0;
    }
    portions.at(-1).push(file);
    size += weight;
  }
  return portions.map((files) =>
    files.filter((file) => !files.some((other) => needs(other).includes(file))),
  );
}

/** Writes the portions into the files that hold their places. Fails when a place is not there once. */
export async function writeChatParts(metafile, repoRoot) {
  const holders = new Map();
  for (const file of loadedAtOnce(metafile, FIRST_SCREEN)) {
    const text = await readFile(path.join(repoRoot, file), "utf8");
    for (const { place } of PLACES)
      for (let times = text.split(place).length - 1; times > 0; times -= 1)
        holders.set(place, [...(holders.get(place) ?? []), file]);
  }
  let count = 0;
  for (const { place, entries, ahead, portion } of PLACES) {
    const found = holders.get(place) ?? [];
    if (found.length !== 1)
      throw new Error(
        `expected the files of the first screen to hold ${place} once, found ${found.length}`,
      );
    const [holder] = found;
    const load = (file) =>
      `import(${JSON.stringify(`./${path.posix.relative(path.posix.dirname(holder), file)}`)})`;
    const portions = loadPortions(metafile, entries, ahead, portion).map((files) =>
      files.length === 1
        ? `() => ${load(files[0])}`
        : `() => Promise.all([${files.map(load).join(", ")}])`,
    );
    const file = path.join(repoRoot, holder);
    const text = await readFile(file, "utf8");
    await writeFile(
      file,
      text.replace(place, () => `[${portions.join(", ")}]`),
    );
    count += portions.length;
  }
  return count;
}
