import { dockerOk, type DockerRunner } from "./docker-runner.js";

/** The store files a revision's Studio store can have in the run-store volume (dockerfile.ts STORE_IN_IMAGE and SQLite's side files). */
export const RUN_STORE_FILES = ["studio.sqlite", "studio.sqlite-wal", "studio.sqlite-shm", "studio.sqlite-journal"] as const;
/** Where a managed adoption keeps the old revision's store, inside the run-store volume, until the adoption commits or is undone. */
export const RUN_STORE_COPY_DIR = ".omega-adoption-store-copy";

/**
 * Run as `node -e RUN_STORE_COPY_SCRIPT <save|restore|discard> <dir>` (in a helper container, `<dir>` = /data).
 * - save: copy the store files that exist (regular files only) and then write complete.json naming them. It refuses when a
 *   complete copy is already there, because that copy was never put back and is the only store from before.
 * - restore: needs complete.json. It removes the current store files, copies back exactly the named ones (mode and owner
 *   kept), and only then removes the copy.
 * - discard: removes the copy.
 */
export const RUN_STORE_COPY_SCRIPT = `"use strict";
const fs = require("node:fs"), path = require("node:path");
const [mode, dir] = process.argv.slice(1);
const FILES = ${JSON.stringify(RUN_STORE_FILES)};
const copy = path.join(dir, ${JSON.stringify(RUN_STORE_COPY_DIR)}), done = path.join(copy, "complete.json");
const stat = (file) => { try { return fs.lstatSync(file); } catch (error) { if (error.code === "ENOENT") return undefined; throw error; } };
const put = (from, to, st) => {
  if (!st.isFile()) throw new Error("Not a regular file: " + from);
  fs.copyFileSync(from, to);
  fs.chownSync(to, st.uid, st.gid);
  fs.chmodSync(to, st.mode & 0o777);
};
if (mode === "save") {
  if (stat(done) !== undefined) throw new Error("An earlier store copy was never put back; it is kept in " + copy);
  fs.rmSync(copy, { recursive: true, force: true });
  fs.mkdirSync(copy, { mode: 0o700 });
  const present = [];
  for (const name of FILES) {
    const st = stat(path.join(dir, name));
    if (st === undefined) continue;
    put(path.join(dir, name), path.join(copy, name), st);
    present.push(name);
  }
  fs.writeFileSync(done, JSON.stringify(present), { mode: 0o600 });
} else if (mode === "restore") {
  const present = JSON.parse(fs.readFileSync(done, "utf8"));
  if (!Array.isArray(present) || present.some((name) => !FILES.includes(name))) throw new Error("Invalid store copy");
  for (const name of present) { const st = stat(path.join(copy, name)); if (st === undefined || !st.isFile()) throw new Error("Incomplete store copy"); }
  for (const name of FILES) fs.rmSync(path.join(dir, name), { force: true });
  for (const name of present) put(path.join(copy, name), path.join(dir, name), fs.lstatSync(path.join(copy, name)));
  fs.rmSync(copy, { recursive: true, force: true });
} else if (mode === "discard") {
  fs.rmSync(copy, { recursive: true, force: true });
} else throw new Error("Unknown store copy mode");
`;

/** Runs the store copy in a throwaway container of `image` with the run-store volume at /data: no network, as root (the store's files belong to the serving user). */
export async function runStoreCopy(docker: DockerRunner, volume: string, image: string, mode: "save" | "restore" | "discard"): Promise<void> {
  await dockerOk(docker, ["run", "--rm", "--network", "none", "--user", "0:0", "--volume", `${volume}:/data`, "--entrypoint", "node", image,
    "-e", RUN_STORE_COPY_SCRIPT, mode, "/data"]);
}
