import { mkdtemp, readFile, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initCommand } from "./init-command.js";

describe("omega init's next steps on Windows run in Windows PowerShell and cmd.exe", () => {
  let root: string;
  beforeEach(async () => {
    root = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-init-win-steps-")));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function init(args: readonly string[]): Promise<string> {
    let out = "";
    await initCommand(args, {
      platform: "win32",
      sandboxNetworkHost: {
        platform: "win32",
        probeDocker: () => ({ usable: false, reason: "no docker executable on PATH" }),
      },
      stdout: {
        write: (chunk) => {
          out += chunk;
        },
      },
      stderr: { write: () => undefined },
    });
    return out;
  }

  it("the Python starter: one command a line, python and .venv\\Scripts, in the receipt and the README", async () => {
    const target = path.join(root, "py");
    const out = await init([target, "--template", "langgraph-python"]);
    expect(out).toContain(
      [
        "  uv venv --python 3.12",
        "  uv pip install -r requirements.txt",
        "  omega dev",
        "Without uv, in place of the two uv commands (Python 3.12):",
        "  python -m venv .venv",
        "  .venv\\Scripts\\python -m pip install -r requirements.txt",
        "",
      ].join("\n"),
    );
    const readme = await readFile(path.join(target, "README.md"), "utf8");
    expect(readme).toContain(
      "1. Create the environment: `uv venv --python 3.12`, then `uv pip install -r requirements.txt`\n",
    );
    expect(readme).toContain(
      "`python -m venv .venv`, then `.venv\\Scripts\\python -m pip install -r requirements.txt`.\n2. Open Studio",
    );
    for (const text of [out, readme])
      expect(text).not.toMatch(/&&|python3|\.venv\/bin|apt install/u);
  });

  it("the default project's README runs the install and omega dev as two commands", async () => {
    const target = path.join(root, "demo");
    await init([target]);
    const line = (await readFile(path.join(target, "README.md"), "utf8"))
      .split("\n")
      .find((text) => text.startsWith("Run it: "));
    expect(line).toMatch(/^Run it: `p?npm install`, then `omega dev` \(/u);
  });
});
