/**
 * @module harness-os/sandbox-conformance/service-cases
 *
 * The EXECUTED assertions that define what "implements {@link SandboxServiceHost}" means.
 * Like the exec cases, each runs a REAL service against a live provider and throws on the
 * first contract violation. One identical suite runs against BOTH the local provider
 * (detached host subprocess) and the container provider (persistent `run -d` container),
 * so a behavioural divergence between them shows up as a failing case.
 *
 * ## Why the server command comes from the context
 *
 * A service needs an in-sandbox HTTP server, but the local provider runs on the host
 * (where an interpreter exists) and the container provider runs a minimal image (no
 * interpreter, only a shell + `nc`). So the ASSERTIONS are identical while the exact
 * server binary is supplied per-environment by {@link ServiceConformanceContext.server} -
 * the same pattern the exec kit uses to inject `outputCapBytes`/`timeoutKillMs`. The
 * server always serves a fixed body on the chosen port AND echoes a startup marker to
 * stdout, so the reachability, body, and log-capture assertions all bind.
 */
import { randomBytes } from "node:crypto";
import http from "node:http";
import { probeReachable, SERVICE_LOOPBACK_HOST } from "../sandbox/service-support.js";
import type { SandboxProvider, SandboxServiceHost, SandboxWorkspace, SandboxWorkspaceSpec } from "../sandbox/index.js";

/** A per-environment server the cases launch: serves `body` on a port and echoes `startupLog`. */
export interface ConformanceServer {
  readonly command: string;
  readonly argv?: readonly string[];
  /** Files seeded into the workspace the server needs (e.g. a served document). */
  readonly files?: Readonly<Record<string, string>>;
  /** A line the server writes to stdout at startup, asserted present in captured logs. */
  readonly startupLog: string;
}

/** Everything a service case needs, without owning cleanup: the runner tracks + destroys workspaces. */
export interface ServiceConformanceContext {
  readonly provider: SandboxProvider;
  readonly serviceHost: SandboxServiceHost;
  createWorkspace(spec?: SandboxWorkspaceSpec): Promise<SandboxWorkspace>;
  /** Build the in-sandbox server that serves `body` on `port`. */
  server(port: number, body: string): ConformanceServer;
  /** A port to bind. For local it is the real host port; for the container the in-container port. */
  pickPort(): number;
}

/** One service conformance case: `run` returns a human detail on success and THROWS on failure. */
export interface ServiceConformanceCase {
  readonly name: string;
  run(ctx: ServiceConformanceContext): Promise<string>;
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : undefined;
}

/** GET a URL and resolve its body text (the harness always runs in Node). */
function httpGetBody(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 4_000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolve(body));
    });
    req.once("timeout", () => {
      req.destroy();
      reject(new Error("http get timed out"));
    });
    req.once("error", reject);
  });
}

/**
 * GET until the body matches `expected` or attempts run out. A single-connection server
 * (the container `nc` loop rebinds between connections) can momentarily refuse right after
 * the readiness probe consumed its one accept, so the assertion retries rather than flake.
 */
