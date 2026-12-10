// The user-facing sources the install test runs, copied out of the repository into an empty project
// with their @omega/* imports mapped to the published names (the same mapping as the packages:
// coordinates.mjs). These are the documented quickstart, three keyless cookbooks, and a Studio project
// with the `router` entry. Only import specifiers change; the code is otherwise byte-for-byte the repo's.

import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { mapSpecifier } from "../coordinates.mjs";

export const QUICKSTART_FILES = ["hello.ts", "hello-no-key.ts", "show-trace.ts"];
export const COOKBOOKS = ["01-first-agent", "02-tool-calling-agent", "23-session-memory-assistant"];
export const STUDIO_ENTRY = "router";

/** Map `@omega/*` in import positions of a small, known example file. */
export function mapExampleImports(dist, text) {
  return text.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(@omega\/[a-z0-9-]+(?:\/[A-Za-z0-9._/-]+)?)\2/g, (_, lead, quote, specifier) => `${lead}${quote}${mapSpecifier(dist, specifier)}${quote}`);
}

async function copyMapped(dist, from, to) {
  await mkdir(path.dirname(to), { recursive: true });
  const text = await readFile(from, "utf8");
  const mapped = mapExampleImports(dist, text);
  if (/["']@omega\//.test(mapped.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, ""))) throw new Error(`${from} still names an @omega/* package after mapping`);
  await writeFile(to, mapped);
}

/** The documented output of `command` in a docs page (`<!-- output-of: command -->` then a code block). */
export function documentedOutput(markdown, command) {
  const marker = `<!-- output-of: ${command} -->`;
  const at = markdown.indexOf(marker);
  if (at === -1) throw new Error(`no documented output for: ${command}`);
  const block = /```[a-z]*\n([\s\S]*?)\n```/.exec(markdown.slice(at + marker.length));
  if (!block) throw new Error(`the documented output for ${command} has no code block`);
  return block[1];
}

/** Copy the quickstart into `<project>/quickstart` and return what the docs say it prints. */
export async function writeQuickstart(dist, { sourceRoot, project }) {
  const from = path.join(sourceRoot, "examples", "docs", "get-started");
  for (const file of QUICKSTART_FILES) await copyMapped(dist, path.join(from, file), path.join(project, "quickstart", file));
  const page = await readFile(path.join(sourceRoot, "docs", "public-docs", "get-started", "quickstart.md"), "utf8");
  return {
    hello: documentedOutput(page, "node --import tsx examples/docs/get-started/hello-no-key.ts"),
    trace: documentedOutput(
      page,
      "OMEGA_TRACE_FILE=.omega/hello-trace.json node --import tsx examples/docs/get-started/hello-no-key.ts > /dev/null && node --import tsx examples/docs/get-started/show-trace.ts"
    )
  };
}

/** Copy the cookbooks (and their shared harness) into `<project>/cookbook`. */
export async function writeCookbooks(dist, { sourceRoot, project }) {
  const from = path.join(sourceRoot, "examples", "cookbook");
  for (const dir of ["_shared", ...COOKBOOKS]) {
    for (const file of await readdir(path.join(from, dir))) {
      const source = path.join(from, dir, file);
      const target = path.join(project, "cookbook", dir, file);
      if (file.endsWith(".mjs")) await copyMapped(dist, source, target);
      else await cp(source, target);
    }
  }
  return COOKBOOKS.map((dir) => path.join(project, "cookbook", dir, "index.test.mjs"));
}

/** A Studio project with the fixture's `router` entry: what `omega dev` serves in the test. */
export async function writeStudioProject(dist, { sourceRoot, project }) {
  const fixture = path.join(sourceRoot, "packages", "studio", "fixtures", "studio-fixture");
  const manifest = JSON.parse(await readFile(path.join(fixture, "omega.studio.json"), "utf8"));
  const entry = manifest.entries.find((candidate) => candidate.id === STUDIO_ENTRY);
  if (!entry) throw new Error(`the Studio fixture has no ${STUDIO_ENTRY} entry`);
  const dir = path.join(project, "studio");
  await copyMapped(dist, path.join(fixture, entry.module), path.join(dir, entry.module));
  await writeFile(path.join(dir, "omega.studio.json"), `${JSON.stringify({ name: "install-test-studio", entries: [entry] }, null, 2)}\n`);
  return dir;
}
