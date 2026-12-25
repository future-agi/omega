import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

/**
 * Pictures in the real `omega chat`, from this source tree (tsx), in a real pseudo-terminal
 * (scripts/tui-e2e/discovery_pty.py), on a fresh machine with the offline echo model: no key, no network.
 * The test plays the terminal: it answers the question for its name the way kitty does.
 */

const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DRIVER = path.join(CLI_ROOT, "scripts", "tui-e2e", "discovery_pty.py");
const TSX_LOADER = createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx");
const NAME_QUERY = "\u001b[>0q";
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Attach a picture in a chat whose terminal has `terminal` in its environment and, at the prompt, says `reply`. */
async function chat(terminal: Readonly<Record<string, string>>, reply: string): Promise<string> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-pictures-pty-"));
  roots.push(root);
  const [home, work, tmp] = ["home", "work", "tmp"].map((name) => path.join(root, name));
  for (const dir of [home!, work!, tmp!]) mkdirSync(dir);
  writeFileSync(path.join(work!, "pixel.png"), PIXEL);
  const spec = {
    argv: [
      process.execPath,
      "--import",
      pathToFileURL(TSX_LOADER).href,
      path.join(CLI_ROOT, "src", "index.ts"),
      "chat",
      "--backend",
      "echo",
      "--no-onboarding",
      "--trust-directory",
      "trusted",
    ],
    cwd: work,
    env: {
      PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: home,
      OMEGA_HOME: path.join(home!, ".omega"),
      OMEGA_BRAIN_DIR: path.join(root, "brain"),
      TMPDIR: `${tmp}/`,
      LANG: "en_US.UTF-8",
      TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
      OMEGA_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_OFFLINE: "1",
      OLLAMA_HOST: "127.0.0.1:9",
      FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
      ...terminal,
    },
    cols: 100,
    rows: 40,
    steps: [
      ["wait", "type a task, or /help", 150],
      ["quiet", 1.5, 20],
      ["send", reply],
      ["send", "what is this @pixel.png"],
      ["quiet", 0.8, 10],
      ["send", "\r"],
      ["quiet", 4, 40],
    ],
  };
  const { stdout } = await promisify(execFile)("python3", ["-I", DRIVER, JSON.stringify(spec)], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return Buffer.from((JSON.parse(stdout) as { raw: string }).raw, "base64").toString("utf8");
}

describe("pictures in the full-screen chat (real PTY, offline echo model)", () => {
  it("asks kitty for its name, keeps the answer out of the prompt and shows an attached picture", async () => {
    const text = await chat(
      { TERM: "xterm-kitty", KITTY_WINDOW_ID: "1" },
      "\\x1bP>|kitty(0.43.1)\\x1b\\\\",
    );
    expect(text.split(NAME_QUERY)).toHaveLength(2);
    expect(text).not.toContain("kitty(0.43.1)");
    expect(text.match(/\u001b_Ga=T,U=1,q=2,f=100,i=\d+,c=1,r=1,m=0;/gu)).toHaveLength(1);
    expect(text).toContain("[image: pixel.png]");
    expect(text).toContain("\u{10EEEE}");
  }, 300_000);

  it("writes nothing new to another terminal", async () => {
    const text = await chat({ TERM: "xterm-256color", TERM_PROGRAM: "WezTerm" }, "");
    expect(text).toContain("what is this");
    for (const added of [NAME_QUERY, "\u001b_G", "\u{10EEEE}", "[image: pixel.png]"]) {
      expect(text.includes(added)).toBe(false);
    }
  }, 300_000);
});
