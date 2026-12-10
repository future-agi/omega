import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "@omega/studio";
import { writeLocalRecord, type LocalDeploymentRecord, type LocalRevision } from "../deploy/local-record.js";
import { serveDevRoutes } from "./dev-routes.js";

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeLocalDeploymentRecord(
  root: string,
  name: string,
  stopped: { at: string; by: string; cancelInFlight: boolean } | null,
  generation: number
): void {
  const rev: LocalRevision = {
    revision: 1,
    status: "live",
    image: `omega-deploy-${name}:r1`,
    container: `omega-deploy-${name}-r1`,
    createdAt: "2026-12-10T09:55:00.000Z",
    bundleSha256: "a".repeat(64),
    contentSha256: "b".repeat(64)
  };
  const record: LocalDeploymentRecord = {
    schema: "omega-local-deployment/1",
    name,
    prefix: "omega-deploy",
    port: 34973,
    volume: `omega-deploy-${name}-data`,
    studio: true,
    current: 1,
    ...(stopped !== null ? { stopped } : { stopped: null }),
    revisions: [rev],
    events: [
      {
        at: "2026-12-10T09:55:00.000Z",
        action: "deploy",
        revision: 1,
        previousRevision: null,
        outcome: "succeeded",
        actor: "cli"
      }
    ]
  };
  writeLocalRecord(root, record, generation);
}

async function invoke(
  routes: ReturnType<typeof serveDevRoutes>,
  method: string,
  url: string,
  body?: unknown
): Promise<{ handled: boolean; status: number; body: unknown }> {
  const payload = body === undefined ? "" : JSON.stringify(body);
  const req = Readable.from(payload.length > 0 ? [Buffer.from(payload, "utf8")] : []) as unknown as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = {};
  let status = 0;
  let text = "";
  const res = {
    writeHead(code: number) { status = code; return this; },
    end(chunk?: string | Buffer) { if (chunk !== undefined) text += String(chunk); }
  } as unknown as ServerResponse;
  const pathname = url.includes("?") ? url.slice(0, url.indexOf("?")) : url;
  const handled = await routes.handle(req, res, pathname);
  return { handled, status, body: text.length > 0 ? JSON.parse(text) : undefined };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("serveDevRoutes local Docker deployment listing, stop, and resume under omega dev", () => {
  it("lists .omega/deploy/local/* deployments, serves events, and supports POST stop & resume", async () => {
    const root = makeTempDir("omega-dev-deployments-");
    const storePath = path.join(root, ".omega", "studio.sqlite");
    writeLocalDeploymentRecord(root, "order-support", null, 0);
    const devStore = await StudioDevStore.open({ location: storePath });

    const stopSpy = vi.fn(async (name: string) => {
      writeLocalDeploymentRecord(root, name, {
        at: "2026-12-10T10:05:00.000Z",
        by: "studio",
        cancelInFlight: false
      }, 1);
    });
    const resumeSpy = vi.fn(async (name: string) => {
      writeLocalDeploymentRecord(root, name, null, 2);
    });

    const routes = serveDevRoutes({
      devStore,
      projectRoot: root,
      project: () => ({ name: "order-support", root, source: "manifest", entries: [] }) as never,
      studio: { host: "127.0.0.1", port: 4191, token: "dev-token" },
      localDeployments: {
        runtimeStop: async () => undefined,
        runtimeRuns: async () => undefined,
        runtimeContainer: async () => "running",
        control: { stop: stopSpy, resume: resumeSpy }
      }
    });

    try {
      const initial = await invoke(routes, "GET", "/studio/v1/deployments");
      expect(initial.handled).toBe(true);
      expect(initial.status).toBe(200);
      expect(initial.body).toMatchObject([
        { name: "order-support", status: "live", currentRevision: 1, url: "http://127.0.0.1:34973" }
      ]);

      const events = await invoke(routes, "GET", "/studio/v1/deployments/order-support/events?limit=10");
      expect(events.status).toBe(200);
      expect(events.body).toMatchObject({ total: 1 });

      const stopped = await invoke(routes, "POST", "/studio/v1/deployments/order-support/stop", { reason: "maintenance" });
      expect(stopped.handled).toBe(true);
      expect(stopped.status).toBe(200);
      expect(stopSpy).toHaveBeenCalledWith("order-support", { reason: "maintenance" });
      expect(stopped.body).toMatchObject({ name: "order-support", status: "stopped" });

      const listAfterStop = await invoke(routes, "GET", "/studio/v1/deployments");
      expect(listAfterStop.body).toMatchObject([{ name: "order-support", status: "stopped" }]);

      const resumed = await invoke(routes, "POST", "/studio/v1/deployments/order-support/resume", {});
      expect(resumed.status).toBe(200);
      expect(resumeSpy).toHaveBeenCalledWith("order-support");
      expect(resumed.body).toMatchObject({ name: "order-support", status: "live" });

      const missing = await invoke(routes, "POST", "/studio/v1/deployments/no-such-dep/stop", {});
      expect(missing.status).toBe(404);
    } finally {
      await routes.stop();
      await devStore.close();
    }
  });
});
