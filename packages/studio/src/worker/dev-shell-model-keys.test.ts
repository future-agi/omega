// The model keys of the shell reach a JavaScript graph of langgraph.json in a real worker of omega dev, and in none of omega serve.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { StudioWorkerHost } from "./host.js";

it.each([
  ["dev", undefined, { OPENAI_API_KEY: "made-up-key" }],
  ["serve", "serve", {}],
  // The variable that says so is the launch's own: one in the server's environment changes nothing.
  ["serve, told otherwise", "serve", {}],
] as const)(
  "a worker of omega %s",
  async (name, startupMode, expected) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-shell-model-keys-")));
    try {
      writeFileSync(
        path.join(root, "langgraph.json"),
        JSON.stringify({ graphs: { agent: "./graph.mjs:graph" } }),
      );
      writeFileSync(
        path.join(root, "graph.mjs"),
        `import { writeFileSync } from "node:fs";
      const names = ["OPENAI_API_KEY", "SEARCH_API_KEY"].filter((name) => name in process.env);
      writeFileSync("seen.json", JSON.stringify(Object.fromEntries(names.map((name) => [name, process.env[name]]))));\n`,
      );
      const host = await StudioWorkerHost.start({
        target: { kind: "project", path: root },
        root,
        ...(startupMode === undefined ? {} : { startupMode }),
        env: {
          PATH: path.dirname(process.execPath),
          HOME: root,
          TMPDIR: root,
          LANG: "C",
          OMEGA_HOME: root,
          OMEGA_FI_TRACING: "off",
          OPENAI_API_KEY: "made-up-key",
          SEARCH_API_KEY: "made-up-other-key",
          ...(name === "serve, told otherwise" ? { OMEGA_STUDIO_DEV_WORKER: "1" } : {}),
        },
        workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)),
        typescript: { loader: "none", execArgv: [] },
      });
      await host.close();
      expect(JSON.parse(readFileSync(path.join(root, "seen.json"), "utf8"))).toEqual(expected);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);
