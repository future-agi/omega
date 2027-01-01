/**
 * The parts of a chat that load behind its first screen, once more in one plain file: src/start-pack.ts says what for.
 * Every byte of a part is the one that lies in chunks/, so what is checked there holds here too (startPackProblems).
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { crc32 } from "node:zlib";

export const START_PACK = "start-parts.txt";
const DIST = "packages/cli/dist";
/** What a chat loads until its first screen stands there, in this order. The first of them is omega.mjs itself. */
export const FIRST_SCREEN = [
  "index",
  "typing-held",
  "cli-fast-dispatch",
  "chat/far-start",
  "first-start",
  "user-data-migration-probe",
  "chat/tui/react-production-load",
  "chat/tui/fast-boot-start",
  "chat-command/env-key-settled",
  "chat/tui/background-question",
  "chat/tui/themes",
  "chat-command/update-notice",
  "chat/tui/fast-boot",
];
/** What it loads behind it, until it can be typed in. */
export const BEHIND_IT = [
  "chat/tui/folder-question-first",
  "chat/tui/app-parts/memory",
  "chat/tui/app-parts/core-deliverables",
  "chat/tui/app-parts/core-workflow",
  "chat/tui/app-parts/core-managed-agents",
  "chat/tui/app-parts/core-sdk",
  "chat/tui/app-parts/core",
  "telemetry/index",
  "chat/turn-output",
  "chat/tui/tui-surface-binding",
  "chat/slash-command-runtime",
  "chat/cd-surface",
  "chat-command",
  "chat/tui/App",
  "chat/tui/entry",
  "update/update-command",
  "update/auto-update",
];

/**
 * They have it read, too, and lie beside it: a start without that first screen comes through the one, and with a key in the
 * environment that nobody was asked about a start loads the other before its first screen. Each needs a hundred of the parts.
 */
const NEED_IT_EARLIER = ["cli-main", "chat-command/env-key-question"];

/**
 * The names in chunks/, from esbuild's metafile: the parts for the pack, each with what it imports, and those that have it
 * read (`begins`). Every part in it does: a chat in a folder it knows asks for shared parts by their own names first
 * (PACKED_FOLDER in src/chat/tui/load-app.ts). So nothing that a start loads before may be in it: the pack would then be
 * read before the first line on the screen.
 */
export function startParts(
  outputs,
  firstScreen = FIRST_SCREEN,
  behindIt = BEHIND_IT,
  needItEarlier = NEED_IT_EARLIER,
) {
  const byEntry = new Map(
    Object.entries(outputs).map(([name, { entryPoint }]) => [entryPoint, name]),
  );
  const partOf = (file) => {
    const name = byEntry.get(`${DIST}/${file}.js`);
    if (name === undefined)
      throw new Error(
        `the bundle has no part for ${DIST}/${file}.js, which a chat loads at its start (scripts/start-pack.mjs)`,
      );
    return name;
  };
  const reached = (files) => {
    const seen = new Set();
    const take = (name) => {
      if (seen.has(name)) return;
      seen.add(name);
      for (const { path: next, kind, external } of outputs[name].imports)
        if (kind === "import-statement" && !external) take(next);
    };
    for (const file of files) take(partOf(file));
    return [...seen];
  };
  const first = reached(firstScreen);
  const names = (parts) => parts.map((name) => path.posix.basename(name));
  const pack = reached(behindIt).filter((name) => !first.includes(name));
  return {
    begins: names([...new Set([...behindIt, ...needItEarlier].map(partOf).concat(pack))]),
    pack: names(pack),
  };
}

/** `dir`: the folder with chunks/. The first line says what follows. */
export async function writeStartPack(dir, names, version) {
  const parts = await Promise.all(names.map((name) => readFile(path.join(dir, "chunks", name))));
  const body = Buffer.concat(parts);
  const head = {
    about: "Parts of chunks/, once more in one file: a chat's start on Windows reads them here.",
    version,
    sum: crc32(body),
    parts: names.map((name, at) => [name, parts[at].length]),
  };
  await writeFile(
    path.join(dir, START_PACK),
    Buffer.concat([Buffer.from(`${JSON.stringify(head)}\n`), body]),
  );
}

const headOf = (pack) => JSON.parse(pack.toString("utf8", 0, pack.indexOf(10)));

/** Makes it again from chunks/, after those were changed. */
export async function renewStartPack(dir) {
  const file = path.join(dir, START_PACK);
  if (!existsSync(file)) return;
  const { version, parts } = headOf(await readFile(file));
  await writeStartPack(
    dir,
    parts.map(([name]) => name),
    version,
  );
}

/**
 * What is wrong with the pack of this package; empty when it holds nothing but parts of chunks/, byte for byte, and the
 * launcher will take it.
 */
export async function startPackProblems(dir) {
  const file = path.join(dir, START_PACK);
  if (!existsSync(file)) return [];
  const pack = await readFile(file);
  const problems = [];
  const { version, sum, parts } = headOf(pack);
  let at = pack.indexOf(10) + 1;
  if (crc32(pack.subarray(at)) !== sum) problems.push(`${START_PACK}: its sum is another one`);
  const launcher = await readFile(path.join(dir, "omega-launch.cjs"), "utf8");
  if (!launcher.includes(`useStartPack(__dirname, ${JSON.stringify(version)}, `))
    problems.push(`${START_PACK}: the launcher does not take one of version ${version}`);
  for (const [name, length] of parts) {
    const own = /^[A-Za-z0-9_-]+\.mjs$/.test(name)
      ? await readFile(path.join(dir, "chunks", name)).catch(() => undefined)
      : undefined;
    if (own === undefined || !own.equals(pack.subarray(at, at + length)))
      problems.push(`${START_PACK}: ${name} is not the part that lies in chunks/`);
    at += length;
  }
  if (at !== pack.length)
    problems.push(`${START_PACK}: it holds more or less than its first line says`);
  return problems;
}
