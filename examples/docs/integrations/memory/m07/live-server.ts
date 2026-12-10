// Test plumbing for the live tests of the memory-backend examples. Pages never show this file.
//
// A live test runs a page's example against a real server, named by an environment variable such as
// OMEGA_TEST_QDRANT_URL, and checks that it prints the lines the page shows. Without the variable
// the test is skipped with the reason below; the hermetic tests beside it still run. The examples
// write to the store's default collection or index names, so a live test refuses to run against a
// server that already holds them (it would read someone's data) and deletes what it created.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";

/** The skip reason for a live test whose server variable is unset, or false when it is set. */
export function liveSkip(variable: string, start: string): string | false {
  return process.env[variable] ? false : `set ${variable} to run against a real server (${start})`;
}

/** Run `fn` with console.log captured; returns the printed lines and the result. */
export async function printedBy<T>(t: TestContext, fn: () => Promise<T>): Promise<{ lines: string[]; result: T }> {
  const log = t.mock.method(console, "log", () => {});
  try {
    const result = await fn();
    return { lines: log.mock.calls.map((call) => String(call.arguments[0])), result };
  } finally {
    log.mock.restore();
  }
}

/**
 * A JSON request to a live server; throws on a non-2xx answer unless `allow` lists its status.
 * `headers` carries credentials for a server that asks for them.
 */
export async function http(
  method: string,
  url: string,
  body?: unknown,
  allow: readonly number[] = [],
  headers: Record<string, string> = {}
): Promise<{ status: number; json: unknown }> {
  const response = await fetch(url, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? null : JSON.stringify(body)
  });
  const text = await response.text();
  if (!response.ok && !allow.includes(response.status)) {
    throw new Error(`${method} ${url} -> ${response.status}: ${text.slice(0, 300)}`);
  }
  let json: unknown = undefined;
  if (text !== "") {
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
  }
  return { status: response.status, json };
}

/**
 * The file URL of an optional package installed under OMEGA_TEST_OPTDEP_MODULES (a directory with
 * its own node_modules, outside the repository), or undefined when the variable is unset or the
 * package is not there.
 */
export function installedPackageUrl(packageName: string): string | undefined {
  const base = process.env.OMEGA_TEST_OPTDEP_MODULES;
  if (!base) return undefined;
  try {
    return pathToFileURL(createRequire(join(base, "resolver.cjs")).resolve(packageName)).href;
  } catch {
    return undefined;
  }
}

/** Run a docs script in a child process with the snippet runner's preload; returns its output. */
export function runScript(
  script: string,
  env: Record<string, string>
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return runChild([script], env);
}

/**
 * Run ES module source in a child process with the snippet runner's preload; returns its output.
 * The source has no file of its own, so it must import other files by absolute URL.
 */
export function runModuleSource(
  source: string,
  env: Record<string, string>
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return runChild(["--input-type=module", "-e", source], env);
}

function runChild(
  args: string[],
  env: Record<string, string>
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const preload = new URL("../../../_shared/preload.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--import", "tsx", "--import", preload, ...args], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("exit", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}
