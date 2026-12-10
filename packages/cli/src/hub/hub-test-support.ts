/** Test support for the `omega hub` tests: temp folders of entries, a captured io, a tar.gz writer. */
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { scaffoldFiles, writeCast, type HubKind } from "@omega/hub";
import { defaultRepoRoot } from "./hub-runner.js";
import type { HubCommandIo } from "./hub-command.js";

export const REPO_ROOT: string = defaultRepoRoot() ?? (() => {
  throw new Error("the omega hub tests run in an Omega checkout");
})();

/** A temp folder with `hub/` (copies of the named repository entries) and an empty project `work/`. */
export function tempHub(copy: readonly string[] = []): { root: string; hubDir: string; work: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-hub-cli-"));
  const hubDir = path.join(root, "hub");
  const work = path.join(root, "work");
  mkdirSync(hubDir, { recursive: true });
  mkdirSync(work, { recursive: true });
  for (const id of copy) cpSync(path.join(REPO_ROOT, "hub", id), path.join(hubDir, id), { recursive: true });
  return { root, hubDir, work, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Scaffold an entry of `kind` by `author`, with a recording of fixed text (enough for the static rules). */
export function makeEntry(hubDir: string, id: string, kind: HubKind, author = "octocat"): string {
  const dir = path.join(hubDir, id);
  for (const file of scaffoldFiles({ id, kind, author, added: "2026-10-08" })) {
    mkdirSync(path.dirname(path.join(dir, file.rel)), { recursive: true });
    writeFileSync(path.join(dir, file.rel), file.content);
  }
  writeFileSync(path.join(dir, "demo.cast"), writeCast({ id, chunks: [{ at: 0, text: "a fixed line\n" }] }));
  return dir;
}

/**
 * Where tests keep Omega's config and cache unless they name their own: a folder nobody writes, so a
 * real `omega hub login` in the developer's home never turns a local test into a registry one.
 */
export const NO_XDG = path.join(os.tmpdir(), "omega-hub-cli-tests-no-xdg");

/**
 * Where Playwright finds its browsers in `env`, by Playwright's own rule (playwright-core's
 * registry): `PLAYWRIGHT_BROWSERS_PATH` ("0" keeps them in its package; a relative path is resolved
 * against INIT_CWD or the working folder), else `ms-playwright` in the platform cache, which on Linux
 * is `XDG_CACHE_HOME` or `~/.cache`.
 */
export function playwrightBrowsersPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = os.homedir(), cwd = process.cwd()): string {
  const named = env.PLAYWRIGHT_BROWSERS_PATH;
  if (named === "0") return named;
  if (named) return path.resolve(env.INIT_CWD || cwd, named);
  const cache =
    platform === "linux" ? env.XDG_CACHE_HOME || path.join(home, ".cache")
    : platform === "darwin" ? path.join(home, "Library", "Caches")
    : env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  return path.join(cache, "ms-playwright");
}

/**
 * An io that captures stdout, with the env given (no inherited keys). XDG_CONFIG_HOME and
 * XDG_CACHE_HOME point at NO_XDG for Omega's own files; Playwright reads XDG_CACHE_HOME too on Linux,
 * so PLAYWRIGHT_BROWSERS_PATH is pinned to where this environment keeps its browsers, or an entry that
 * opens one (hub check runs local-web-gui and shop-browser-assistant) would find none under NO_XDG.
 */
export function captureIo(extra: Partial<HubCommandIo> & { env?: NodeJS.ProcessEnv } = {}): { io: HubCommandIo; text: () => string } {
  let text = "";
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? os.homedir(),
    XDG_CONFIG_HOME: path.join(NO_XDG, "config"),
    XDG_CACHE_HOME: path.join(NO_XDG, "cache"),
    PLAYWRIGHT_BROWSERS_PATH: playwrightBrowsersPath(),
    ...(extra.env ?? {})
  };
  const io: HubCommandIo = { repoRoot: REPO_ROOT, isTty: false, now: () => "2026-10-08T00:00:00.000Z", today: "2026-10-08", fetch: loopbackOnly, ...extra, env, stdout: (chunk) => void (text += chunk) };
  return { io, text: () => text };
}

/** The tests' default fetch: loopback only, so no test can reach a real registry (or the production default). */
export const loopbackOnly = ((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return Promise.reject(new Error(`a test tried to reach ${url.origin}; tests stay on loopback`));
  return fetch(input, init);
}) as typeof fetch;

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, "0")}\0`;
}

/** A tar header block (ustar) for one member. */
function header(name: string, size: number, type: string, linkname = ""): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  block.write(octal(0o644, 8), 100);
  block.write(octal(0, 8), 108);
  block.write(octal(0, 8), 116);
  block.write(octal(size, 12), 124);
  block.write(octal(0, 12), 136);
  block.write("        ", 148);
  block.write(type, 156);
  block.write(linkname, 157, 100, "utf8");
  block.write("ustar\u000000", 257);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
}

const padded = (data: Buffer) => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);

/** A gzipped tar like codeload.github.com serves: a pax global comment (the commit), then members. */
export function tarGz(members: readonly { path: string; content?: string; type?: "file" | "symlink" }[], commit = "c".repeat(40)): Buffer {
  const record = `comment=${commit}\n`;
  const paxLine = (() => {
    let length = record.length + 3;
    while (`${length} ${record}`.length !== length) length = `${length} ${record}`.length;
    return Buffer.from(`${length} ${record}`);
  })();
  const blocks: Buffer[] = [header("pax_global_header", paxLine.length, "g"), padded(paxLine)];
  for (const member of members) {
    if (member.type === "symlink") blocks.push(header(member.path, 0, "2", "../../etc/passwd"));
    else {
      const data = Buffer.from(member.content ?? "");
      blocks.push(header(member.path, data.length, "0"), padded(data));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