async function httpGetBodyRetry(url: string, expected: string, attempts: number): Promise<string> {
  let last = "";
  for (let i = 0; i < attempts; i += 1) {
    try {
      last = await httpGetBody(url);
      if (last === expected) {
        return last;
      }
    } catch {
      // connection refused during a rebind window; retry
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return last;
}

/** Poll a service's captured logs until `marker` appears or the budget elapses. */
async function waitForLog(
  ctx: ServiceConformanceContext,
  ws: SandboxWorkspace,
  serviceId: string,
  marker: string,
  timeoutMs: number
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let stdout = "";
  do {
    const logs = await ctx.serviceHost.serviceLogs(ws, serviceId);
    stdout = logs.stdout;
    if (stdout.includes(marker)) {
      return stdout;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  return stdout;
}

/** Assert a loopback port is NOT reachable (connection refused), the post-stop guarantee. */
async function assertRefused(port: number, message: string): Promise<void> {
  const probe = await probeReachable({
    host: SERVICE_LOOPBACK_HOST,
    port,
    protocol: "tcp",
    timeoutMs: 750
  });
  assert(!probe.reachable, message);
}

/**
 * The cases every {@link SandboxServiceHost} MUST satisfy. Added by the runner only when
 * the caller passes a `services` config, and only if the provider actually implements the
 * capability (else the runner records a single explicit failure).
 */
export const SERVICE_CONFORMANCE_CASES: readonly ServiceConformanceCase[] = [
  {
    name: "service-start-reachable-body-loopback-logs-stop",
    run: async (ctx) => {
      const port = ctx.pickPort();
      const body = `OMEGA_SVC_BODY_${randomBytes(6).toString("hex")}`;
      const server = ctx.server(port, body);
      const ws = await ctx.createWorkspace(server.files ? { files: server.files } : undefined);

      const record = await ctx.serviceHost.startService(ws, {
        id: "web",
        command: server.command,
        ...(server.argv ? { argv: server.argv } : {}),
        ports: [{ containerPort: port, protocol: "http" }],
        healthPath: "/",
        readinessTimeoutMs: 15_000
      });

      // running means REACHABLE, with a REAL loopback host port (never 0.0.0.0).
      assert(record.status === "running", `expected running, got ${record.status} (${record.detail ?? ""})`);
      assert(record.ports.length === 1, `expected 1 port binding, got ${record.ports.length}`);
      const binding = record.ports[0]!;
      assert(binding.hostPort > 0, "binding must carry a real host port");
      // A loopback binding is the never-on-0.0.0.0 guarantee: the published host side is 127.0.0.1 only.
      assert(binding.host === SERVICE_LOOPBACK_HOST, `binding host must be loopback (never 0.0.0.0), got ${binding.host}`);
      assert(typeof binding.url === "string" && binding.url.includes(String(binding.hostPort)), "http binding must expose a url");

      // The served body is retrievable over the published host port.
      const got = await httpGetBodyRetry(binding.url as string, body, 8);
      assert(got === body, `served body mismatch: expected ${JSON.stringify(body)}, got ${JSON.stringify(got)}`);

      // Output was captured (bounded): the startup marker is present (poll for the async data event).
      const stdout = await waitForLog(ctx, ws, "web", server.startupLog, 3_000);
      assert(stdout.includes(server.startupLog), `captured logs missing startup marker: ${JSON.stringify(stdout.slice(0, 200))}`);

      // listServices reflects the running service.
      const listed = await ctx.serviceHost.listServices(ws);
      assert(listed.some((s) => s.id === "web" && s.status === "running"), "listServices must report the running service");

      // stop => terminated, and the host port is refused afterward.
      const stopped = await ctx.serviceHost.stopService(ws, "web");
      assert(stopped.status === "killed" || stopped.status === "exited", `expected terminated, got ${stopped.status}`);
      await assertRefused(binding.hostPort, "the host port must be refused after stopService");
      return `service reachable on loopback:${binding.hostPort}, body served, logs captured, stopped and refused`;
    }
  },
  {
    name: "service-destroy-kills",
    run: async (ctx) => {
      const port = ctx.pickPort();
      const body = "OMEGA_SVC_DESTROY";
      const server = ctx.server(port, body);
      const ws = await ctx.createWorkspace(server.files ? { files: server.files } : undefined);
      const record = await ctx.serviceHost.startService(ws, {
        id: "doomed",
        command: server.command,
        ...(server.argv ? { argv: server.argv } : {}),
        ports: [{ containerPort: port, protocol: "http" }],
        healthPath: "/",
        readinessTimeoutMs: 15_000
      });
      assert(record.status === "running", `expected running before destroy, got ${record.status}`);
      const hostPort = record.ports[0]!.hostPort;

      // Destroying the workspace stops the service (services die with the sandbox).
      await ctx.provider.destroyWorkspace(ws);
      await assertRefused(hostPort, "destroying the workspace must stop the service (port refused)");
      return `workspace destroy killed the service; loopback:${hostPort} refused`;
    }
  },
  {
    name: "service-duplicate-id-fails-closed",
    run: async (ctx) => {
      const port = ctx.pickPort();
      const body = "OMEGA_SVC_DUP";
      const server = ctx.server(port, body);
      const ws = await ctx.createWorkspace(server.files ? { files: server.files } : undefined);
      await ctx.serviceHost.startService(ws, {
        id: "dup",
        command: server.command,
        ...(server.argv ? { argv: server.argv } : {}),
        ports: [{ containerPort: port, protocol: "http" }],
        healthPath: "/",
        readinessTimeoutMs: 15_000
      });
      let code: string | undefined;
      try {
        await ctx.serviceHost.startService(ws, {
          id: "dup",
          command: server.command,
          ...(server.argv ? { argv: server.argv } : {}),
          ports: [{ containerPort: ctx.pickPort(), protocol: "http" }],
          readinessTimeoutMs: 2_000
        });
      } catch (error) {
        code = errorCode(error);
      }
      assert(code === "duplicate_service", `expected duplicate_service, got ${code ?? "no error"}`);
      return "re-using a live service id fails closed (duplicate_service)";
    }
  },
  {
    name: "service-unreachable-fails-closed",
    run: async (ctx) => {
      // A command that never binds the declared port must fail readiness with a typed error.
      const port = ctx.pickPort();
      const ws = await ctx.createWorkspace();
      let code: string | undefined;
      try {
        await ctx.serviceHost.startService(ws, {
          id: "never-binds",
          command: "sh",
          argv: ["-c", "sleep 30"],
          ports: [{ containerPort: port, protocol: "tcp" }],
          readinessTimeoutMs: 1_500
        });
      } catch (error) {
        code = errorCode(error);
      }
      assert(code === "service_unreachable", `expected service_unreachable, got ${code ?? "no error"}`);
      // The failed service left no live binding behind.
      await assertRefused(port, "a service that failed readiness must not leave a live port");
      return "a service whose port never becomes reachable fails closed (service_unreachable)";
    }
  }
];
