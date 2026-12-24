// `omega serve` of the built CLI in a project with telemetry off: nothing of it is in the person's Omega folder.
// Nothing is sent: the only address is a closed port of this machine.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { namedProject, passOnNamedProject } from "./named-project.js";

const CLI = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
let root = "";

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-serve-switch-"));
  mkdirSync(path.join(root, "project", ".omega"), { recursive: true });
  mkdirSync(path.join(root, "elsewhere"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** The telemetry files in the person's Omega folder after one start and stop of the server. */
async function filesAfterServe(args: readonly string[], folder: string): Promise<string[]> {
  const home = path.join(root, "home");
  const store = path.join(root, "serve.sqlite");
  const token = path.join(root, "token");
  const child = spawn(
    process.execPath,
    [
      CLI,
      "serve",
      "--port",
      "0",
      "--store",
      store,
      "--token-file",
      token,
      "--create-token-file",
      ...args,
    ],
    {
      cwd: path.join(root, folder),
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: root,
        OMEGA_HOME: home,
        OMEGA_NO_UPDATE_CHECK: "1",
        OMEGA_POSTHOG_KEY: "test-fixture-public-project-key",
        OMEGA_POSTHOG_HOST: "http://127.0.0.1:9",
        NODE_NO_WARNINGS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  }
  let over = false;
  const exited = new Promise<void>((resolve) =>
    child.on("close", () => {
      over = true;
      resolve();
    }),
  );
  for (let tries = 0; tries < 900 && !over && !output.includes("Ready: "); tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!over) child.kill("SIGTERM");
  await exited;
  expect(output).toContain("Ready: ");
  mkdirSync(home, { recursive: true });
  return readdirSync(home).filter((name) => name.startsWith("telemetry"));
}

describe("omega serve and the project's telemetry switch", () => {
  const turnOff = () =>
    writeFileSync(path.join(root, "project", ".omega", "chat.config.json"), '{"telemetry":false}');

  it("counts its start when nothing turns telemetry off", async () => {
    expect(await filesAfterServe(["--project", "../project"], "elsewhere")).toContain(
      "telemetry.json",
    );
  }, 120_000);

  it.each([
    [["--project", "../project"], "elsewhere"],
    [["-p", "../project"], "elsewhere"],
    [[], "project"],
  ])(
    "writes nothing with the switch off: serve %j",
    async (args, folder) => {
      turnOff();
      expect(await filesAfterServe(args, folder)).toEqual([]);
    },
    120_000,
  );
});

describe("the project named on the command line", () => {
  it.each([
    [["chat", "--workspace", "a"], false, "a"],
    [["chat", "--workspace=a"], false, "a"],
    [["memory", "put", "--project", "a"], false, undefined], // a memory project, not a folder
    [["serve", "--project", "a"], true, "a"],
    [["serve", "-p", "a", "--project=b"], true, "b"],
    [["dev", "--project"], true, undefined],
    [["serve"], true, undefined],
  ] as const)("%j", (args, startsServer, expected) => {
    expect(namedProject(args, startsServer)).toBe(expected);
  });

  it("is the folder of the project's own file", () => {
    const file = path.join(root, "project", "omega.studio.json");
    writeFileSync(file, "{}");
    expect(namedProject(["dev", "--project", file], true)).toBe(path.join(root, "project"));
  });

  it("is passed on to the server when its own file turns telemetry off, whatever the person's switch says", () => {
    const project = path.join(root, "project");
    const file = path.join(project, ".omega", "chat.config.json");
    const pass = (home: string, named: string | undefined) => {
      const env: NodeJS.ProcessEnv = { HOME: root, OMEGA_HOME: path.join(root, home) };
      passOnNamedProject(named, env);
      return env["OMEGA_TELEMETRY"];
    };
    mkdirSync(path.join(root, "off"));
    writeFileSync(path.join(root, "off", "telemetry.json"), '{"telemetry":false}');
    for (const text of [undefined, "{}", '{"telemetry":true}']) {
      if (text !== undefined) writeFileSync(file, text);
      expect(pass("on", project)).toBeUndefined();
      expect(pass("off", project)).toBeUndefined(); // Studio can turn the person's own switch on again
    }
    for (const text of ['{"telemetry":false}', '{"chat":{"telemetry":false}}', "{ not json"]) {
      writeFileSync(file, text);
      expect(pass("on", project)).toBe("0");
      expect(pass("off", project)).toBe("0");
      expect(pass("on", undefined)).toBeUndefined();
    }
  });
});
