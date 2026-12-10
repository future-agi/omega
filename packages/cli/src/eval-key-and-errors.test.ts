import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as echoedValues from "./environment-variable-name.js";

/** `omega eval` against a chat-completions model that answers every request with 401. */
describe("omega eval against a chat-completions model without a working key", { timeout: 30_000 }, () => {
  const syntheticKey = "sk-synthetic-evalprobe-0000000000";
  let tmp: string;
  let previousCwd: string;
  let close: () => Promise<void>;
  let baseUrl: string;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-eval-key-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    await writeFile("omega.agent.json", JSON.stringify({ id: "order-desk", name: "Order desk", instructions: "Answer.", model: "echo" }));
    // The chat-completions runs use a spec whose model names that provider's id (--provider-id, by default omega-gateway),
    // which is how eval registers it; an echo spec is refused by the agent contract before any request.
    await writeFile("omega.remote.json", JSON.stringify({ id: "order-desk", name: "Order desk", instructions: "Answer.", model: "omega-gateway" }));
    await writeFile("omega.eval.json", JSON.stringify({
      id: "order-desk",
      cases: ["one", "two", "three"].map((id) => ({ id, input: `Where is order ${id}?`, judges: [{ kind: "output.contains", params: { text: "shipped" } }] }))
    }));
    const server = createServer((_request, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Unauthorized" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await close();
    process.chdir(previousCwd);
    await rm(tmp, { recursive: true, force: true });
  });

  const evalArgs = () => ["eval", "--spec", "omega.remote.json", "--suite", "omega.eval.json", "--provider", "chat-completions",
    "--base-url", baseUrl, "--model", "fake-1"];

  it("says before the first case that no key is set, naming only the variable", async () => {
    vi.stubEnv("OMEGA_MODEL_API_KEY", "");
    const r = await runCli(evalArgs());
    expect(r.stderr.split("\n")).toContain("Warning: OMEGA_MODEL_API_KEY is not set; sending requests without a key.");
  });

  it("names the variable given by --api-key-env", async () => {
    vi.stubEnv("SYNTHETIC_EVAL_KEY", "");
    const r = await runCli([...evalArgs(), "--api-key-env", "SYNTHETIC_EVAL_KEY"]);
    expect(r.stderr.split("\n")).toContain("Warning: SYNTHETIC_EVAL_KEY is not set; sending requests without a key.");
  });

  it("says nothing about a key when one is set, and never prints it", async () => {
    vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
    const r = await runCli(evalArgs());
    expect(r.stderr).not.toContain("is not set; sending requests without a key");
    expect(r.stderr).not.toContain("No API key");
    expect(r.stdout + r.stderr).not.toContain(syntheticKey);
  });

  it("prints each distinct error once with how many cases it hit", async () => {
    vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
    const r = await runCli(evalArgs());
    expect(r.code).toBe(1);
    // Error lines, not lines holding "401": the Fix line names the endpoint, whose random port can hold "401".
    const errorLines = r.stdout.split("\n").filter((line) => line.startsWith("Error: "));
    expect(errorLines).toHaveLength(1);
    expect(errorLines[0]).toContain("401");
    expect(r.stdout).toContain("(3 of 3 cases)");
    expect(r.stdout + r.stderr).not.toContain(syntheticKey);
  });

  it("keeps the per-case JSON output, one entry per failed case", async () => {
    vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
    const r = await runCli([...evalArgs(), "--json"]);
    const parsed = JSON.parse(r.stdout) as { cases: { id: string; passed: boolean }[] };
    expect(parsed.cases.map((entry) => entry.id)).toEqual(["one", "two", "three"]);
    expect(parsed.cases.every((entry) => !entry.passed)).toBe(true);
    expect(r.stdout).not.toContain("of 3 cases)");
  });

  it("masks a key-shaped value the provider puts in its error before printing the error line (lens 14789 A4)", async () => {
    const echoed = "sk-proj-EvalBodyProbe000000000000000000000";
    const leaky = createServer((_request, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${echoed}` } }));
    });
    await new Promise<void>((resolve) => leaky.listen(0, "127.0.0.1", resolve));
    try {
      vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
      const url = `http://127.0.0.1:${(leaky.address() as AddressInfo).port}/v1`;
      const r = await runCli(["eval", "--spec", "omega.remote.json", "--suite", "omega.eval.json", "--provider", "chat-completions", "--base-url", url, "--model", "fake-1"]);
      expect(r.code).toBe(1);
      expect(r.stdout).toContain("(3 of 3 cases)");
      expect(r.stdout + r.stderr).not.toContain(echoed);
      expect(r.stdout + r.stderr).not.toContain("EvalBodyProbe");
    } finally {
      await new Promise<void>((resolve) => leaky.close(() => resolve()));
    }
  });

  it("masks a key-shaped value the provider echoes in each case's --json error too (fi-sec P2 on 4af40621)", async () => {
    const echoed = "sk-proj-EvalJsonProbe000000000000000000000";
    const leaky = createServer((_request, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${echoed}` } }));
    });
    await new Promise<void>((resolve) => leaky.listen(0, "127.0.0.1", resolve));
    try {
      vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
      const url = `http://127.0.0.1:${(leaky.address() as AddressInfo).port}/v1`;
      const r = await runCli(["eval", "--spec", "omega.remote.json", "--suite", "omega.eval.json", "--provider", "chat-completions", "--base-url", url, "--model", "fake-1", "--json"]);
      const parsed = JSON.parse(r.stdout) as { cases: { id: string; error?: string }[] };
      expect(parsed.cases.map((entry) => entry.id)).toEqual(["one", "two", "three"]);
      expect(parsed.cases.every((entry) => typeof entry.error === "string" && entry.error.includes("401"))).toBe(true);
      expect(r.stdout + r.stderr).not.toContain(echoed);
      expect(r.stdout + r.stderr).not.toContain("EvalJsonProbe");
    } finally {
      await new Promise<void>((resolve) => leaky.close(() => resolve()));
    }
  });

  it("masks the human Error line as an echoed value, so a key saved only in the connect store is masked too (lens 14871 A2)", async () => {
    // maskEchoedValue is the helper that also reads the connect store's saved keys; stand it in to see it is used.
    const mask = vi.spyOn(echoedValues, "maskEchoedValue").mockImplementation((text: string) => text.split("Unauthorized").join("STORE-MASKED"));
    try {
      vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
      const r = await runCli(evalArgs());
      const errorLines = r.stdout.split("\n").filter((line) => line.startsWith("Error: "));
      expect(errorLines).toHaveLength(1);
      expect(errorLines[0]).toContain("STORE-MASKED");
      expect(errorLines[0]).toContain("(3 of 3 cases)");
    } finally {
      mask.mockRestore();
    }
  });

  it("names a key variable that is not set at all, not only an empty one", async () => {
    const r = await runCli([...evalArgs(), "--api-key-env", "SYNTHETIC_EVAL_KEY_NEVER_SET_1124"]);
    expect(r.stderr.split("\n")).toContain("Warning: SYNTHETIC_EVAL_KEY_NEVER_SET_1124 is not set; sending requests without a key.");
  });

  it("keeps each failed case's error in the --json output", async () => {
    vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
    const r = await runCli([...evalArgs(), "--json"]);
    const parsed = JSON.parse(r.stdout) as { cases: { id: string; error?: string }[] };
    expect(parsed.cases.every((entry) => typeof entry.error === "string" && entry.error.includes("401"))).toBe(true);
  });

  it("does not warn about a key for the echo provider", async () => {
    const r = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json"]);
    expect(r.stderr).not.toContain("is not set; sending requests without a key");
    expect(r.stderr).not.toContain("No API key");
  });
});

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  const exitCodeBefore = process.exitCode;
  process.exitCode = undefined;
  try {
    const { main } = await import("./index.js");
    try {
      await main(argv);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitCodeBefore;
    out.mockRestore();
    err.mockRestore();
  }
}
