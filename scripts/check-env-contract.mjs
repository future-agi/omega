#!/usr/bin/env node
/**
 * `.env.example` is a PROMISE. A developer copies it to `.env` and expects every name in it to
 * change something. This gate fails when a name in that file is read by nothing.
 *
 * Born from a real defect (2026-08-21): `.env.example` listed `OPENAI_API_KEY` and
 * `OMEGA_SANDBOX_IMAGE`, and `docs/public-docs/deployment.md` called them "the two variables the
 * compose path expects". `docker-compose.yml` had no `environment:` block and no `${…}`
 * interpolation, so neither variable reached anything. An operator following the published page got
 * a CLI container with no credentials and a sandbox tag that ignored their setting.
 *
 * A consumer is any of:
 *   - `process.env.NAME` / `env["NAME"]` / `env?.["NAME"]`      (JS/TS, incl. optional chaining)
 *   - `env[IDENT]` where `IDENT` is a constant assigned "NAME"  (the `const FOO_ENV = "NAME"` idiom)
 *   - `$NAME` / `${NAME}` / `${NAME:-default}`                  (shell scripts, Dockerfiles, compose)
 *   - `NAME:` as a compose `environment:` key
 *
 * Deliberately narrow: it judges ONLY the names in `.env.example`. A knob nobody advertised is a
 * different problem; a knob advertised on the front step and wired to nothing is this one.
 *
 * KNOWN GAP, stated so nobody mistakes a pass for more than it is. This gate proves a name is
 * consumed SOMEWHERE. It cannot prove the name is consumed on the PATH the documentation describes.
 * The defect that produced it had two halves and this catches one: `OMEGA_SANDBOX_IMAGE` was read by
 * nothing at all (caught), while `OPENAI_API_KEY` was read by `packages/core/src/models.ts` and
 * merely never forwarded into the compose container (NOT caught — the name looks wired, because it
 * is, just not there). Closing that half needs a per-path check: for every service in
 * `docker-compose.yml`, does the process inside it actually receive what the page says to set?
 * Until that exists, a PASS here means "advertised and consumed", not "advertised and delivered".
 */
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Names declared in `.env.example`, in file order, comments and blanks skipped. */
export function parseEnvExample(text) {
  const names = [];
  for (const line of String(text).split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(trimmed);
    if (match) names.push(match[1]);
  }
  return names;
}

/** Every way a name can legitimately be consumed. Returns true on the first one that matches. */
export function isConsumed(name, text) {
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`(?:process\\.)?env\\??\\.${n}\\b`),
    new RegExp(`(?:process\\.)?env(?:\\?\\.)?\\[\\s*["'\`]${n}["'\`]\\s*\\]`),
    new RegExp(`\\$\\{${n}[}:\\-]`),
    new RegExp(`\\$${n}\\b`),
    new RegExp(`^\\s*${n}\\s*:`, "m"),
  ];
  return patterns.some((pattern) => pattern.test(text));
}

/** `const FOO_ENV = "NAME"` — the indirection that makes a direct search lie. */
export function aliasesFor(name, text) {
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = new Set();
  const declaration = new RegExp(
    `(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=]+)?=\\s*["'\`]${n}["'\`]`,
    "g"
  );
  for (const match of text.matchAll(declaration)) found.add(match[1]);
  return found;
}

function candidateFiles() {
  const out = execFileSync(
    "git",
    // `--others --exclude-standard` too: an untracked file can be the only consumer of a name, and
    // enumerating only the index would report it as unwired.
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "packages", "scripts", "docs", "examples", "docker", "*.yml", "*.yaml", "*.sh", "Dockerfile"],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 }
  );
  return out.split("\0").filter((f) => f.length > 0 && !f.includes("/dist/") && !f.includes("node_modules"));
}

export function findUnwired(names, files, read) {
  const aliases = new Map(names.map((name) => [name, new Set()]));
  const texts = new Map();
  for (const file of files) {
    let text;
    try { text = read(file); } catch { continue; }
    texts.set(file, text);
    for (const name of names) for (const alias of aliasesFor(name, text)) aliases.get(name).add(alias);
  }
  const unwired = [];
  for (const name of names) {
    let consumedBy;
    for (const [file, text] of texts) {
      if (isConsumed(name, text)) { consumedBy = file; break; }
      const indirect = [...aliases.get(name)].some((alias) =>
        new RegExp(`(?:process\\.)?env(?:\\?\\.)?\\[\\s*${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\]`).test(text)
      );
      if (indirect) { consumedBy = `${file} (via alias)`; break; }
    }
    if (consumedBy === undefined) unwired.push(name);
  }
  return unwired;
}

function main() {
  const envExample = path.join(ROOT, ".env.example");
  if (!existsSync(envExample)) {
    process.stdout.write("env-contract: SKIP (no .env.example)\n");
    return;
  }
  const names = parseEnvExample(readFileSync(envExample, "utf8"));
  const files = candidateFiles();
  const unwired = findUnwired(names, files, (f) => readFileSync(path.join(ROOT, f), "utf8"));
  if (unwired.length > 0) {
    process.stderr.write(
      `env-contract: FAIL — .env.example advertises ${unwired.length} name(s) that nothing reads:\n` +
        unwired.map((n) => `  ${n}\n`).join("") +
        "\nEither wire the name to something, or stop advertising it. A developer copies this file\n" +
        "on their first day and expects every line in it to do something.\n"
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`env-contract: PASS (${names.length} advertised names, all consumed; ${files.length} files scanned)\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
