// Runs the resolve-many page end to end on this machine: writes the `refund-review` project, serves it with
// `omega serve` on 127.0.0.1 behind a generated token, runs `main()` from resolve-many.ts against it, then resolves
// a second batch in the background two ways and prints what each answered. Keyless; the project and store are
// removed afterwards. Run it from the repository root.
//
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/resolve-many/run-fixture.ts
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect, type RemoteFetch } from "@omega/sdk";
import { writeRefundReviewProject } from "./refund-review-project.ts";
import { listWaiting, main, startReview } from "./resolve-many.ts";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");

// Background form 1: the SDK's `background: true` sends `Prefer: respond-async`; `connect()`'s `fetch` option sees the status.
export async function backgroundWithSdk(url: string, token: string) {
  const statuses: number[] = [];
  const observing: RemoteFetch = async (input, init) => {
    const response = await fetch(input, init);
    if (init?.method === "POST" && input.endsWith("/studio/v1/interrupts/resolve")) statuses.push(response.status);
    return response;
  };
  const client = connect(url, { token, fetch: observing });
  const run = await startReview(client);
  const waiting = await listWaiting(client, run.id);
  await client.interrupts.resolveMany(waiting.interrupts.map((item) => ({ interruptId: item.id, decision: "approve" as const })),
    { background: true });
  return statuses;
}

// Background form 2: the same request on the wire. The body is { resolutions }; `Prefer: respond-async` asks for 202.
export async function backgroundOnTheWire(url: string, token: string) {
  const client = connect(url, { token });
  const run = await startReview(client);
  const waiting = await listWaiting(client, run.id);
  const response = await fetch(`${url}/studio/v1/interrupts/resolve`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", prefer: "respond-async" },
    body: JSON.stringify({ resolutions: waiting.interrupts.map((item) => ({ interruptId: item.id, decision: "approve" })) })
  });
  return { status: response.status, receipts: ((await response.json()) as { receipts: unknown[] }).receipts.length };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function runFixture() {
  // Under the repository's ignored .omega/ tree, so the project's `@omega/core` import resolves.
  const scratch = join(REPO, ".omega", "docs-resolve-many");
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "fixture-")));
  const token = randomBytes(32).toString("base64url");
  let serve: ChildProcess | undefined;
  let serveLog = "";
  try {
    writeRefundReviewProject(root);
    const port = await freePort();
    serve = spawn(process.execPath, [CLI, "serve", "--project", root, "--host", "127.0.0.1", "--port", String(port),
      "--store", join(root, "runs.sqlite")], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TMPDIR: root, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1",
        OMEGA_SERVE_TOKEN: `sha256:${createHash("sha256").update(token).digest("hex")}` },
      stdio: ["ignore", "pipe", "pipe"]
    });
    serve.stdout?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
    serve.stderr?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
    const url = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 300 && (await fetch(`${url}/health`).catch(() => undefined))?.status !== 200; attempt += 1) {
      if (serve.exitCode !== null) throw new Error(`omega serve exited: ${serveLog}`);
      await sleep(100);
    }
    const log = console.log;
    console.log = () => {};
    let result: Awaited<ReturnType<typeof main>>;
    try { result = await main(url, token); } finally { console.log = log; }
    const sdk = await backgroundWithSdk(url, token);
    const wire = await backgroundOnTheWire(url, token);
    const summary = {
      receipts: result.receipts.map((receipt) => receipt.decision),
      pendingAfter: result.remaining.pending,
      sdkBackgroundStatuses: sdk,
      wireBackground: wire
    };
    console.log(JSON.stringify(summary));
    return { result, summary };
  } finally {
    if (serve !== undefined && serve.exitCode === null) {
      const exited = once(serve, "exit");
      serve.kill("SIGTERM");
      const kill = setTimeout(() => { serve?.kill("SIGKILL"); }, 10_000);
      await exited;
      clearTimeout(kill);
    }
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await runFixture();
