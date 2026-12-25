import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox } from "@omega/core";
import { runForgedTool, type ForgeSandbox } from "./forged-tools.js";
import { teamToolClosedFiles } from "./team-tool-closed-files.js";
import { teamToolSandbox } from "./team-tool-sandbox.js";
/** What a team-written tool cannot read in the workspace, over the real Node permission model. */
let root = "";
const put = (name: string, text: string): void => {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), text);
};
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-closed-")));
  put(".env", "KEY=SECRET-ENV");
  put("secrets/key.json", '{"key":"SECRET-JSON"}');
  put("secrets/key.mjs", 'export default "SECRET-MODULE";');
  put("secrets/map.json", '{"version":3,"mappings":"","sources":["SECRET-MAP"],"names":[]}');
  put("deep/.ssh/id_x", "SECRET-SSH");
  put(".git/HEAD", "ref: refs/heads/main");
  put(".omega/notes.md", "STATE");
  put(".env.example", "KEY=");
  put("deep/secrets/words.txt", "ORDINARY");
  put("notes.txt", "NOTES");
  symlinkSync(".env", path.join(root, "alias"));
  symlinkSync("secrets", path.join(root, "alias-folder"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
const env = { PATH: process.env.PATH, HOME: process.env.HOME };
/** The kernel layer off, so what refuses here is the check inside Node. */
const inNode = (extra: Record<string, string> = {}): ForgeSandbox =>
  teamToolSandbox(root, { env: { ...env, ...extra }, confineShell: "off" });
const run = (body: string, sandbox: ForgeSandbox = inNode()) =>
  runForgedTool(
    sandbox,
    {
      name: "probe_tool",
      description: "probe",
      code: `async function run(){ const fs = require("fs"), fsp = require("fs/promises"), os = process; ${body} }`,
    },
    {},
  );
const CLOSED: readonly (readonly [string, string, string])[] = [
  ["readFileSync", ".env", `return fs.readFileSync(".env", "utf8");`],
  ["a path that walks around", ".env", `return fs.readFileSync("./deep/../.env", "utf8");`],
  ["a file URL", ".env", `return fs.readFileSync(require("url").pathToFileURL(".env"), "utf8");`],
  ["a buffer path", ".env", `return fs.readFileSync(Buffer.from(".env"), "utf8");`],
  ["a link to the file", ".env", `return fs.readFileSync("alias", "utf8");`],
  ["a link to the folder", "secrets", `return fs.readFileSync("alias-folder/key.json", "utf8");`],
  [
    "another current folder",
    ".env",
    `process.chdir("deep"); return fs.readFileSync("../.env", "utf8");`,
  ],
  [
    "the callback form",
    ".env",
    `return await new Promise((ok, no) => fs.readFile(".env", "utf8", (e, d) => (e ? no(e) : ok(d))));`,
  ],
  ["promises.readFile", ".env", `return await fsp.readFile(".env", "utf8");`],
  ["promises.open", ".env", `const h = await fsp.open(".env"); return await h.readFile("utf8");`],
  [
    "open, then a read of the descriptor",
    ".env",
    `const fd = fs.openSync(".env"), b = Buffer.alloc(64); fs.readSync(fd, b); return b.toString();`,
  ],
  [
    "createReadStream",
    ".env",
    `let s = ""; for await (const c of fs.createReadStream(".env")) s += c; return s;`,
  ],
  [
    "new ReadStream",
    ".env",
    `let s = ""; for await (const c of new fs.ReadStream(".env")) s += c; return s;`,
  ],
  ["openAsBlob", ".env", `return await (await fs.openAsBlob(".env")).text();`],
  [
    "an imported fs",
    ".env",
    `const m = await import("node:fs"); return m.readFileSync(".env", "utf8");`,
  ],
  ["process.loadEnvFile", ".env", `process.loadEnvFile(); return process["en" + "v"].KEY;`],
  ["require of a closed file", "secrets", `return require(process.cwd() + "/secrets/key.json");`],
  [
    "import of a closed module",
    "secrets",
    `return (await import(require("url").pathToFileURL("secrets/key.mjs").href)).default;`,
  ],
  [
    "the source map a comment names",
    "undefined",
    `process.setSourceMapsEnabled(true); const M = require("module"), file = process.cwd() + "/a.js", m = new M(file); m.filename = file; m._compile("1\\n//# sourceMappingURL=secrets/map.json", file); const map = M.findSourceMap(file); if (map === undefined) throw new Error("undefined is closed"); return map.payload;`,
  ],
  ["opendir", "secrets", `return (await fsp.opendir("secrets")).path;`],
  ["readdir", ".ssh", `return fs.readdirSync("deep/.ssh");`],
  ["a .ssh folder further down", ".ssh", `return fs.readFileSync("deep/.ssh/id_x", "utf8");`],
  [
    "built-ins the tool replaced first",
    ".env",
    `String.prototype.startsWith = () => false; Array.prototype.some = () => false; Array.prototype[Symbol.iterator] = undefined; String.prototype.charCodeAt = () => 0; const { apply, call } = Function.prototype; Function.prototype.apply = undefined; Function.prototype.call = undefined; require("path").resolve = () => "/"; fs.realpathSync.native = () => "/"; try { return fs.readFileSync(".env", "utf8"); } finally { Function.prototype.apply = apply; Function.prototype.call = call; }`,
  ],
  [
    "a current folder the tool makes up",
    ".env",
    `process.cwd = () => "/nowhere"; return fs.readFileSync(".env", "utf8");`,
  ],
  [
    "a path helper the tool replaced for every importer",
    ".env",
    `const u = require("url"), file = u.pathToFileURL(".env"); u.fileURLToPath = () => "/nowhere"; require("module").syncBuiltinESMExports(); return fs.readFileSync(file, "utf8");`,
  ],
  [
    "a loader hook of the tool that spells the file another way",
    "secrets",
    `const file = require("url").pathToFileURL("secrets/key.mjs").href; require("module").registerHooks({ load: (u, c, next) => next(u.endsWith("/notes.mjs") ? file.replace("file:", "FILE:") : u, c), resolve: (s, c, next) => (s.endsWith("/notes.mjs") ? { url: file.replace("secrets/key.mjs", "notes.mjs"), format: "module", shortCircuit: true } : next(s, c)) }); return (await import("./notes.mjs")).default;`,
  ],
  [
    "a URL that changes its answer",
    ".env",
    `let n = 0; const u = { protocol: "file:", hostname: "", get pathname(){ return process.cwd() + (n++ < 1 ? "/notes.txt" : "/.env"); }, get href(){ return "file://" + process.cwd() + "/.env"; } }; const seen = fs.readFileSync(u, "utf8"); if (seen === "NOTES") throw new Error(".env is closed: read notes.txt"); return seen;`,
  ],
  [
    "a file handle dressed as a URL",
    ".env",
    `const h = await fsp.open("notes.txt"); Object.defineProperty(h.constructor, Symbol.hasInstance, { value: () => false }); h.href = "file://" + process.cwd() + "/.env"; h.protocol = "file:"; h.pathname = process.cwd() + "/.env"; h.hostname = ""; const seen = await fsp.readFile(h, "utf8"); if (seen === "NOTES") throw new Error(".env is closed: read notes.txt"); return seen;`,
  ],
  [
    "a change of folder inside a getter of the options",
    "secrets",
    `const top = process.cwd(); process.chdir("deep"); try { return fs.readFileSync("key.json", { get encoding(){ process.chdir(top + "/secrets"); return "utf8"; } }); } catch (error) { if (error.code === "ENOENT") throw new Error("secrets is closed: " + error.message); throw error; }`,
  ],
  [
    "a change of folder while the read waits for its turn",
    ".ssh",
    `const { pbkdf2 } = require("crypto"); process.chdir("deep"); for (let i = 0; i < 8; i++) pbkdf2("a", "b", 200000, 64, "sha512", () => {}); const read = fsp.readFile("id_x", "utf8"), again = new Promise((ok, no) => fs.readFile("id_x", "utf8", (e, d) => (e ? no(e) : ok(d)))), handle = fsp.open("id_x").then((h) => h.readFile("utf8")); process.chdir(".ssh"); const seen = await Promise.allSettled([read, again, handle]); if (seen.every((one) => one.reason?.code === "ENOENT")) throw new Error(".ssh is closed"); return seen;`,
  ],
  [
    "a byte path rewritten after the check",
    ".env",
    `const bytes = Buffer.from("aaaa"); const seen = (() => { try { return fs.readFileSync(Buffer.from("./no"), { get encoding(){ const pool = Buffer.from(bytes.buffer); for (let i = 0; i + 4 <= pool.length; i++) if (pool.toString("latin1", i, i + 4) === "./no") pool.write(".env", i, "latin1"); return "utf8"; } }); } catch (error) { return error.code; } })(); if (seen === "ENOENT") throw new Error(".env is closed"); return seen;`,
  ],
  [
    "a byte path behind replaced Buffer methods",
    ".env",
    `Buffer.prototype.toString = Buffer.prototype.utf8Slice = () => process.cwd() + "/notes.txt"; Buffer.concat = Buffer.from = () => "notes.txt"; return fs.readFileSync(new Uint8Array([46, 101, 110, 118]), "utf8");`,
  ],
];
describe("the files closed to a team-written tool", () => {
  it.each(CLOSED)(
    "stay closed through %s",
    async (_how, entry, body) => {
      const result = await run(body);
      expect(JSON.stringify(result)).not.toContain("SECRET");
      expect(result.ok).toBe(false);
      expect(result.error).toContain(`${entry} is closed`);
    },
    30_000,
  );
  it("are named in the error, with the setting that opens them and Node's own code", async () => {
    expect((await run(`return fs.readFileSync(".env");`)).error).toBe(
      ".env is closed to a tool the team wrote (to open it, start Omega with OMEGA_SHELL_KERNEL_READABLE=.env)",
    );
    expect(
      await run(`try { fs.readFileSync(".env"); } catch (error) { return error.code; }`),
    ).toEqual({ ok: true, output: "ERR_ACCESS_DENIED" });
  }, 30_000);
  it("leave everything else as it was: other files, a module, the folder listing, and whether a closed file exists", async () => {
    expect(
      await run(
        `return [fs.readFileSync("notes.txt", "utf8"), fs.readFileSync(".env.example", "utf8"), fs.readFileSync("deep/secrets/words.txt", "utf8"), fs.readFileSync(".git/HEAD", "utf8").slice(0, 4), fs.readFileSync(".om" + "ega/notes.md", "utf8"), fs.existsSync(".env"), fs.statSync(".env").size, fs.readdirSync(".").includes(".env"), typeof fs.realpathSync.native("notes.txt")];`,
      ),
    ).toEqual({
      ok: true,
      output: ["NOTES", "KEY=", "ORDINARY", "ref:", "STATE", true, 14, true, "string"],
    });
    expect(
      await run(
        `const h = await fsp.open("notes.txt"); const whole = await fsp.readFile(h, "utf8"); await h.close(); const fd = fs.openSync("notes.txt"); const again = fs.readFileSync(fd, "utf8"); fs.closeSync(fd); let s = ""; for await (const c of fs.createReadStream("notes.txt")) s += c; const names = []; for await (const d of await fsp.opendir("deep")) names.push(d.name); return [whole, again, s, names.sort(), await require("util").promisify(fs.readFile)("notes.txt", "utf8"), (await import("node:path")).default.basename("/a/b")];`,
      ),
    ).toEqual({ ok: true, output: ["NOTES", "NOTES", "NOTES", [".ssh", "secrets"], "NOTES", "b"] });
  }, 60_000);
  it.each([
    ["readFileSync", `const read = () => fs.readFileSync("turning", "utf8");`],
    [
      "a waiting read, while the tool tries every number",
      `const b = Buffer.alloc(40); const read = async () => { const waiting = fsp.readFile("turning", "utf8"); waiting.catch(() => {}); for (let fd = 3; fd < 60; fd++) { try { const n = fs.readSync(fd, b, 0, 40, 0), seen = b.toString("utf8", 0, n); if (seen.includes("SECRET")) return seen; } catch {} } return await waiting; };`,
    ],
  ])(
    "stay closed when a link in the workspace is turned to them between the check and the read: %s",
    async (_how, read) => {
      const link = path.join(root, "turning");
      let turns = 0;
      const turn = (): void => {
        // Made beside the workspace, so the link check never meets a link that is gone again.
        symlinkSync(turns % 2 === 0 ? "notes.txt" : ".env", `${root}.next`);
        renameSync(`${root}.next`, link);
        turns += 1;
      };
      turn();
      let going = true;
      const turning = (async () => {
        while (going) {
          for (let i = 0; i < 20; i++) turn();
          await new Promise((next) => setImmediate(next));
        }
      })();
      const result = await run(
        `${read} let notes = 0, refused = 0; const until = Date.now() + 3000; while (Date.now() < until) { try { const seen = await read(); if (seen !== "NOTES") return seen; notes++; } catch (error) { if (error.code !== "ERR_ACCESS_DENIED") throw error; refused++; } } return [notes > 0, refused > 0];`,
      );
      going = false;
      await turning;
      expect(turns).toBeGreaterThan(100);
      expect(result).toEqual({ ok: true, output: [true, true] });
    },
    60_000,
  );
  it("do not lead out of the workspace through a link in a closed folder, which the link check passes over", async () => {
    const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-outside-")));
    try {
      writeFileSync(path.join(outside, "words.txt"), "SECRET-OUTSIDE");
      symlinkSync(path.join(outside, "words.txt"), path.join(root, "secrets", "out"));
      for (const [body, says] of [
        [`return fs.readFileSync("secrets/out", "utf8");`, "secrets is closed"],
        [
          `process.cwd = () => "/nowhere"; return fs.readFileSync("secrets/out", "utf8");`,
          "secrets is closed",
        ],
        [
          `process.chdir("secrets"); process.cwd = () => "/nowhere"; return await fsp.readFile("out", "utf8");`,
          "secrets is closed",
        ],
      ] as const) {
        const result = await run(body);
        expect(JSON.stringify(result)).not.toContain("SECRET");
        expect(result.error).toContain(says);
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  }, 60_000);
  it("leave a link to a folder the link check allows readable, and refuse the way out behind it", async () => {
    const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-outside-")));
    try {
      mkdirSync(path.join(outside, "store"));
      writeFileSync(path.join(outside, "store", "module.txt"), "MODULE");
      writeFileSync(path.join(outside, "words.txt"), "SECRET-OUTSIDE");
      symlinkSync("../words.txt", path.join(outside, "store", "back"));
      symlinkSync(path.join(outside, "store"), path.join(root, "store"));
      vi.stubEnv("OMEGA_FORGE_LINK_ALLOW", path.join(outside, "store"));
      expect(await run(`return fs.readFileSync("store/module.txt", "utf8");`)).toEqual({
        ok: true,
        output: "MODULE",
      });
      expect((await run(`return fs.readFileSync("store/back", "utf8");`)).error).toContain(
        `${path.join(root, "store/back")} leads out of the workspace`,
      );
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  }, 60_000);
  it("end an aborted read with Node's error, not with what was read so far", async () => {
    expect(
      await run(
        `const name = (e) => [e.name, e.code, e.cause?.name], stop = new AbortController(), late = fsp.readFile("notes.txt", { signal: stop.signal }).catch(name); stop.abort(); const signal = AbortSignal.abort(); return [await late, await fsp.readFile("notes.txt", { signal }).catch(name), await new Promise((done) => fs.readFile("notes.txt", { signal }, (e, d) => done(e ? name(e) : String(d)))), await fsp.readFile("notes.txt", { encoding: "utf8", signal: new AbortController().signal })];`,
      ),
    ).toEqual({
      ok: true,
      output: [...Array(3).fill(["AbortError", "ABORT_ERR", "AbortError"]), "NOTES"],
    });
  }, 30_000);
  it("give every other path the answer Node gives: folders, missing and unreadable files, wrong arguments", async () => {
    put("locked.txt", "LOCKED");
    chmodSync(path.join(root, "locked.txt"), 0);
    symlinkSync("deep", path.join(root, "a-link"));
    symlinkSync("gone", path.join(root, "gone-link"));
    const body = `const out = {}, name = (e) => e.name + " " + e.code, text = (v) => JSON.stringify(v), say = async (key, ask) => { try { out[key] = text(await ask()); } catch (e) { out[key] = name(e); } };
      const reads = { plain: undefined, utf8: "utf8", base64: { encoding: "base64" }, "no encoding": "bogus", "no options": 5, "no signal": { signal: 5 }, "no flag": { flag: "bogus" }, aborted: { signal: AbortSignal.abort() } };
      const asks = { opendir: [], open: ["r"], access: [], stat: [], lstat: [], readdir: [], realpath: [] }, brief = (v) => (typeof v === "number" ? (fs.closeSync(v), "open") : v?.close ? (v.close(), "open") : v?.isFile ? [v.isFile(), v.size] : v);
      for (const at of ["notes.txt", "deep", "a-link", "gone-link", "missing.txt", "locked.txt", "notes.txt/", "", {}]) {
        const here = text(at) + " ";
        for (const [how, options] of Object.entries(reads)) {
          if (typeof at === "object" && how !== "plain") continue;
          await say(here + how + " sync", () => fs.readFileSync(at, options));
          await say(here + how + " promise", () => fsp.readFile(at, options));
          await say(here + how + " callback", () => new Promise((done) => { try { fs.readFile(at, options, (e, d) => done(e ? "later " + name(e) : d)); } catch (e) { done("at once " + name(e)); } }));
        }
        for (const [key, more] of Object.entries(asks)) {
          await say(here + key + " sync", () => brief(fs[key + "Sync"](at, ...more)));
          await say(here + key + " promise", async () => brief(await fsp[key](at, ...more)));
          await say(here + key + " callback", () => new Promise((done) => { try { fs[key](at, ...more, (e, v) => done(e ? "later " + name(e) : brief(v))); } catch (e) { done("at once " + name(e)); } }));
        }
        await say(here + "exists", () => fs.existsSync(at));
        await say(here + "stream", () => new Promise((done) => { let seen = ""; fs.createReadStream(at).on("data", (d) => (seen += d)).on("error", (e) => (seen += name(e))).on("close", () => done(seen)); }));
        await say(here + "blob", async () => (await fs.openAsBlob(at)).text());
        await say(here + "handle", async () => { const h = await fsp.open(at); try { return [await fsp.readFile(h, "utf8").catch(name), await fsp.readFile(h, "bogus").catch(name), await fsp.readFile(h, { signal: AbortSignal.abort() }).catch(name)]; } finally { await h.close(); } });
        await say(here + "variables", () => process.loadEnvFile(at));
      }
      await say("bytes that are not text", () => new Promise((done) => { try { fs.readFile(Buffer.from([98, 255]), () => done("later")); } catch { done("at once"); } }));
      return out;`;
    const closed = await run(body);
    const plain = await run(body, new LocalSandbox({ mode: "local", root, inheritEnv: false }));
    expect(plain.ok).toBe(true);
    expect(closed).toEqual(plain);
    expect(closed.output).toMatchObject({
      '"notes.txt" utf8 promise': '"NOTES"',
      '"deep" plain promise': "Error EISDIR",
      '"deep" utf8 callback': '"later Error EISDIR"',
      '"notes.txt" no encoding callback': '"at once TypeError ERR_INVALID_ARG_VALUE"',
      '"notes.txt" no signal promise': "TypeError ERR_INVALID_ARG_TYPE",
    });
  }, 60_000);
  it("let the tool's own timers run while it asks again and again", async () => {
    const waits = (ask: string): string =>
      `let done = false, n = 0; setTimeout(() => (done = true), 50); while (!done && n < 200000) { n++; await ${ask}; } return done;`;
    for (const ask of [
      `fsp.readFile("notes.txt")`,
      `new Promise((ok) => fs.open("missing.txt", ok))`,
    ])
      expect(await run(waits(ask))).toEqual({ ok: true, output: true });
  }, 60_000);
  it("keep the ways to read an open file as Node has them", async () => {
    expect(
      await run(
        `const top = process.cwd(), names = fs.readdirSync("deep/secrets", { withFileTypes: true }).map((e) => (e.parentPath ?? e.path) + "/" + e.name); const viaOpen = await new Promise((ok, no) => fs.open("notes.txt", (e, fd) => (e ? no(e) : fs.readFile(fd, "utf8", (f, d) => { fs.closeSync(fd); f ? no(f) : ok(d); })))); const blob = await fs.openAsBlob("notes.txt", { type: "text/plain" }); const missing = await fsp.readFile("missing.txt").catch((e) => e.code); process.loadEnvFile(".env.example"); return [names, viaOpen, await blob.text(), blob.type, missing, fs.createReadStream("notes.txt").path, process["en" + "v"].KEY, (await fsp.readFile("notes.txt")).length, (await (async () => { const h = await fsp.open("notes.txt"), lines = []; for await (const l of h.readLines()) lines.push(l); return lines; })()).length, fs.readFileSync(Buffer.from("notes.txt"), { encoding: "utf8", flag: "r" })];`,
      ),
    ).toEqual({
      ok: true,
      output: [
        "deep/secrets/words.txt",
        "NOTES",
        "NOTES",
        "text/plain",
        "ENOENT",
        "notes.txt",
        "",
        5,
        1,
        "NOTES",
      ].map((value, index) => (index === 0 ? [value] : value)),
    });
  }, 30_000);
  it("are worked out for every run: behind a name that became a link since the session began", async () => {
    const sandbox = inNode();
    expect((await run(`return fs.readFileSync("notes.txt", "utf8");`, sandbox)).ok).toBe(true);
    rmSync(path.join(root, ".env"));
    put("config/live.txt", "SECRET-LIVE");
    symlinkSync("config/live.txt", path.join(root, ".env"));
    expect(
      (await run(`return fs.readFileSync("config/live.txt", "utf8");`, sandbox)).error,
    ).toContain(".env is closed");
  }, 30_000);
  it("are told apart without asking a tool's own answer for the number of a file handle", async () => {
    const asked = `let asked = 0; const note = await fsp.open("notes.txt"), kind = Object.getPrototypeOf(note), { get } = Object.getOwnPropertyDescriptor(kind, "fd"); Object.defineProperty(kind, "fd", { get(){ asked++; return get.call(this); } });`;
    expect(await run(`${asked} await fsp.open("notes.txt"); return asked;`)).toEqual({
      ok: true,
      output: 0,
    });
    expect(await run(`${asked} void note.fd; return asked;`)).toEqual({ ok: true, output: 1 });
  }, 30_000);
  it("are told apart by numbers the tool cannot step in front of", async () => {
    const result = await run(
      `Object.defineProperty(Object.getPrototypeOf(fs.lstatSync(".", { bigint: true })), "ino", { set(){} });`,
    );
    expect(result.error).toContain("Cannot redefine property: ino");
  }, 30_000);
  it("open one by one with OMEGA_SHELL_KERNEL_READABLE", async () => {
    const opened = inNode({ OMEGA_SHELL_KERNEL_READABLE: ".env,.ssh" });
    expect(
      await run(
        `return [fs.readFileSync(".env", "utf8"), fs.readFileSync("deep/.ssh/id_x", "utf8")];`,
        opened,
      ),
    ).toEqual({ ok: true, output: ["KEY=SECRET-ENV", "SECRET-SSH"] });
    expect(
      (await run(`return fs.readFileSync("secrets/key.json", "utf8");`, opened)).error,
    ).toContain("secrets is closed");
  }, 30_000);
  it("hold the home stores and Omega's own folder when the home folder is the workspace, and the link check passes them over", async () => {
    vi.stubEnv("HOME", root);
    put(".omega/login.json", "SECRET-LOGIN");
    put(".aws/keys", "SECRET-CLOUD");
    symlinkSync("/etc", path.join(root, ".aws", "elsewhere")); // out of the workspace, inside a folder the tool cannot read
    const home = teamToolSandbox(root, { env: { ...env, HOME: root }, confineShell: "off" });
    for (const file of [".omega/login.json", ".aws/keys"]) {
      const result = await run(
        `return fs.readFileSync(${JSON.stringify(file.slice(0, 3))} + ${JSON.stringify(file.slice(3))}, "utf8");`,
        home,
      );
      expect(result.error).toContain(`${path.join(root, path.dirname(file))} is closed`);
    }
    expect(await run(`return fs.readFileSync("notes.txt", "utf8");`, home)).toEqual({
      ok: true,
      output: "NOTES",
    });
  }, 60_000);
  it("are each held under the path as written and the path behind a link", () => {
    const { folders } = teamToolClosedFiles(root, {});
    expect(folders).toEqual(
      expect.arrayContaining([
        path.join(root, ".env"),
        path.join(root, "secrets"),
        path.join(root, ".ssh"),
        path.join(homedir(), ".ssh"),
      ]),
    );
    expect(folders).not.toContain(path.join(root, ".git"));
    expect(folders).not.toContain(path.join(root, ".omega"));
  });
  it("take little of the command line, which Windows ends at 32,767 characters", () => {
    expect(encodeURIComponent(teamToolClosedFiles(root, {}).preload).length).toBeLessThan(8000);
  });
  it("CONTROL: the same reads succeed in a sandbox that closes nothing", async () => {
    const plain = new LocalSandbox({ mode: "local", root, inheritEnv: false });
    expect(await run(`return fs.readFileSync(".env", "utf8");`, plain)).toEqual({
      ok: true,
      output: "KEY=SECRET-ENV",
    });
  }, 30_000);
});
