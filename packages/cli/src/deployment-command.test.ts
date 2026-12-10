import http, { type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deploymentCommand, type DeploymentCommandIo } from "./deployment-command.js";

let server: Server | undefined;

afterEach(async () => {
  if (server !== undefined) {
    await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
    server = undefined;
  }
});

describe("deployment CLI command", () => {
  it("checks deployment health and can persist evidence", async () => {
    const baseUrl = await startHealthServer();
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-deployment-cli-"));
    const outPath = path.join(tmp, "deployment.health.json");
    try {
      const result = await runDeploymentCommand([
        "check",
        "--endpoint",
        `${baseUrl}/health`,
        "--id",
        "cli-local-server",
        "--expected-status",
        "200",
        "--expected-body-contains",
        "true",
        "--out",
        outPath,
        "--json"
      ]);

      expect(result.code).toBe(0);
      expect(result.json).toMatchObject({
        action: "deployment.check",
        target: expect.objectContaining({ id: "cli-local-server", status: "ready" }),
      health: expect.objectContaining({ targetId: "cli-local-server", status: "ready", passed: true })
      });
      expect(JSON.parse(await readFile(outPath, "utf8"))).toMatchObject({
        health: expect.objectContaining({ status: "ready", passed: true })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("adds adapter readiness evidence for hosted launch targets", async () => {
    const baseUrl = await startHealthServer();
    const result = await runDeploymentCommand([
      "check",
      "--endpoint",
      `${baseUrl}/health`,
      "--id",
      "cli-hosted-worker",
      "--adapter",
      "hosted-worker",
      "--expected-status",
      "200",
      "--expected-body-contains",
      "true",
      "--required-capability",
      "health_check,release_invocation,rollback",
      "--observed-capability",
      "health_check",
      "--observed-capability",
      "release_invocation",
      "--observed-capability",
      "rollback",
      "--credential-ref",
      "DEPLOYMENT_HEALTH_TOKEN",
      "--resolved-credential-ref",
      "DEPLOYMENT_HEALTH_TOKEN",
      "--secret-ref",
      "deploy/health-token",
      "--resolved-secret-ref",
      "deploy/health-token",
      "--rollback-ref",
      "release_previous",
      "--json"
    ]);

    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({
      target: expect.objectContaining({
        id: "cli-hosted-worker",
        status: "ready",
        metadata: expect.objectContaining({
          deploymentAdapterReadiness: expect.objectContaining({
            adapter: "hosted-worker",
            status: "ready",
            ready: true
          })
        })
      }),
      adapterReadiness: expect.objectContaining({
        targetId: "cli-hosted-worker",
        adapter: "hosted-worker",
        missingCapabilities: [],
        missingCredentialRefs: [],
        missingSecretRefs: []
      }),
      health: expect.objectContaining({
        metadata: expect.objectContaining({
          deploymentAdapterReadiness: expect.objectContaining({
            adapter: "hosted-worker",
            status: "ready",
            ready: true
          })
        })
      })
    });
  });
});

async function startHealthServer(): Promise<string> {
  server = http.createServer((request, response) => {
    if (request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: false }));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP server address.");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function runDeploymentCommand(args: string[]): Promise<{ readonly code: number; readonly json: any }> {
  const chunks: string[] = [];
  const io: DeploymentCommandIo = {
    stdout: {
      write(chunk: string): void {
        chunks.push(chunk);
      }
    }
  };
  const code = await deploymentCommand(args, io);
  return { code, json: JSON.parse(chunks.join("")) as any };
}
