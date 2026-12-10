import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  InMemoryOmegaWorkerRuntimeAdmissionStore,
  omegaWorkerRuntimeAdmissionRecordToJson,
  type JsonObject
} from "@omega/core";
import { workerRuntimeCommand, type WorkerRuntimeCommandIo } from "./worker-runtime-command.js";

describe("worker-runtime CLI command", () => {
  it("creates a neutral worker runtime contract and runs it into structured events", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-runtime-cli-"));
    try {
      const contractPath = path.join(tmp, "runtime.json");
      const sessionPath = path.join(tmp, "session.json");
      const evalPath = path.join(tmp, "session.eval.json");
      const adapterPath = path.join(tmp, "adapter.json");
      const admissionPath = path.join(tmp, "admission.json");
      const admittedSessionPath = path.join(tmp, "admitted-session.json");
      const admittedEvalPath = path.join(tmp, "admitted-session.eval.json");
      const admittedAdapterPath = path.join(tmp, "admitted-adapter.json");
      const admissionStorePath = path.join(tmp, "worker-runtime-admissions.json");
      const adapterStorePath = path.join(tmp, "delegated-worker-adapters.json");

      const contract = await runWorkerRuntimeCommand([
        "manifest",
        "--runtime-id",
        "runtime:cli-terminal",
        "--name",
        "CLI Terminal Runtime",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        [
          "const task=process.argv.slice(1).join(' ');",
          "console.log('OMEGA_TURN '+JSON.stringify({kind:'progress',content:'task '+task,evidenceRefs:['proof:cli-runtime']}));",
          "console.log('OMEGA_EVENT '+JSON.stringify({kind:'artifact',content:{path:'dist/cli-result.txt'},artifactRefs:['artifact:cli-result']}));",
          "console.log('OMEGA_EVENT '+JSON.stringify({kind:'result',content:'done',evidenceRefs:['proof:cli-result']}));"
        ].join(""),
        "--task-delivery",
        "args",
        "--out",
        contractPath,
        "--json"
      ]);

      expect(contract).toMatchObject({
        action: "worker-runtime.contract",
        contract: {
          protocol: "omega-worker-runtime-contract/v0",
          runtimeId: "runtime:cli-terminal",
          taskDelivery: "args"
        }
      });

      const run = await runWorkerRuntimeCommand([
        "run",
        "--contract",
        contractPath,
        "--task",
        "build terminal worker runtime",
        "--sandbox-root",
        tmp,
        "--session-id",
        "cli-worker-runtime-session",
        "--out",
        sessionPath,
        "--adapter-out",
        adapterPath,
        "--check",
        "--json"
      ]);

      expect(run).toMatchObject({
        action: "worker-runtime.run",
        session: {
          protocol: "omega-worker-runtime-session/v0",
          sessionId: "cli-worker-runtime-session",
          runtimeId: "runtime:cli-terminal",
          status: "succeeded",
          events: [
            expect.objectContaining({
              protocol: "omega-worker-runtime-event/v0",
              kind: "progress",
              content: "task build terminal worker runtime",
              evidenceRefs: ["proof:cli-runtime"]
            }),
            expect.objectContaining({
              kind: "artifact",
              artifactRefs: ["artifact:cli-result"]
            }),
            expect.objectContaining({
              kind: "result",
              content: "done"
            })
          ]
        }
      });
      expect(JSON.parse(await readFile(sessionPath, "utf8"))).toMatchObject({
        protocol: "omega-worker-runtime-session/v0",
        events: expect.arrayContaining([
          expect.objectContaining({ kind: "progress" })
        ])
      });

      const evaluation = await runWorkerRuntimeCommand([
        "eval",
        sessionPath,
        "--eval-id",
        "cli-worker-runtime-eval",
        "--minimum-score",
        "0.9",
        "--out",
        evalPath,
        "--check",
        "--json"
      ]);
      expect(evaluation).toMatchObject({
        action: "worker-runtime.eval",
        evaluation: {
          protocol: "omega-worker-runtime-session-eval/v0",
          evalId: "cli-worker-runtime-eval",
          sessionId: "cli-worker-runtime-session",
          status: "passed",
          score: 1,
          metrics: expect.objectContaining({
            events: 3,
            artifactEvents: 1,
            resultEvents: 1,
            parseErrors: 0,
            evidenceCoverageRate: 1
          }),
          findings: []
        }
      });
      expect(JSON.parse(await readFile(evalPath, "utf8"))).toMatchObject({
        protocol: "omega-worker-runtime-session-eval/v0",
        evalId: "cli-worker-runtime-eval"
      });
      expect(JSON.parse(await readFile(adapterPath, "utf8"))).toMatchObject({
        protocol: "omega-delegated-worker-adapter-manifest/v0",
        command: process.execPath,
        taskDelivery: "args",
        metadata: expect.objectContaining({
          runtimeId: "runtime:cli-terminal"
        })
      });

      const admitted = await runWorkerRuntimeCommand([
        "admit",
        "--contract",
        contractPath,
        "--task",
        "build terminal worker runtime",
        "--sandbox-root",
        tmp,
        "--admission-id",
        "cli-worker-runtime-admission",
        "--eval-id",
        "cli-worker-runtime-admission-eval",
        "--session-out",
        admittedSessionPath,
        "--eval-out",
        admittedEvalPath,
        "--adapter-out",
        admittedAdapterPath,
        "--admission-store",
        admissionStorePath,
        "--admission-record-id",
        "cli-worker-runtime-admission-record",
        "--adapter-store",
        adapterStorePath,
        "--adapter-record-id",
        "cli-worker-runtime-adapter-record",
        "--source",
        "cli-test",
        "--tag",
        "primary",
        "--out",
        admissionPath,
        "--check",
        "--json"
      ]);
      expect(admitted).toMatchObject({
        action: "worker-runtime.admit",
        admission: {
          protocol: "omega-worker-runtime-admission/v0",
          admissionId: "cli-worker-runtime-admission",
          runtimeId: "runtime:cli-terminal",
          status: "passed",
          ready: true,
          gates: expect.arrayContaining([
            expect.objectContaining({ id: "session_eval_status", status: "passed" }),
            expect.objectContaining({ id: "delegated_adapter_lowering", status: "passed" })
          ])
        },
        evaluation: {
          protocol: "omega-worker-runtime-session-eval/v0",
          evalId: "cli-worker-runtime-admission-eval",
          status: "passed"
        },
        adapterManifest: {
          protocol: "omega-delegated-worker-adapter-manifest/v0",
          command: process.execPath,
          taskDelivery: "args"
        },
        admissionRecord: {
          id: "cli-worker-runtime-admission-record",
          admissionId: "cli-worker-runtime-admission",
          runtimeId: "runtime:cli-terminal",
          status: "passed",
          ready: true,
          source: "cli-test",
          tags: expect.arrayContaining(["worker-runtime-admission", "ready", "primary"])
        },
        adapterRecord: {
          id: "cli-worker-runtime-adapter-record",
          adapterId: "worker-adapter-runtime:cli-terminal",
          tags: expect.arrayContaining(["worker-runtime-admission", "primary"])
        }
      });
      expect(JSON.parse(await readFile(admissionPath, "utf8"))).toMatchObject({
        protocol: "omega-worker-runtime-admission/v0",
        admissionId: "cli-worker-runtime-admission",
        status: "passed",
        ready: true
      });
      expect(JSON.parse(await readFile(admittedSessionPath, "utf8"))).toMatchObject({
        protocol: "omega-worker-runtime-session/v0",
        status: "succeeded"
      });
      expect(JSON.parse(await readFile(admittedEvalPath, "utf8"))).toMatchObject({
        protocol: "omega-worker-runtime-session-eval/v0",
        status: "passed"
      });
      expect(JSON.parse(await readFile(admittedAdapterPath, "utf8"))).toMatchObject({
        protocol: "omega-delegated-worker-adapter-manifest/v0",
        metadata: expect.objectContaining({
          runtimeId: "runtime:cli-terminal"
        })
      });
      expect(JSON.parse(await readFile(admissionStorePath, "utf8"))).toMatchObject({
        version: 1,
        records: [
          expect.objectContaining({
            id: "cli-worker-runtime-admission-record",
            runtimeId: "runtime:cli-terminal",
            ready: true
          })
        ]
      });
      expect(JSON.parse(await readFile(adapterStorePath, "utf8"))).toMatchObject({
        version: 1,
        records: [
          expect.objectContaining({
            id: "cli-worker-runtime-adapter-record",
            adapterId: "worker-adapter-runtime:cli-terminal"
          })
        ]
      });

      const listed = await runWorkerRuntimeCommand([
        "admission-list",
        "--admission-store",
        admissionStorePath,
        "--ready",
        "--role",
        "implementer",
        "--capability",
        "code_edit",
        "--tag",
        "primary",
        "--json"
      ]);
      expect(listed).toMatchObject({
        action: "worker-runtime.admission-list",
        count: 1,
        records: [
          expect.objectContaining({
            id: "cli-worker-runtime-admission-record",
            runtimeId: "runtime:cli-terminal",
            ready: true,
            summary: expect.objectContaining({
              evalScore: 1
            })
          })
        ]
      });

      const fetched = await runWorkerRuntimeCommand([
        "admission-get",
        "cli-worker-runtime-admission-record",
        "--admission-store",
        admissionStorePath,
        "--json"
      ]);
      expect(fetched).toMatchObject({
        action: "worker-runtime.admission-get",
        record: {
          id: "cli-worker-runtime-admission-record",
          admission: {
            protocol: "omega-worker-runtime-admission/v0",
            admissionId: "cli-worker-runtime-admission"
          }
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("admits a worker runtime that consumes supervisor control answers", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-runtime-control-cli-"));
    try {
      const contractPath = path.join(tmp, "runtime-control.json");
      const sessionPath = path.join(tmp, "runtime-control-session.json");
      const evalPath = path.join(tmp, "runtime-control-session.eval.json");
      const admissionPath = path.join(tmp, "runtime-control-admission.json");
      const admissionStorePath = path.join(tmp, "worker-runtime-admissions.json");
      const controlFilePath = ".omega/worker-control/cli-runtime-control.jsonl";

      await runWorkerRuntimeCommand([
        "manifest",
        "--runtime-id",
        "runtime:cli-control-terminal",
        "--name",
        "CLI Control Terminal Runtime",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        [
          "const fs=require('fs');",
          "const chunks=[];",
          "const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));",
          "process.stdin.on('data', d => chunks.push(d));",
          "process.stdin.on('end', async () => {",
          "const control=process.env.OMEGA_WORKER_CONTROL_FILE;",
          "if(!control){ console.error('missing control file'); process.exit(3); }",
          "console.log('OMEGA_TURN '+JSON.stringify({kind:'question',content:'Need supervisor route',evidenceRefs:['proof:cli-control-question']}));",
          "let answer='';",
          "for(let i=0;i<80;i++){",
          "if(fs.existsSync(control)){",
          "const text=fs.readFileSync(control,'utf8').trim();",
          "if(text){ const lines=text.split(/\\r?\\n/).filter(Boolean); answer=JSON.parse(lines[lines.length-1]).content; break; }",
          "}",
          "await sleep(25);",
          "}",
          "console.log('OMEGA_TURN '+JSON.stringify({kind:'result',content:'route '+answer,evidenceRefs:['proof:cli-control-result']}));",
          "});"
        ].join(""),
        "--task-delivery",
        "stdin",
        "--out",
        contractPath,
        "--json"
      ]);

      const admitted = await runWorkerRuntimeCommand([
        "admit",
        "--contract",
        contractPath,
        "--task",
        "ask before executing",
        "--sandbox-root",
        tmp,
        "--session-id",
        "cli-worker-runtime-control-session",
        "--admission-id",
        "cli-worker-runtime-control-admission",
        "--eval-id",
        "cli-worker-runtime-control-eval",
        "--worker-control-file",
        controlFilePath,
        "--worker-control-answer",
        "approved-by-supervisor",
        "--require-control-answer",
        "--admission-store",
        admissionStorePath,
        "--admission-record-id",
        "cli-worker-runtime-control-admission-record",
        "--tag",
        "interactive",
        "--session-out",
        sessionPath,
        "--eval-out",
        evalPath,
        "--out",
        admissionPath,
        "--check",
        "--json"
      ]);

      expect(admitted).toMatchObject({
        action: "worker-runtime.admit",
        admission: {
          protocol: "omega-worker-runtime-admission/v0",
          admissionId: "cli-worker-runtime-control-admission",
          status: "passed",
          ready: true,
          summary: expect.objectContaining({
            controlAnswers: 1
          })
        },
        admissionRecord: {
          id: "cli-worker-runtime-control-admission-record",
          tags: expect.arrayContaining(["control-ready", "interactive"]),
          summary: expect.objectContaining({
            controlReady: true,
            questionEvents: 1,
            controlAnswers: 1
          })
        },
        session: {
          protocol: "omega-worker-runtime-session/v0",
          controlFilePath,
          events: [
            expect.objectContaining({
              kind: "question",
              content: "Need supervisor route"
            }),
            expect.objectContaining({
              kind: "result",
              content: "route approved-by-supervisor"
            })
          ],
          controlRecords: [
            expect.objectContaining({
              protocol: "omega-worker-control-channel/v0",
              kind: "answer",
              content: "approved-by-supervisor"
            })
          ]
        },
        evaluation: {
          protocol: "omega-worker-runtime-session-eval/v0",
          evalId: "cli-worker-runtime-control-eval",
          status: "passed",
          metrics: expect.objectContaining({
            questionEvents: 1,
            controlAnswers: 1,
            answeredQuestionRate: 1
          })
        }
      });
      expect(JSON.parse(await readFile(sessionPath, "utf8"))).toMatchObject({
        protocol: "omega-worker-runtime-session/v0",
        controlRecords: [
          expect.objectContaining({
            content: "approved-by-supervisor"
          })
        ]
      });
      expect(JSON.parse(await readFile(evalPath, "utf8"))).toMatchObject({
        protocol: "omega-worker-runtime-session-eval/v0",
        metrics: expect.objectContaining({
          controlAnswers: 1
        })
      });
      const controlRecord = JSON.parse((await readFile(path.join(tmp, controlFilePath), "utf8")).trim());
      expect(controlRecord).toMatchObject({
        protocol: "omega-worker-control-channel/v0",
        kind: "answer",
        content: "approved-by-supervisor"
      });
      expect(JSON.parse(await readFile(admissionPath, "utf8"))).toMatchObject({
        protocol: "omega-worker-runtime-admission/v0",
        summary: expect.objectContaining({
          controlAnswers: 1
        })
      });

      const listed = await runWorkerRuntimeCommand([
        "admission-list",
        "--admission-store",
        admissionStorePath,
        "--ready",
        "--control-ready",
        "--min-control-answers",
        "1",
        "--json"
      ]);
      expect(listed).toMatchObject({
        action: "worker-runtime.admission-list",
        count: 1,
        records: [
          expect.objectContaining({
            id: "cli-worker-runtime-control-admission-record",
            summary: expect.objectContaining({
              controlReady: true,
              controlAnswers: 1
            })
          })
        ]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("manages hosted worker runtime admission records through the CLI", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-runtime-hosted-cli-"));
    let server: Server | undefined;
    const previousApiKey = process.env.OMEGA_WORKER_RUNTIME_TEST_KEY;
    process.env.OMEGA_WORKER_RUNTIME_TEST_KEY = "hosted-admission-secret";
    try {
      const contractPath = path.join(tmp, "hosted-runtime-control.json");
      const admissionPath = path.join(tmp, "hosted-runtime-admission.json");
      const controlFilePath = ".omega/worker-control/hosted-runtime-control.jsonl";
      const store = new InMemoryOmegaWorkerRuntimeAdmissionStore();
      const postedBodies: JsonObject[] = [];
      const listQueries: URLSearchParams[] = [];
      const authorizedPaths: string[] = [];

      server = createServer(async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          const method = request.method ?? "GET";
          if (request.headers.authorization !== "Bearer hosted-admission-secret") {
            sendTestJson(response, 401, { error: "unauthorized" });
            return;
          }
          authorizedPaths.push(`${method} ${url.pathname}`);
          if (method === "POST" && url.pathname === "/worker-runtime-admissions") {
            const body = await readTestJson(request);
            postedBodies.push(body);
            const record = await store.save(body as never);
            sendTestJson(response, 200, {
              record: omegaWorkerRuntimeAdmissionRecordToJson(record) as unknown as JsonObject
            });
            return;
          }
          if (method === "GET" && url.pathname === "/worker-runtime-admissions") {
            listQueries.push(new URLSearchParams(url.searchParams));
            const ready = url.searchParams.get("ready") === "true"
              ? true
              : url.searchParams.get("ready") === "false" ? false : undefined;
            const controlReady = url.searchParams.get("controlReady") === "true" ||
                url.searchParams.get("collaborative") === "true" ||
                url.searchParams.get("requiresControlAnswer") === "true"
                  ? true
                  : url.searchParams.get("controlUnproven") === "true" ? false : undefined;
            const minControlAnswers = url.searchParams.get("minControlAnswers") !== null
              ? Number(url.searchParams.get("minControlAnswers"))
              : undefined;
            const roles = url.searchParams.getAll("role");
            const capabilities = url.searchParams.getAll("capability");
            const tags = url.searchParams.getAll("tag");
            const records = await store.list({
              ...(ready !== undefined ? { ready } : {}),
              ...(controlReady !== undefined ? { controlReady } : {}),
              ...(minControlAnswers !== undefined ? { minControlAnswers } : {}),
              ...(roles.length > 0 ? { roles: roles as never } : {}),
              ...(capabilities.length > 0 ? { capabilities: capabilities as never } : {}),
              ...(tags.length > 0 ? { tags } : {})
            });
            sendTestJson(response, 200, {
              count: records.length,
              records: records.map((record) => omegaWorkerRuntimeAdmissionRecordToJson(record) as unknown as JsonObject)
            });
            return;
          }
          const getMatch = url.pathname.match(/^\/worker-runtime-admissions\/(.+)$/);
          if (method === "GET" && getMatch) {
            const record = await store.get(decodeURIComponent(getMatch[1]!));
            if (record === undefined) {
              sendTestJson(response, 404, { error: "not_found" });
              return;
            }
            sendTestJson(response, 200, {
              record: omegaWorkerRuntimeAdmissionRecordToJson(record) as unknown as JsonObject
            });
            return;
          }
          sendTestJson(response, 404, { error: "not_found", path: url.pathname });
        } catch (error) {
          sendTestJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      });
      const serverUrl = await listenTestServer(server);

      await runWorkerRuntimeCommand([
        "manifest",
        "--runtime-id",
        "runtime:hosted-cli-control-terminal",
        "--name",
        "Hosted CLI Control Terminal Runtime",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        [
          "const fs=require('fs');",
          "const chunks=[];",
          "const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));",
          "process.stdin.on('data', d => chunks.push(d));",
          "process.stdin.on('end', async () => {",
          "const control=process.env.OMEGA_WORKER_CONTROL_FILE;",
          "console.log('OMEGA_TURN '+JSON.stringify({kind:'question',content:'Need hosted route',evidenceRefs:['proof:hosted-control-question']}));",
          "let answer='';",
          "for(let i=0;i<80;i++){",
          "if(control && fs.existsSync(control)){",
          "const text=fs.readFileSync(control,'utf8').trim();",
          "if(text){ const lines=text.split(/\\r?\\n/).filter(Boolean); answer=JSON.parse(lines[lines.length-1]).content; break; }",
          "}",
          "await sleep(25);",
          "}",
          "console.log('OMEGA_TURN '+JSON.stringify({kind:'result',content:'hosted '+answer,evidenceRefs:['proof:hosted-control-result']}));",
          "});"
        ].join(""),
        "--task-delivery",
        "stdin",
        "--out",
        contractPath,
        "--json"
      ]);

      const admitted = await runWorkerRuntimeCommand([
        "admit",
        "--contract",
        contractPath,
        "--task",
        "prove hosted roster admission",
        "--sandbox-root",
        tmp,
        "--session-id",
        "hosted-runtime-control-session",
        "--admission-id",
        "hosted-runtime-control-admission",
        "--eval-id",
        "hosted-runtime-control-eval",
        "--worker-control-file",
        controlFilePath,
        "--worker-control-answer",
        "approved-hosted-route",
        "--require-control-answer",
        "--server",
        serverUrl,
        "--server-api-key-env",
        "OMEGA_WORKER_RUNTIME_TEST_KEY",
        "--admission-record-id",
        "hosted-runtime-control-admission-record",
        "--source",
        "hosted-cli-admit",
        "--tag",
        "hosted",
        "--out",
        admissionPath,
        "--check",
        "--json"
      ]);
      expect(admitted).toMatchObject({
        action: "worker-runtime.admit",
        admissionRecord: {
          id: "hosted-runtime-control-admission-record",
          source: "hosted-cli-admit",
          tags: expect.arrayContaining(["hosted", "control-ready"]),
          summary: expect.objectContaining({
            controlReady: true,
            controlAnswers: 1
          })
        }
      });

      const saved = await runWorkerRuntimeCommand([
        "admission-save",
        admissionPath,
        "--server",
        serverUrl,
        "--server-api-key-env",
        "OMEGA_WORKER_RUNTIME_TEST_KEY",
        "--admission-record-id",
        "hosted-runtime-control-save-record",
        "--source",
        "hosted-cli-save",
        "--tag",
        "saved",
        "--json"
      ]);
      expect(saved).toMatchObject({
        action: "worker-runtime.admission-save",
        record: {
          id: "hosted-runtime-control-save-record",
          source: "hosted-cli-save",
          tags: expect.arrayContaining(["saved", "control-ready"])
        }
      });

      const listed = await runWorkerRuntimeCommand([
        "admission-list",
        "--server",
        serverUrl,
        "--server-api-key-env",
        "OMEGA_WORKER_RUNTIME_TEST_KEY",
        "--ready",
        "--collaborative",
        "--min-control-answers",
        "1",
        "--role",
        "implementer",
        "--capability",
        "code_edit",
        "--tag",
        "hosted",
        "--json"
      ]);
      expect(listed).toMatchObject({
        action: "worker-runtime.admission-list",
        count: 1,
        records: [
          expect.objectContaining({
            id: "hosted-runtime-control-admission-record",
            runtimeId: "runtime:hosted-cli-control-terminal",
            ready: true,
            summary: expect.objectContaining({
              controlReady: true,
              controlAnswers: 1
            })
          })
        ]
      });

      const fetched = await runWorkerRuntimeCommand([
        "admission-get",
        "hosted-runtime-control-save-record",
        "--server",
        serverUrl,
        "--server-api-key-env",
        "OMEGA_WORKER_RUNTIME_TEST_KEY",
        "--json"
      ]);
      expect(fetched).toMatchObject({
        action: "worker-runtime.admission-get",
        record: {
          id: "hosted-runtime-control-save-record",
          admission: {
            protocol: "omega-worker-runtime-admission/v0",
            admissionId: "hosted-runtime-control-admission"
          }
        }
      });

      expect(postedBodies).toEqual([
        expect.objectContaining({
          id: "hosted-runtime-control-admission-record",
          source: "hosted-cli-admit",
          tags: ["hosted"]
        }),
        expect.objectContaining({
          id: "hosted-runtime-control-save-record",
          source: "hosted-cli-save",
          tags: ["saved"]
        })
      ]);
      expect(listQueries).toHaveLength(1);
      expect(listQueries[0]!.get("ready")).toBe("true");
      expect(listQueries[0]!.get("collaborative")).toBe("true");
      expect(listQueries[0]!.get("minControlAnswers")).toBe("1");
      expect(listQueries[0]!.get("role")).toBe("implementer");
      expect(listQueries[0]!.get("capability")).toBe("code_edit");
      expect(authorizedPaths).toEqual(expect.arrayContaining([
        "POST /worker-runtime-admissions",
        "GET /worker-runtime-admissions",
        "GET /worker-runtime-admissions/hosted-runtime-control-save-record"
      ]));
    } finally {
      if (previousApiKey === undefined) {
        delete process.env.OMEGA_WORKER_RUNTIME_TEST_KEY;
      } else {
        process.env.OMEGA_WORKER_RUNTIME_TEST_KEY = previousApiKey;
      }
      if (server !== undefined) {
        await closeTestServer(server);
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function runWorkerRuntimeCommand(args: string[]): Promise<any> {
  let output = "";
  const io: WorkerRuntimeCommandIo = {
    stdout: {
      write(chunk: string) {
        output += chunk;
        return true;
      }
    }
  };
  const code = await workerRuntimeCommand(args, io);
  expect(code, output).toBe(0);
  return JSON.parse(output);
}

async function listenTestServer(server: Server): Promise<string> {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

async function closeTestServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function readTestJson(request: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error("Expected JSON object request body.");
  }
  return parsed;
}

function sendTestJson(response: ServerResponse, status: number, value: JsonObject): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(`${JSON.stringify(value)}\n`);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
