// `omega update` and `omega update rollback` of an npm install with the real npm, on every system CI has: npm fills both
// versions from a registry on this computer, and the commands npm wrote are started as a person starts them.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runRegistryRollbackNpm } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { npmPackageDir } from "./ready-copy.js";
import { readUpdateCheckState } from "./start-notice.js";
import { runUpdateCommand } from "./update-command.js";

const PACKAGE = "@future-agi/omega";
const ON_WINDOWS = process.platform === "win32";
let registry: ChildProcess | undefined;
let root = "";
afterEach(async () => {
  if (registry?.kill()) await once(registry, "exit");
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** npm is waited for without a break, so the registry is a program of its own. */
const REGISTRY = `
const { readFileSync } = require("node:fs");
const list = JSON.parse(readFileSync("list.json", "utf8"));
const server = require("node:http").createServer((request, response) => {
  const base = "http://127.0.0.1:" + server.address().port + "/";
  const file = /^\\/([\\w.-]+\\.tgz)$/.exec(request.url);
  if (file) return response.end(readFileSync(file[1]));
  if (decodeURIComponent(request.url) !== "/${PACKAGE}") return response.writeHead(404).end("{}");
  const versions = {};
  for (const { manifest, tarball, integrity } of list)
    versions[manifest.version] = { ...manifest, dist: { tarball: base + tarball, integrity } };
  const latest = list.at(-1).manifest.version;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ name: "${PACKAGE}", "dist-tags": { latest }, versions }));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
`;

function publish(dir: string, version: string) {
  const manifest = { name: PACKAGE, version, bin: { omega: "omega-launch.cjs" } };
  mkdirSync(path.join(dir, version, "package"), { recursive: true });
  const write = (name: string, text: string): void =>
    writeFileSync(path.join(dir, version, "package", name), text);
  write("package.json", JSON.stringify(manifest));
  write(
    "omega-launch.cjs",
    `#!/usr/bin/env node\nconsole.log(process.argv[2] === "chat" ? "ready" : "${version}");\n`,
  );
  const tarball = `omega-${version}.tgz`;
  // A name without a drive: some tar programs on Windows read "C:" as another computer.
  execFileSync("tar", ["-czf", `../${tarball}`, "package"], {
    cwd: path.join(dir, version),
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  const bytes = readFileSync(path.join(dir, tarball));
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  return { manifest, tarball, integrity };
}

it("updates and goes back with the real npm, and leaves nothing of either behind", async () => {
  // A space and a letter outside ASCII, as in a person's name.
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega Jörg ")));
  const served = path.join(root, "registry");
  mkdirSync(served);
  const list = ["1.0.1", "1.4.0"].map((version) => publish(served, version));
  writeFileSync(path.join(served, "list.json"), JSON.stringify(list));
  registry = spawn(process.execPath, ["-e", REGISTRY], {
    cwd: served,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [port] = await once(registry.stdout as NodeJS.ReadableStream, "data");
  const prefix = path.join(root, "npm");
  mkdirSync(prefix);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OMEGA_HOME: path.join(root, "home"),
    npm_config_registry: `http://127.0.0.1:${String(port).trim()}/`,
    npm_config_cache: path.join(root, "cache"),
    npm_config_userconfig: path.join(root, "npmrc"),
    npm_config_update_notifier: "false",
  };
  const first = runRegistryRollbackNpm(prefix, PACKAGE, "1.0.1", {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  expect([first.status, first.stderr]).toEqual([0, expect.any(String)]);

  const omega = async (args: readonly string[], version: string) => {
    let text = "";
    const io = {
      env,
      stdout: {
        write: (value: string) => {
          text += value;
          return true;
        },
      },
    };
    const code = await runUpdateCommand(
      args,
      io,
      { kind: "npm-registry", packageName: PACKAGE, version, prefix },
      {
        registryPackageRoot: npmPackageDir(prefix, PACKAGE),
        packageManager: {
          fetchLatestVersion: async () => "1.4.0",
          publishedSize: async () => undefined,
        },
      },
    );
    return { code, text };
  };
  /** What `omega --version` says when a person types it. */
  const typed = (): string =>
    ON_WINDOWS
      ? execFileSync(`"${path.join(prefix, "omega.cmd")}" --version`, {
          shell: true,
          encoding: "utf8",
        }).trim()
      : execFileSync(path.join(prefix, "bin", "omega"), ["--version"], { encoding: "utf8" }).trim();
  const beside = (): string[] => readdirSync(path.dirname(npmPackageDir(prefix, PACKAGE)));
  expect(typed()).toBe("1.0.1");

  const updated = await omega(["--yes"], "1.0.1");
  expect(updated).toEqual({
    code: 0,
    text: expect.stringContaining("updated omega 1.0.1 → 1.4.0"),
  });
  expect([typed(), beside()]).toEqual(["1.4.0", ["omega"]]);

  const back = await omega(["rollback", "--yes"], "1.4.0");
  expect(back).toEqual({ code: 0, text: expect.stringContaining("rolled back to 1.0.1") });
  expect([typed(), beside()]).toEqual(["1.0.1", ["omega"]]);
  expect(readUpdateCheckState(env)?.skippedVersion).toBe("1.4.0"); // no update by itself brings it back
}, 120_000);
