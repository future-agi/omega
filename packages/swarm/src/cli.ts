/**
 * Standalone zero-dependency CLI for `@omega/swarm` (`omega-swarm`).
 * Supports `serve`, MCP server (`--stdio` / `--http` / `configs`), `node join`, `org launch`,
 * `bench`, and `demo`.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { formatBenchmarkScorecardMarkdown, runHyperscaleBenchmarks } from "./benchmarks.js";
import { OmegaNodeDaemon } from "./compute/node-daemon.js";
import { formatDemoTerminalWalkthrough, runInteractiveSwarmDemo } from "./demo.js";
import { FractalSwarmEngine } from "./fractal-engine.js";
import { ownField } from "./internal/own.js";
import {
  ALL_MCP_CLIENTS,
  generateAllMcpClientConfigs,
  generateMcpClientConfig,
  type McpClientId,
  type McpTransportMode,
} from "./mcp/client-configs.js";
import { serveSwarmMcpHttp } from "./mcp/http.js";
import { createSwarmMcpServer } from "./mcp/runtime-adapter.js";
import { serveSwarmMcpStdio } from "./mcp/stdio.js";
import { FileSwarmStateStore } from "./persistence/file-state-store.js";
import { startLiveSwarmServer } from "./serve.js";
import type { ComputeSharingMode } from "./types.js";

const execFileAsync = promisify(execFile);

const CLI_VERSION = "1.9.0";

const HELP_TEXT = [
  "omega-swarm — Standalone Omega Hyperscale Swarm CLI",
  "",
  "Usage:",
  "  omega-swarm serve [--repo <dir>] [--port 4319] [--host 127.0.0.1]",
  "                    [--state-dir <dir>] [--token <secret>] [--allow-exec]",
  "  omega-swarm mcp --stdio [--state-dir <dir>] [--allow-exec]",
  "  omega-swarm mcp --http [--host 127.0.0.1] [--port 0] [--path /mcp]",
  "                  [--token <secret>] [--state-dir <dir>] [--allow-exec]",
  "  omega-swarm mcp configs [--client <id>] [--transport stdio|http] [--url <url>]",
  "  omega-swarm node join [--host 127.0.0.1] [--port 0] [--node-id <id>]",
  "                        [--sharing shared-pool|dedicated|shared-with-parent]",
  "                        [--capacity <n>] [--token <secret>] [--allow-exec]",
  "                        [--join <fabricUrl>] [--join-token <secret>]",
  "                        [--heartbeat-ms <ms>]",
  "  omega-swarm org launch [--template <id>] [--objective <text>]",
  "                         [--budget <microUsd>] [--state-dir <dir>] [--json]",
  "  omega-swarm bench [--json <path>] [--markdown <path>] [--max-nodes <n>]",
  "  omega-swarm demo [--out <dir>] [--json] [--no-html]",
  "  omega-swarm --help | --version",
  "",
].join("\n");

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function isLoopbackHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  const unwrapped =
    lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  return LOOPBACK_HOSTS.has(unwrapped);
}

export interface SwarmCliOptions {
  readonly stdout?: NodeJS.WritableStream | undefined;
  readonly stderr?: NodeJS.WritableStream | undefined;
}

function readFlag(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === name) {
      if (i + 1 >= args.length) {
        throw new Error(`Missing value for flag ${name}`);
      }
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--") || next.trim().length === 0) {
        throw new Error(`Missing value for flag ${name}`);
      }
      return next;
    }
    if (arg !== undefined && arg.startsWith(`${name}=`)) {
      const value = arg.slice(name.length + 1);
      if (value.trim().length === 0) {
        throw new Error(`Empty value for flag ${name}`);
      }
      return value;
    }
  }
  return undefined;
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(name);
}

function parseIntFlag(args: readonly string[], name: string, fallback: number): number {
  const raw = readFlag(args, name);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed)) {
    throw new Error(`Invalid integer value for ${name}: "${raw}"`);
  }
  return parsed;
}

function writeOut(stream: NodeJS.WritableStream, text: string): void {
  stream.write(text.endsWith("\n") ? text : `${text}\n`);
}

function asClientId(raw: string | undefined): McpClientId | undefined {
  if (raw === undefined) return undefined;
  return ALL_MCP_CLIENTS.includes(raw as McpClientId) ? (raw as McpClientId) : undefined;
}

function asSharingMode(raw: string | undefined): ComputeSharingMode {
  if (raw === "shared-with-parent" || raw === "dedicated") return raw;
  return "shared-pool";
}

function waitForShutdownSignal(): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      process.off("SIGINT", done);
      process.off("SIGTERM", done);
      resolve();
    };
    process.on("SIGINT", done);
    process.on("SIGTERM", done);
  });
}

async function handleServeCommand(
  subArgs: readonly string[],
  stdout: NodeJS.WritableStream,
): Promise<number> {
  const repoDir = readFlag(subArgs, "--repo");
  const host = readFlag(subArgs, "--host") ?? "127.0.0.1";
  const port = parseIntFlag(subArgs, "--port", 4319);
  const stateDir = readFlag(subArgs, "--state-dir");
  const explicitToken = readFlag(subArgs, "--token");
  const allowExec = hasFlag(subArgs, "--allow-exec");
  const needsAutoToken = (allowExec || !isLoopbackHost(host)) && explicitToken === undefined;
  const authToken = needsAutoToken ? randomBytes(32).toString("hex") : explicitToken;

  const started = await startLiveSwarmServer({
    host,
    port,
    allowExec,
    ...(repoDir !== undefined ? { repoDir } : {}),
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(authToken !== undefined ? { authToken } : {}),
  });

  writeOut(
    stdout,
    JSON.stringify({
      event: "listening",
      url: started.url,
      port: started.port,
      mcpUrl: started.mcpUrl,
      fabricUrl: started.fabricUrl,
      federationUrl: started.federationUrl,
      restoredSwarms: started.restoredSwarms,
      allowExec,
      ...(needsAutoToken && authToken !== undefined ? { authToken } : {}),
    }),
  );
  await waitForShutdownSignal();
  await started.daemon.stop();
  return 0;
}

async function handleMcpCommand(
  subArgs: readonly string[],
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): Promise<number> {
  const sub = subArgs[0];
  if (sub === "configs") {
    const clientRaw = readFlag(subArgs, "--client");
    const client = asClientId(clientRaw);
    if (clientRaw !== undefined && client === undefined) {
      writeOut(
        stderr,
        `Unknown MCP client "${clientRaw}". Expected: ${ALL_MCP_CLIENTS.join(", ")}`,
      );
      return 1;
    }
    const transportRaw = readFlag(subArgs, "--transport");
    const transport: McpTransportMode = transportRaw === "http" ? "http" : "stdio";
    const httpUrl = readFlag(subArgs, "--url");
    const configOpts = {
      transport,
      ...(httpUrl !== undefined ? { httpUrl } : {}),
    };
    const result =
      client !== undefined
        ? generateMcpClientConfig(client, configOpts)
        : generateAllMcpClientConfigs(configOpts);
    writeOut(stdout, JSON.stringify(result, null, 2));
    return 0;
  }

  const stateDir = readFlag(subArgs, "--state-dir");
  const allowExec = hasFlag(subArgs, "--allow-exec");
  let server: ReturnType<typeof createSwarmMcpServer>["server"];
  if (stateDir !== undefined) {
    const engine = new FractalSwarmEngine();
    const stateStore = new FileSwarmStateStore(stateDir);
    const signingKey = stateStore.getOrCreateSigningKey();
    const restored = await stateStore.restoreIntoEngine(engine, signingKey);
    server = createSwarmMcpServer({
      engine,
      stateStore,
      signingSecret: signingKey,
      allowExec,
      verifierLeavesBySwarm: restored.verifierLeavesBySwarm,
      memoryLessons: restored.memoryLessons,
      timeMachineEvents: restored.timeMachineEvents,
      ...(restored.genome !== undefined ? { genome: restored.genome } : {}),
      timeMachine: restored.timeMachine,
    }).server;
  } else {
    server = createSwarmMcpServer({ allowExec }).server;
  }
  if (hasFlag(subArgs, "--http")) {
    const host = readFlag(subArgs, "--host") ?? "127.0.0.1";
    const port = parseIntFlag(subArgs, "--port", 0);
    const endpointPath = readFlag(subArgs, "--path") ?? "/mcp";
    const authToken = readFlag(subArgs, "--token");
    const httpServer = await serveSwarmMcpHttp(server, {
      host,
      port,
      path: endpointPath,
      ...(authToken !== undefined ? { authToken } : {}),
    });
    writeOut(
      stdout,
      JSON.stringify({
        event: "listening",
        transport: "http",
        url: httpServer.url,
        healthUrl: httpServer.healthUrl,
        port: httpServer.port,
      }),
    );
    await waitForShutdownSignal();
    await httpServer.close();
    return 0;
  }

  if (hasFlag(subArgs, "--stdio") || subArgs.length === 0) {
    const stdioServer = serveSwarmMcpStdio(server);
    await stdioServer.done;
    return 0;
  }

  writeOut(stderr, `Unknown mcp option: ${subArgs.join(" ")}`);
  return 1;
}

async function handleNodeCommand(
  subArgs: readonly string[],
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): Promise<number> {
  if (subArgs[0] !== "join") {
    writeOut(stderr, `Unknown node subcommand "${subArgs[0] ?? ""}". Expected "join".`);
    return 1;
  }
  const host = readFlag(subArgs, "--host") ?? "127.0.0.1";
  const port = parseIntFlag(subArgs, "--port", 0);
  const nodeId = readFlag(subArgs, "--node-id");
  const sharing = asSharingMode(readFlag(subArgs, "--sharing"));
  const maxSlots = parseIntFlag(subArgs, "--capacity", 8);
  const authSecret = readFlag(subArgs, "--token");
  const allowExec = hasFlag(subArgs, "--allow-exec");
  if ((allowExec || !isLoopbackHost(host)) && authSecret === undefined) {
    writeOut(
      stderr,
      "Refusing to start omega-node without --token when --allow-exec or a non-loopback host is used.",
    );
    return 1;
  }
  const joinFabricUrl = readFlag(subArgs, "--join");
  const joinToken = readFlag(subArgs, "--join-token");
  const rawHeartbeatMs = readFlag(subArgs, "--heartbeat-ms");
  const heartbeatIntervalMs =
    rawHeartbeatMs !== undefined ? parseIntFlag(subArgs, "--heartbeat-ms", 15_000) : undefined;

  const daemon = new OmegaNodeDaemon({
    ...(nodeId !== undefined ? { nodeId } : {}),
    sharing,
    maxSlots,
    allowExec,
    ...(authSecret !== undefined ? { authSecret } : {}),
    ...(joinFabricUrl !== undefined ? { joinFabricUrl } : {}),
    ...(joinToken !== undefined ? { joinToken } : {}),
    ...(heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs } : {}),
    onJoinError(phase, err) {
      writeOut(stderr, `omega-node ${phase} warning: ${err.message}`);
    },
    ...(allowExec
      ? {
          async onExec(payload) {
            try {
              const timeout = Math.min(30_000, Math.max(500, payload.timeoutMs ?? 10_000));
              const res = await execFileAsync(payload.command, [...payload.args], {
                ...(payload.cwd !== undefined ? { cwd: payload.cwd } : {}),
                timeout,
                encoding: "utf8",
                maxBuffer: 4 * 1024 * 1024,
              });
              return { exitCode: 0, stdout: res.stdout, stderr: res.stderr };
            } catch (err) {
              const e = err as {
                code?: number;
                stdout?: string;
                stderr?: string;
                message?: string;
              };
              return {
                exitCode: typeof e.code === "number" ? e.code : 1,
                stdout: typeof e.stdout === "string" ? e.stdout : "",
                stderr: typeof e.stderr === "string" ? e.stderr : (e.message ?? String(err)),
              };
            }
          },
        }
      : {}),
  });

  const url = await daemon.start(host, port);
  const boundPort = Number.parseInt(new URL(url).port, 10);
  const desc = daemon.describe();
  writeOut(
    stdout,
    JSON.stringify({
      event: "listening",
      nodeId: desc.nodeId,
      url,
      port: boundPort,
      arch: desc.arch,
      os: desc.os,
      sharing: desc.sharing,
      maxSlots: desc.maxSlots,
      ...(joinFabricUrl !== undefined ? { joinFabricUrl } : {}),
    }),
  );
  await waitForShutdownSignal();
  await daemon.stop();
  return 0;
}

async function handleOrgCommand(
  subArgs: readonly string[],
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): Promise<number> {
  if (subArgs[0] !== "launch") {
    writeOut(stderr, `Unknown org subcommand "${subArgs[0] ?? ""}". Expected "launch".`);
    return 1;
  }
  const templateId = readFlag(subArgs, "--template") ?? "engineering-swarm";
  const objective = readFlag(subArgs, "--objective");
  const rawBudget = readFlag(subArgs, "--budget");
  const stateDir = readFlag(subArgs, "--state-dir");
  const engine = new FractalSwarmEngine();
  let stateStore: FileSwarmStateStore | undefined;
  let restoredExtras: Awaited<ReturnType<FileSwarmStateStore["restoreIntoEngine"]>> | undefined;
  let signingKey: string | undefined;
  if (stateDir !== undefined) {
    stateStore = new FileSwarmStateStore(stateDir);
    signingKey = stateStore.getOrCreateSigningKey();
    restoredExtras = await stateStore.restoreIntoEngine(engine, signingKey);
  }
  const blueprint = engine.blueprints.get(templateId);
  if (blueprint === undefined) {
    writeOut(
      stderr,
      `Unknown OrgBlueprint template "${templateId}". Available: ${engine.blueprints
        .list()
        .map((b) => b.blueprintId)
        .join(", ")}`,
    );
    return 1;
  }
  let budgetCapMicroUsd: bigint | undefined;
  if (rawBudget !== undefined) {
    if (!/^\d+$/.test(rawBudget)) {
      throw new Error(`Invalid integer value for --budget: "${rawBudget}"`);
    }
    budgetCapMicroUsd = BigInt(rawBudget);
  }
  const launched = engine.createFromBlueprint(blueprint, {
    ...(objective !== undefined ? { objective } : {}),
    ...(budgetCapMicroUsd !== undefined ? { budgetCapMicroUsd } : {}),
  });

  if (stateStore !== undefined) {
    stateStore.appendWal(
      "org.launched",
      { templateId: blueprint.blueprintId, label: launched.swarm.label },
      launched.swarm.id,
    );
    stateStore.saveSnapshot({
      engine,
      ...(restoredExtras?.genome !== undefined ? { genome: restoredExtras.genome } : {}),
      ...(restoredExtras !== undefined
        ? {
            verifierLeavesBySwarm: restoredExtras.verifierLeavesBySwarm,
            memoryLessons: restoredExtras.memoryLessons,
            timeMachineEvents: restoredExtras.timeMachineEvents,
          }
        : {}),
      ...(signingKey !== undefined ? { signingKey } : {}),
    });
  }

  const payload = {
    swarmId: launched.swarm.id,
    blueprintId: blueprint.blueprintId,
    label: launched.swarm.label,
    objective: launched.swarm.objective,
    nodeCount: engine.getNodeCount(launched.swarm.id),
    rootNodeId: launched.swarm.rootNodeId,
    ...(stateDir !== undefined ? { stateDir } : {}),
  };
  writeOut(stdout, JSON.stringify(payload, null, 2));
  return 0;
}

async function handleBenchCommand(
  subArgs: readonly string[],
  stdout: NodeJS.WritableStream,
): Promise<number> {
  const maxNodes = parseIntFlag(subArgs, "--max-nodes", 1_000_000);
  const jsonOut = readFlag(subArgs, "--json");
  const mdOut = readFlag(subArgs, "--markdown");

  const report = await runHyperscaleBenchmarks({ maxNodes });
  const jsonText = `${JSON.stringify(
    report,
    (_key, value) => (typeof value === "bigint" ? value.toString() : value),
    2,
  )}\n`;
  const markdownText = formatBenchmarkScorecardMarkdown(report);

  if (jsonOut !== undefined) {
    mkdirSync(dirname(jsonOut), { recursive: true });
    writeFileSync(jsonOut, jsonText, "utf8");
  }
  if (mdOut !== undefined) {
    mkdirSync(dirname(mdOut), { recursive: true });
    writeFileSync(mdOut, markdownText, "utf8");
  }

  writeOut(stdout, markdownText);
  return 0;
}

async function handleDemoCommand(
  subArgs: readonly string[],
  stdout: NodeJS.WritableStream,
): Promise<number> {
  const outDir = readFlag(subArgs, "--out");
  const jsonOutput = hasFlag(subArgs, "--json");
  const writeHtml = !hasFlag(subArgs, "--no-html");

  const report = await runInteractiveSwarmDemo({
    ...(outDir !== undefined ? { outDir } : {}),
    html: writeHtml,
    quiet: true,
  });

  if (jsonOutput) {
    writeOut(
      stdout,
      JSON.stringify(
        report,
        (_key, value) => (typeof value === "bigint" ? value.toString() : value),
        2,
      ),
    );
  } else {
    writeOut(stdout, formatDemoTerminalWalkthrough(report));
  }
  return report.allPassed ? 0 : 1;
}

/** Run the `@omega/swarm` CLI with the given arguments and return an exit status code. */
export async function runSwarmCli(
  argv: readonly string[],
  options?: SwarmCliOptions,
): Promise<number> {
  const stdout = ownField(options, "stdout") ?? process.stdout;
  const stderr = ownField(options, "stderr") ?? process.stderr;

  if (argv.length === 0 || hasFlag(argv, "--help") || hasFlag(argv, "-h")) {
    writeOut(stdout, HELP_TEXT);
    return 0;
  }
  if (hasFlag(argv, "--version") || hasFlag(argv, "-v")) {
    writeOut(stdout, CLI_VERSION);
    return 0;
  }

  const command = argv[0];
  const rest = argv.slice(1);
  try {
    switch (command) {
      case "serve":
        return await handleServeCommand(rest, stdout);
      case "mcp":
        return await handleMcpCommand(rest, stdout, stderr);
      case "node":
        return await handleNodeCommand(rest, stdout, stderr);
      case "org":
        return await handleOrgCommand(rest, stdout, stderr);
      case "bench":
        return await handleBenchCommand(rest, stdout);
      case "demo":
        return await handleDemoCommand(rest, stdout);
      default:
        writeOut(stderr, `Unknown command "${command}". Run "omega-swarm --help" for usage.`);
        return 1;
    }
  } catch (error) {
    writeOut(stderr, error instanceof Error ? error.message : String(error));
    return 1;
  }
}

const isMain = process.argv[1] !== undefined && process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const exitCode = await runSwarmCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
