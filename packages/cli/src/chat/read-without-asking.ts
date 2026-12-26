/**
 * The files of a project that Omega reads without a question: settings, hooks, skills, agents, and the files that tell it what
 * to do. With another version of one of them it could start programs or allow more, and nobody would have been asked. A line that
 * goes to another branch asks here first. The list is closed, and the settings folders are taken whole;
 * read-without-asking.test.ts runs the loaders and fails for a file that is not on it.
 */
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { regExpTest } from "../own-fields.js";
import { exists, placeIn, realPlace } from "./looking-commands.js";

/** Another version of the first can start programs or allow more. The others only tell Omega how to work. */
export type ReadHow = "starts" | "tells";
/** By their way from the top of the project. A folder stands for everything in it. */
const PLACES: ReadonlyMap<string, ReadHow> = new Map([
  [".omega", "starts"],
  [".mcp.json", "starts"],
  ["omega.agent.json", "starts"],
  ["skills-lock.json", "starts"],
  [".claude", "tells"],
  [".agents", "tells"],
  [".cursor", "tells"],
  [".cursorrules", "tells"],
  [".github/copilot-instructions.md", "tells"],
]);
/** Files that tell Omega what to do, in any folder. */
const ORDERS = /(?:^|\/)(?:agents|claude|gemini)(?:\.[^/]+)?\.md$/u;
/** Those at the top, which can be links and can take other files in. */
const ORDERS_AT_TOP = [
  "AGENTS.md",
  "AGENTS.override.md",
  "AGENTS.local.md",
  "CLAUDE.md",
  "GEMINI.md",
  ".cursorrules",
  ".cursor/rules.md",
  ".github/copilot-instructions.md",
  ".omega/instructions.md",
  ".omega/team-policy.md",
];
const RULES = [".omega/rules", ".cursor/rules"];
/** A longer file is no file of instructions. */
const LONGEST = 4 * 1024 * 1024;
/** These name commands that Omega starts by itself, and nobody can say here which files of the project those read. */
const COMMANDS = ["hooks.json", "worktree.json"];
/** So many folders and links are looked at, no more. */
const MOST = 20_000;

/**
 * How Omega reads a file of the project in `root` without a question, by the way of the file from the top. No function when
 * that cannot be told: the project has commands of its own that Omega starts, programs are started from the project itself, a
 * link leads to another computer, or there is too much to look at. `isHere`: whether a path, links followed, is on this computer.
 * `cwd`: where Omega was started; the instruction files of each folder on the way there count as well.
 */
export function readWithoutAsking(
  root: string,
  isHere: (place: string) => boolean,
  searchPath = process.env.PATH ?? "",
  cwd = process.cwd(),
): ((file: string) => ReadHow | undefined) | undefined {
  const top = realPlace(path.resolve(root));
  if (top === undefined || !isHere(path.join(top, ".omega"))) return undefined;
  if (COMMANDS.some((name) => exists(path.join(top, ".omega", name)))) return undefined;
  const places = new Map(PLACES);
  /** Where the link or the entry of the search path at `target` leads, when that is in the project. */
  const add = (target: string, how: ReadHow): string | undefined => {
    const real = realPlace(target);
    const place = real === undefined ? undefined : placeIn(top, real);
    if (place === undefined || places.get(place) === how || places.get(place) === "starts")
      return undefined;
    places.set(place, how);
    return place;
  };
  const ordersHere = [...ORDERS_AT_TOP, ...ordersOnTheWay(top, cwd, isHere)];
  const waiting: [way: string, how: ReadHow][] = [
    ...PLACES,
    ...ordersHere.map((way): [string, ReadHow] => [way, "tells"]),
  ];
  for (const [way, how] of waiting) {
    if (waiting.length > MOST) return undefined;
    const at = path.join(top, way);
    if (!isHere(at)) return undefined;
    const kind = lstatSync(at, { throwIfNoEntry: false });
    if (kind?.isSymbolicLink() === true) {
      const place = add(at, how);
      if (place !== undefined) waiting.push([place, how]);
    } else if (kind?.isDirectory() === true)
      waiting.push(...linksAndFolders(at, way).map((one): [string, ReadHow] => [one, how]));
  }
  const orders = [...ordersHere, ...RULES.flatMap((rules) => filesIn(top, rules))];
  for (const way of orders) {
    if (orders.length > MOST || !isHere(path.join(top, way))) return undefined;
    for (const taken of takenIn(top, way)) {
      if (places.has(taken)) continue;
      if (!isHere(path.join(top, taken))) return undefined;
      places.set(taken, "tells");
      add(path.join(top, taken), "tells");
      orders.push(taken);
    }
  }
  // `./bin` on the search path: Omega finds programs there.
  const programs = searchPath === "" ? [] : searchPath.split(path.delimiter);
  for (const entry of programs.map((one) => path.resolve(top, one)))
    if (isHere(entry)) add(entry, "starts");
  if (places.has(".")) return undefined;
  const all = [...places].map(([place, how]) => ({ place: place.toLowerCase(), how }));
  return (file) => {
    const way = file.toLowerCase();
    // A link in the place of a folder above would lead all of it somewhere else.
    const found = all.filter(
      ({ place }) => way === place || way.startsWith(`${place}/`) || place.startsWith(`${way}/`),
    );
    if (found.some(({ how }) => how === "starts")) return "starts";
    return found.length > 0 || regExpTest(ORDERS, way) ? "tells" : undefined;
  };
}

/** The instruction files of the folders between the top and `cwd`. */
function ordersOnTheWay(
  top: string,
  cwd: string,
  isHere: (place: string) => boolean,
): readonly string[] {
  const real = isHere(cwd) ? realPlace(cwd) : undefined;
  const names = (real === undefined ? undefined : placeIn(top, real))?.split("/") ?? ["."];
  if (names[0] === ".") return [];
  return names.flatMap((_name, at) =>
    ["AGENTS.override.md", "AGENTS.md"].map((file) => [...names.slice(0, at + 1), file].join("/")),
  );
}
/** What a file of instructions takes in, there or not: each line `@FILE`, from the folder of the file. */
function takenIn(top: string, way: string): readonly string[] {
  const file = path.join(top, way);
  try {
    const { size } = statSync(file);
    const text = size > LONGEST ? "" : readFileSync(file, "utf8");
    return text
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("@"))
      .map((line) => line.slice(1).trimEnd().split(path.sep).join("/"))
      .map((name) => path.posix.join(path.posix.dirname(way), name))
      .filter((place) => !regExpTest(/^\.{1,2}(?:\/|$)/u, place));
  } catch {
    return []; // not there
  }
}
function filesIn(top: string, folder: string): readonly string[] {
  try {
    return readdirSync(path.join(top, folder)).map((name) => `${folder}/${name}`);
  } catch {
    return []; // not there
  }
}

/** The links and folders in the folder `at`, by their way from the top. Another repository in there is not the project's. */
function linksAndFolders(at: string, way: string): readonly string[] {
  if (exists(path.join(at, ".git"))) return [];
  try {
    return readdirSync(at, { withFileTypes: true })
      .filter((entry) => entry.isSymbolicLink() || entry.isDirectory())
      .map((entry) => `${way}/${entry.name}`);
  } catch {
    return []; // nobody may read it
  }
}
