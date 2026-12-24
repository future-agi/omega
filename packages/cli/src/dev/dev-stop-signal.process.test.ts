import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";

const built = (file: string): string =>
  JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../../dist/dev", file)).href);

// Windows ends a process at once on any signal, so there is nothing to handle.
describe.skipIf(process.platform === "win32")("omega dev on a stop signal", () => {
  it.each([
    ["stops cleanly on one", ["INT"], [0, null]],
    ["ends by the second of two that wait together", ["INT", "TERM"], [null, "SIGTERM"]],
    ["ends by the second of the same two", ["INT", "INT"], [null, "SIGINT"]],
    ["stops cleanly when a closed terminal sends two", ["HUP", "HUP"], [0, null]],
  ])(
    "%s",
    async (_name, signals, ending) => {
      const root = mkdtempSync(path.join(tmpdir(), "omega-dev-stop-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      writeFileSync(
        path.join(root, "workflow.mjs"),
        "export const workflow = { id: 'k', name: 'K', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n",
      );
      writeFileSync(
        path.join(root, "omega.studio.json"),
        JSON.stringify({
          entries: [{ id: "k", kind: "workflow", module: "./workflow.mjs", export: "workflow" }],
        }),
      );
      // The process signals itself without a pause, so all of them wait when the first one is handled.
      const script = `
        import { execFileSync } from "node:child_process";
        const { startStudioDev } = await import(${built("dev-start.js")});
        const { parseStudioDevArgs } = await import(${built("dev-command.js")});
        const root = ${JSON.stringify(root)};
        const dev = await startStudioDev(parseStudioDevArgs(["--project", root, "--port", "0"], root));
        for (const name of ${JSON.stringify(signals)}) execFileSync("kill", ["-" + name, String(process.pid)]);
        await dev.wait;
        process.exit(0);`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        cwd: root,
        // Studio refuses to start its worker with a preload, which the test run has in NODE_OPTIONS.
        env: { ...process.env, NODE_OPTIONS: "", OMEGA_HOME: path.join(root, "home") },
        stdio: ["ignore", "ignore", "inherit"],
      });
      onTestFinished(() => void child.kill("SIGKILL"));
      expect(await once(child, "close")).toEqual(ending);
    },
    60_000,
  );
});
