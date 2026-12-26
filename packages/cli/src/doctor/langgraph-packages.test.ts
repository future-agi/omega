import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDoctorCommand } from "./doctor-command.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-doctor-langgraph-"));
  mkdirSync(path.join(root, "home"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** A .venv as pip leaves it, metadata only; its python is a program that must never start. */
function venv(packages: Readonly<Record<string, string>>): void {
  const site = path.join(root, ".venv", "lib", "python3.12", "site-packages");
  for (const [name, version] of Object.entries(packages)) {
    const folder = path.join(site, `${name.replaceAll("-", "_")}-1.dist-info`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      path.join(folder, "METADATA"),
      `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`,
    );
  }
  mkdirSync(path.join(root, ".venv", "bin"), { recursive: true });
  for (const name of ["python", "python3"]) {
    writeFileSync(
      path.join(root, ".venv", "bin", name),
      `#!/bin/sh\ntouch "${path.join(root, "started")}"\n`,
    );
    chmodSync(path.join(root, ".venv", "bin", name), 0o755);
  }
}

async function row(more: NodeJS.ProcessEnv = {}): Promise<string | undefined> {
  let out = "";
  await runDoctorCommand([], {
    env: {
      OMEGA_HOME: path.join(root, "home"),
      PATH: process.env["PATH"],
      OMEGA_DOCTOR_BROWSER_PROBE: "off",
      OMEGA_TELEMETRY: "0",
      ...more,
    },
    workspace: root,
    stdout: { write: (text: string) => ((out += text), true) },
  });
  expect(existsSync(path.join(root, "started"))).toBe(false);
  return out
    .split("\n")
    .find((line) => line.includes("LangGraph packages"))
    ?.trim();
}

const TESTED = {
  langgraph: "1.3.6",
  "langgraph-checkpoint": "4.4.2",
  "langgraph-checkpoint-sqlite": "3.2.0",
};

describe.skipIf(spawnSync("python3", ["--version"]).status !== 0)(
  "the LangGraph row of omega doctor",
  () => {
    it("names a release Omega was not tested with, what does not work and what to install", async () => {
      venv({ ...TESTED, langgraph: "9.8.7" });
      const said = await row();
      expect(said).toContain("▲");
      expect(said).toContain("langgraph 9.8.7: not tested with this Omega");
      expect(said).toContain("may not get the question when a graph pauses");
      expect(said).toMatch(
        /pip install langgraph==\d+\.\d+\.\d+ langgraph-checkpoint==\d+\.\d+\.\d+ langgraph-checkpoint-sqlite==\d+\.\d+\.\d+/,
      );
    }, 30_000);

    it("is not there with tested releases, without LangGraph and without a Python project", async () => {
      expect(await row()).toBeUndefined();
      venv(TESTED);
      expect(await row()).toBeUndefined();
      rmSync(path.join(root, ".venv"), { recursive: true });
      venv({ requests: "2.0.0" });
      expect(await row()).toBeUndefined();
    }, 30_000);

    it.each(["VIRTUAL_ENV", "CONDA_PREFIX"])(
      "reads the project's active environment under any name: %s",
      async (name) => {
        writeFileSync(path.join(root, "langgraph.json"), "{}");
        venv({ ...TESTED, langgraph: "9.8.7" });
        const active = path.join(root, "env");
        renameSync(path.join(root, ".venv"), active);
        vi.spyOn(process, "cwd").mockReturnValue(root); // its python3 is none of Omega's helpers
        const PATH = `${path.join(active, "bin")}${path.delimiter}${process.env.PATH}`;
        expect(await row({ [name]: active, PATH })).toContain(
          "langgraph 9.8.7: not tested with this Omega",
        );
      },
      30_000,
    );

    it("says that no graph runs when a langgraph.json project lacks the SQLite package", async () => {
      const { "langgraph-checkpoint-sqlite": _none, ...two } = TESTED;
      venv(two);
      expect(await row()).toBeUndefined();
      writeFileSync(path.join(root, "langgraph.json"), "{}");
      expect(await row()).toContain(
        "langgraph-checkpoint-sqlite is not installed in the agent's Python, so every run of a graph fails",
      );
    }, 30_000);

    it("shows no text of the project but a version", async () => {
      venv({ ...TESTED, langgraph: "1.3.6\u001b[31m rm -rf" });
      const said = await row();
      expect(said).toContain("langgraph of an unreadable version");
      expect(said).not.toContain("rm -rf");
    }, 30_000);
  },
);
