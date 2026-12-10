import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { mintServeToken, startAgentServer, type AgentServerHandle } from "@omega/agent-server";

type Notice = { event: string; run: { id: string; status: string; error: { code: string } | null } };
type Delivery = { body: Buffer; headers: IncomingHttpHeaders; notice: Notice };
type Reply = { id?: string; status?: string; error?: { code: string }; steps?: unknown[] };

// Start Node with NODE_EXTRA_CA_CERTS=<caFile>; changing env inside main cannot install TLS trust.
// caFile documents the issuing CA; it is deliberately not used to bypass the sender's TLS checks.
export async function main({ certFile, keyFile }: { caFile?: string; certFile: string; keyFile: string }) {
  await mkdir(".omega", { recursive: true });
  const root = await mkdtemp(join(process.cwd(), ".omega", "docs-run-webhooks-"));
  const received: Delivery[] = [];
  let server: AgentServerHandle | undefined;
  let receiver: ReturnType<typeof createServer> | undefined;
  try {
    const signingSecret = randomBytes(32).toString("hex"), headerSecret = randomBytes(32).toString("hex");
    const signatureValid = ({ body, headers }: Delivery) => {
      const signature = headers["x-omega-signature"];
      return typeof signature === "string" && /^sha256=[0-9a-f]{64}$/.test(signature)
        && timingSafeEqual(createHmac("sha256", signingSecret).update(body).digest(), Buffer.from(signature.slice(7), "hex"));
    };
    await writeFile(join(root, "omega.studio.json"), JSON.stringify({ entries: ["fail", "wait"].map((id) => ({
      id, kind: "workflow", module: "./workflows.mjs", export: id
    })) }));
    // Like the serve fixture's wait entry: tool-only workflows and an in-memory trace, no model.
    await writeFile(join(root, "workflows.mjs"), `
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";
import { setTimeout as sleep } from "node:timers/promises";
const failure = tool({ name: "fail", description: "Fail deliberately.", inputSchema: {},
  execute: () => { throw new Error("deliberate example failure"); } });
const pause = tool({ name: "pause", description: "Wait until cancelled.", inputSchema: {},
  execute: async (_args, { signal }) => { await sleep(30000, undefined, { signal }); return "finished"; } });
const flow = (id, step) => defineWorkflow({ id, name: id,
  steps: [inputStep("input"), toolStep("work", step, { arguments: {} }), outputStep("final")] });
export const fail = flow("fail", failure);
export const wait = flow("wait", pause);
export const app = createOmega({ trace: new InMemoryTraceSink() });
`);
    const secretFile = join(root, "callback-secret"), headersFile = join(root, "callback-headers.json");
    await writeFile(secretFile, signingSecret, { mode: 0o600 });
    await writeFile(headersFile, JSON.stringify({ "x-receiver-token": headerSecret }), { mode: 0o600 });
    receiver = createServer({ cert: await readFile(certFile), key: await readFile(keyFile), maxHeaderSize: 8192 }, (req, res) => {
      if (req.method !== "POST" || req.url !== "/callback") { res.writeHead(404).end(); req.resume(); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      req.setTimeout(5_000, () => req.destroy());
      req.on("error", () => res.destroy());
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 16 * 1024) { res.writeHead(413).end(); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (received.length >= 8) { res.writeHead(503).end(); return; }
        const body = Buffer.concat(chunks);
        try {
          const delivery = { body, headers: req.headers, notice: JSON.parse(body.toString("utf8")) as Notice };
          if (typeof delivery.notice?.run?.id !== "string") { res.writeHead(400).end(); return; }
          received.push(delivery);
          res.writeHead(signatureValid(delivery) && req.headers["x-receiver-token"] === headerSecret ? 204 : 401).end();
        } catch { res.writeHead(400).end(); }
      });
    });
    receiver.maxConnections = 8;
    receiver.maxHeadersCount = 32;
    await new Promise<void>((resolve, reject) => { receiver!.once("error", reject); receiver!.listen(0, "127.0.0.1", resolve); });
    const origin = `https://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
    const token = mintServeToken();
    server = await startAgentServer({ projectPath: root, storePath: join(root, "runs.sqlite"),
      host: "127.0.0.1", port: 0, token, graceMs: 0, runEventsFlushMs: 0, env: {
        OMEGA_RUN_CALLBACK_ORIGINS: origin, OMEGA_RUN_CALLBACK_SECRET_FILE: secretFile,
        OMEGA_RUN_CALLBACK_HEADERS_FILE: headersFile, OMEGA_DEPLOY_REVISION: "1"
      } });
    const call = async (method: string, route: string, body?: unknown, background = false) => {
      const response = await fetch(server!.url + route, { method, signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(background ? { prefer: "respond-async" } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as Reply };
    };
    const webhook = `${origin}/callback`;
    const failedRun = await call("POST", "/studio/v1/runs", { entry: "fail", input: "go", webhook });
    const failedId = failedRun.body.id;
    if (failedRun.status !== 200 || failedRun.body.status !== "failed" || !failedId) throw new Error("failure run did not fail");
    const waiting = await call("POST", "/studio/v1/runs", { entry: "wait", input: "go", webhook }, true);
    const waitingId = waiting.body.id;
    if (waiting.status !== 202 || !waitingId) throw new Error("waiting run was not accepted");
    const activeDeadline = Date.now() + 10_000;
    for (;;) {
      const view = await call("GET", `/studio/v1/runs/${encodeURIComponent(waitingId)}`);
      if (view.body.status === "running" && (view.body.steps?.length ?? 0) > 0) break;
      if (Date.now() >= activeDeadline) throw new Error("waiting run did not start in time");
      await sleep(25);
    }
    const cancelled = await call("POST", `/studio/v1/runs/${encodeURIComponent(waitingId)}/cancel`, {});
    if (cancelled.status !== 200 || cancelled.body.status !== "cancelled") throw new Error("run was not cancelled");
    // A different loopback origin is refused before any connection is attempted.
    const refused = await call("POST", "/studio/v1/runs", { entry: "fail", input: "go",
      webhook: `${origin.replace("127.0.0.1", "127.0.0.2")}/callback` });
    const deadline = Date.now() + 10_000;
    while (![failedId, waitingId].every((id) => received.some((row) => row.notice.run.id === id)) && Date.now() < deadline) await sleep(25);
    const facts = (id: string) => {
      const rows = received.filter((row) => row.notice.run.id === id), first = rows[0];
      if (!first) return null;
      return { event: first.notice.event, status: first.notice.run.status, errorCode: first.notice.run.error?.code ?? null,
        signatureValid: rows.every(signatureValid), headerValid: rows.every((row) => row.headers["x-receiver-token"] === headerSecret) };
    };
    const failed = facts(failedId), cancellation = facts(waitingId);
    return { delivered: failed !== null && cancellation !== null, failed, cancelled: cancellation,
      refused: { status: refused.status, code: refused.body.error?.code ?? null } };
  } finally {
    try { await server?.close(); }
    finally {
      try { if (receiver) { receiver.closeAllConnections(); await new Promise<void>((resolve) => receiver!.close(() => resolve())); } }
      finally { await rm(root, { recursive: true, force: true }); }
    }
  }
}

if (process.argv[1] === import.meta.filename) {
  const [certFile, keyFile] = process.argv.slice(2);
  if (!certFile || !keyFile) throw new Error("Usage: run-webhooks.ts <certFile> <keyFile>; set NODE_EXTRA_CA_CERTS before starting Node");
  console.log(JSON.stringify(await main({ certFile, keyFile })));
}
