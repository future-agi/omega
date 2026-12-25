/**
 * @module @omega/hub/template
 *
 * What `omega hub new` writes: the files of `template/<folder>/` for the kind (template/kinds.json),
 * with `{{placeholders}}` filled in. A copy of an existing entry (`--from`) is a remix instead.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { walk } from "./files.mjs";
import { readManifest } from "./manifest.mjs";
import { KINDS, MANIFEST_FILE, PLACEHOLDER_AUTHOR, todayUtc } from "./schema.mjs";

export const TEMPLATE_ROOT = fileURLToPath(new URL("../template/", import.meta.url));

/** The kinds table: per kind, the template folder and the values that fill it. */
export function readKinds(templateRoot = TEMPLATE_ROOT) {
  return JSON.parse(readFileSync(path.join(templateRoot, "kinds.json"), "utf8"));
}

const fill = (text, values) => text.replace(/\{\{(\w+)\}\}/g, (match, key) => (key in values ? values[key] : match));

/**
 * The files of a new entry: `[{ rel, content }]`. `options`: `{ id, kind, author, added }`; the
 * author defaults to the placeholder that `omega hub check` refuses until it is changed.
 */
export function scaffoldFiles({ id, kind = "agent", author = PLACEHOLDER_AUTHOR, added = todayUtc() }, templateRoot = TEMPLATE_ROOT) {
  if (!KINDS.includes(kind)) throw new Error(`unknown kind "${kind}"; one of ${KINDS.join(", ")}`);
  const spec = readKinds(templateRoot)[kind];
  const folder = path.join(templateRoot, spec.folder);
  const values = { id, kind, author, added, title: spec.title, tagline: spec.tagline, emoji: spec.emoji, from: spec.from, to: spec.to, tags: JSON.stringify(spec.tags) };
  return walk(folder).files.map((file) => ({ rel: file.rel, content: fill(readFileSync(file.abs, "utf8"), values) }));
}

/**
 * The files of a remix of `sourceDir`: every file except the recording, with the manifest's `id`
 * and `remix_of` set and `added`, `featured`, `hidden` and every `checked` stamp reset. `remixOf`
 * overrides `remix_of` (a registry remix names `publisher/name@version`); `fields` are set last.
 * The new manifest is text; every copied file is a Buffer of its exact bytes, so images survive.
 * An entry with a `source` folder is refused: its files live outside `sourceDir`, and a community
 * remix cannot point at them, so a copy of the entry folder alone would not run.
 * @param {string} sourceDir
 * @param {{ id: string, author?: string, added?: string, remixOf?: string, fields?: Record<string, unknown> }} options
 * @returns {{ rel: string, content: string | Buffer }[]}
 */
export function remixFiles(sourceDir, { id, author = PLACEHOLDER_AUTHOR, added = todayUtc(), remixOf, fields = {} }) {
  const manifestPath = path.join(sourceDir, MANIFEST_FILE);
  if (!existsSync(manifestPath)) throw new Error(`${sourceDir} has no ${MANIFEST_FILE}`);
  const { manifest: source, findings } = readManifest(sourceDir);
  if (source === null) throw new Error(`${manifestPath}: ${findings[0].message}`);
  const { featured, hidden, source: sourceFolder, ...rest } = source;
  if (typeof sourceFolder === "string") throw new Error(sourceBackedRefusal(typeof source.id === "string" ? source.id : path.basename(sourceDir), sourceFolder));
  const manifest = { ...rest, id, remix_of: remixOf ?? source.id, added, author: { github: author, kind: "community" }, ...fields };
  if (Array.isArray(manifest.models?.live)) manifest.models = { ...manifest.models, live: manifest.models.live.map(({ checked, ...item }) => item) };
  const castRel = typeof source.demo?.cast === "string" ? source.demo.cast : "demo.cast";
  const files = walk(sourceDir).files.filter((file) => file.rel !== castRel && file.rel !== MANIFEST_FILE).map((file) => ({ rel: file.rel, content: readFileSync(file.abs) }));
  return [{ rel: MANIFEST_FILE, content: `${JSON.stringify(manifest, null, 2)}\n` }, ...files];
}

/** Why a source-backed entry cannot be remixed yet, and how to start from it by hand. */
function sourceBackedRefusal(entryId, sourceFolder) {
  const folder = sourceFolder.replace(/\/+$/, "");
  return (
    `${entryId} keeps its files in its source folder "${folder}", outside the entry folder, and a remix cannot copy a source folder yet. Nothing was written. ` +
    `To start from it by hand: copy the entry folder and everything in ${folder}/ into a new entry folder, set id, author and remix_of in its ${MANIFEST_FILE}, ` +
    `remove "source" (only maintainer entries may have one), and change the code to read the copied files from the entry folder.`
  );
}
