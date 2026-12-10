// CLOUD ONLY. The Python LangGraph starter `omega init --template langgraph-python` scaffolds opens in Studio's
// protected worker, runs one turn through the real Python bridge, and ends with what the native graph returns.
// PYTHON must name a provisioned Python 3.12.3 venv's absolute bin/python (the one the other Python integration
// tests use); no installs or model calls here.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { StudioWorkerHost } from "../worker/host.js";
import { runStudioAttempt } from "../runs/executor.js";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const workerEntry = path.join(repo, "packages/studio/dist/worker/worker-main.js");
const omegaBin = path.join(repo, "packages/cli/bin/omega.mjs");
const ready = process.env["OMEGA_CLOUD_PROCESS_TESTS"] !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: the Python starter integration requires OMEGA_CLOUD_PROCESS_TESTS to be set and platform=linux, and PYTHON naming a provisioned venv");

it.skipIf(!ready)("LG-STARTER-I01 the scaffolded Python LangGraph starter opens in Studio, runs a turn, and ends with the native graph's output", async () => {
  const python = process.env["PYTHON"];
  if (python === undefined || !path.isAbsolute(python) || path.basename(python) !== "python" ||
      !existsSync(path.join(path.dirname(path.dirname(python)), "pyvenv.cfg"))) {
    throw new Error("SETUP_ERROR: PYTHON must name an absolute pinned venv bin/python");
  }
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-starter-")));
  let host: StudioWorkerHost | undefined;
  try {
    const environment = {
      PATH: [path.dirname(process.execPath), path.dirname(python), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, TMPDIR: root, LANG: "C.UTF-8",
      LANGSMITH_TRACING: "false", LANGSMITH_TRACING_V2: "false", LANGCHAIN_TRACING: "false", LANGCHAIN_TRACING_V2: "false"
    };
    const project = path.join(root, "starter");
    // The real CLI entry scaffolds it.
    execFileSync(process.execPath, [omegaBin, "init", project, "--template", "langgraph-python"], {
      cwd: root, env: environment, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"]
    });
    // The launcher chooses <project>/.venv/bin/python: link the provisioned venv, as the other Python tests do.
    symlinkSync(path.dirname(path.dirname(python)), path.join(project, ".venv"), "dir");
    const input = { changeme: "hello" };
    // The native oracle: import the scaffolded graph.py in the same venv and invoke it with the same input.
    const native = JSON.parse(execFileSync(python, ["-I", "-B", "-c",
      "import json, sys, importlib.util\nspec = importlib.util.spec_from_file_location('starter_graph', sys.argv[1])\nmodule = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(module)\nprint(json.dumps(module.graph.invoke(json.loads(sys.argv[2]))))",
      path.join(project, "graph.py"), JSON.stringify(input)], { cwd: project, env: environment, encoding: "utf8", timeout: 60_000 })) as Record<string, unknown>;
    expect(native).toEqual({ changeme: expect.stringContaining("hello") });

    host = await StudioWorkerHost.start({
      target: { kind: "project", path: project }, root: project, workerEntry,
      env: environment, execArgv: [], typescript: { loader: "none", execArgv: [] }
    });
    expect(host.info().state).toBe("ready");
    expect(host.project.entries.map((entry) => entry.id)).toEqual(["agent"]);
    const entry = host.project.entries[0]!;
    expect(entry).toMatchObject({ kind: "bridge", framework: "langgraph", state: "native" });
    expect(entry.loadError).toBeUndefined();
    const result = await runStudioAttempt(entry.body!.fixture!, { input: { input, sessionId: "starter-turn" }, onEvent: () => {} });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual(native);
  } finally {
    await host?.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
}, 180_000);
