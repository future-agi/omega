// `omega update` of an npm install on a real Windows: npm without a shell, a copy that a window has open, npm's scripts.
import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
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
import { runRegistryUpdateNpm } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { runPackageManagerUpdate } from "./package-manager-update.js";
import { npmPrefixOf } from "./registry-rollback.js";
import { canStartNpm, npmPackageDir } from "./staged-install.js";

const PACKAGE = "@future-agi/omega";
const START = "node_modules\\@future-agi\\omega\\omega-launch.cjs";
const roots: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    const gone = new Promise((resolve) => child.once("exit", resolve));
    if (child.kill()) await gone;
  }
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** What `npm i -g --prefix` writes on Windows. The program answers `--version`, opens a "chat", or stays open. */
function writeInstall(prefix: string, version: string, { says = version, cmd = "" } = {}): void {
  const dir = npmPackageDir(prefix, PACKAGE);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: PACKAGE, version }));
  writeFileSync(
    path.join(dir, "omega-launch.cjs"),
    `const what = process.argv[2];
    if (what === "stay") setInterval(() => console.log("open ${version}"), 50);
    else console.log(what === "chat" ? "ready" : ${says.startsWith("(") ? says : JSON.stringify(says)});`,
  );
  for (const name of ["omega", "omega.cmd", "omega.ps1"])
    writeFileSync(path.join(prefix, name), `rem ${cmd}\r\n"node" "%dp0%\\${START}" %*\r\n`);
}

function world(version = "1.0.1") {
  // A space and a letter outside ASCII, as in a person's name.
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega Jörg ")));
  roots.push(root);
  const prefix = path.join(root, "npm");
  writeInstall(prefix, version);
  const env = { ...process.env, OMEGA_HOME: path.join(root, "home") };
  const update = async (
    give: (staging: string) => void,
  ): Promise<{ code: number; text: string }> => {
    let text = "";
    const code = await runPackageManagerUpdate({
      args: [],
      io: { env, stdout: { write: (value: string) => ((text += value), true) } },
      env,
      method: { kind: "npm-registry", packageName: PACKAGE, version, prefix },
      seams: {
        fetchLatestVersion: async () => "1.4.0",
        publishedSize: async () => undefined,
        runStep: (step) => {
          if (step.tool === "npm") give(step.prefix);
          return { status: 0 };
        },
      },
    });
    return { code, text };
  };
  const now = (): string =>
    JSON.parse(readFileSync(path.join(npmPackageDir(prefix, PACKAGE), "package.json"), "utf8"))
      .version;
  const left = (): string[] => readdirSync(path.join(prefix, "node_modules", "@future-agi"));
  const script = (): string => readFileSync(path.join(prefix, "omega.cmd"), "utf8");
  return { prefix, update, now, left, script };
}

describe.runIf(process.platform === "win32")("omega update on Windows", () => {
  it("swaps the copy while a window has it open, and leaves nothing behind", async () => {
    const { prefix, update, now, left, script } = world();
    const before = script();
    const open = spawn(process.execPath, [path.join(prefix, START), "stay"], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(open);
    let said = "";
    open.stdout.on("data", (text) => (said += String(text)));
    await new Promise((resolve) => open.stdout.once("data", resolve));
    const { code, text } = await update((staging) => writeInstall(staging, "1.4.0"));
    expect([code, text]).toEqual([0, expect.stringContaining("updated omega 1.0.1 → 1.4.0")]);
    expect([now(), left(), script()]).toEqual(["1.4.0", ["omega"], before]);
    said = "";
    await new Promise((resolve) => open.stdout.once("data", resolve));
    expect(said).toContain("open 1.0.1");
  });

  it("keeps the installed copy and its scripts when the new one does not start in its place", async () => {
    const { update, now, left, script } = world();
    const before = script();
    // It answers beside the installed copy, and no longer in its place.
    const says = '(__dirname.includes(".omega-update-") ? "1.4.0" : "broken")';
    const { code, text } = await update((staging) =>
      writeInstall(staging, "1.4.0", { says, cmd: "new" }),
    );
    expect([code, text]).toEqual([1, expect.stringContaining("did not start from its place")]);
    expect([now(), left(), script()]).toEqual(["1.0.1", ["omega"], before]);
  });

  it("takes npm's scripts of the new version when they differ, and never touches those of another program", async () => {
    const { prefix, update, now, script } = world();
    const { code } = await update((staging) => writeInstall(staging, "1.4.0", { cmd: "new" }));
    expect([code, script()]).toEqual([0, expect.stringContaining("rem new")]);
    writeFileSync(path.join(prefix, "omega.cmd"), "another program");
    const again = await update((staging) => writeInstall(staging, "1.5.0"));
    expect([again.code, again.text]).toEqual([
      1,
      expect.stringContaining("is not the script npm made"),
    ]);
    expect([now(), script()]).toEqual(["1.4.0", "another program"]);
  });

  it("leaves a script alone that the person deleted or wrote anew", async () => {
    const { prefix, update, script } = world();
    writeFileSync(path.join(prefix, "omega"), "my own start");
    rmSync(path.join(prefix, "omega.ps1"));
    const { code } = await update((staging) => writeInstall(staging, "1.4.0", { cmd: "new" }));
    expect([code, script()]).toEqual([0, expect.stringContaining("rem new")]);
    expect(readFileSync(path.join(prefix, "omega"), "utf8")).toBe("my own start");
    expect(existsSync(path.join(prefix, "omega.ps1"))).toBe(false);
  });

  it("takes the copy of a project or of npx for no global one", () => {
    const { prefix } = world();
    const dir = npmPackageDir(prefix, PACKAGE);
    expect(npmPrefixOf(dir, PACKAGE)).toBe(prefix);
    for (const sign of ["package.json", "node_modules\\.package-lock.json"]) {
      writeFileSync(path.join(prefix, sign), "{}");
      expect(npmPrefixOf(dir, PACKAGE), sign).toBeUndefined();
      rmSync(path.join(prefix, sign));
    }
  });

  it("starts npm's own file with this Node", () => {
    const { prefix } = world();
    expect(canStartNpm()).toBe(true);
    const env = {
      ...process.env,
      npm_config_registry: "http://127.0.0.1:9/",
      npm_config_fetch_retries: "0",
    };
    const run = runRegistryUpdateNpm(prefix, PACKAGE, { env, stdio: ["ignore", "pipe", "pipe"] });
    expect([run.errorCode, run.status]).toEqual([undefined, 1]);
    expect(run.stderr).toMatch(/npm error/u);
    expect(existsSync(npmPackageDir(prefix, PACKAGE))).toBe(true);
  }, 60_000);
});
