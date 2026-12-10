// The standalone launcher the approvals page names: it serves the same scripted plans on a port you pick, and the
// page's piped command, run against it from a fresh project, gets the same refusals approvals.ts prints.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FILES } from "./approvals.ts";
import { cleanEnv, omega, records, sandbox } from "./chat-cli.ts";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("the launcher prints the gateway variables and serves the page's plans", { timeout: 90_000 }, async () => {
  const port = await freePort();
  const launcher = spawn(process.execPath, ["--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    fileURLToPath(new URL("./approvals-model.ts", import.meta.url)), String(port)], { stdio: ["ignore", "pipe", "inherit"] });
  const box = sandbox({ files: FILES });
  try {
    let out = "";
    const line = await new Promise<string>((resolve, reject) => {
      launcher.once("error", reject);
      launcher.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        out += chunk;
        if (out.includes("\n")) resolve(out.split("\n")[0]!);
      });
    });
    assert.equal(line, `export OMEGA_MODEL_BASE_URL=http://127.0.0.1:${port}/v1 OMEGA_MODEL=local-model OMEGA_MODEL_API_KEY=local`);
    const options = {
      cwd: box.project,
      env: cleanEnv(box.home, { OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`, OMEGA_MODEL: "local-model", OMEGA_MODEL_API_KEY: "local" }),
      input: "Tidy the build folder\n"
    };
    const args = ["chat", "--backend", "gateway", "--json"];
    const undecided = await omega(args, options);
    assert.equal(undecided.status, 1);
    const stop = records(undecided.stdout).find((record) => record.stopped)?.stopped;
    assert.equal(stop?.code, "OMEGA_REDUCED_DIRECTORY_STOPPED");
    assert.equal(stop.tool, "shell");

    const run = await omega([...args, "--trust-directory", "trusted"], options);
    assert.equal(run.status, 0);
    const [turn] = records(run.stdout).filter((record) => typeof record.turn === "number");
    assert.deepEqual(turn?.toolResults.map((result: { name: string; ok: boolean }) => [result.name, result.ok]),
      [["file_list", true], ["shell", false], ["shell", false], ["file_write", false], ["file_delete", false], ["remember", true]]);
  } finally {
    launcher.kill("SIGTERM");
    box.dispose();
  }
});
