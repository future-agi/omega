import { spawnSync } from "node:child_process";
import http from "node:http";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import { valueAfter } from "./utils.js";
import { userNodeCommand } from "@omega/studio";

export interface TuiSimFixtureTools {
  readonly path?: string;
  readonly instructions?: string;
  readonly tools: readonly ToolDefinition[];
}

interface NativeFixtureTool {
  readonly name: string;
  readonly nativeName: string;
  readonly requestor: "assistant" | "user";
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly toolType?: string;
  readonly readOnly?: boolean;
}

interface FixtureConfig {
  readonly kind?: string;
  readonly domain?: string;
  readonly instructions?: string;
  readonly bridgePath?: string;
  readonly statePath?: string;
  readonly tools?: readonly NativeFixtureTool[];
  readonly service?: {
    readonly transport?: string;
    readonly url?: string;
    readonly token?: string;
  };
}

export function resolveTuiSimToolFixturePath(
  args: readonly string[],
  env: NodeJS.ProcessEnv | undefined,
  workspaceRoot: string
): string | undefined {
  const raw = valueAfter(args, "--tui-sim-tool-fixture") ?? env?.OMEGA_TUI_SIM_TOOL_FIXTURE;
  return raw !== undefined && raw.trim().length > 0 ? resolve(workspaceRoot, raw) : undefined;
}

export function loadTuiSimFixtureTools(input: {
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly workspaceRoot: string;
}): TuiSimFixtureTools {
  const fixturePath = resolveTuiSimToolFixturePath(input.args, input.env, input.workspaceRoot);
  if (fixturePath === undefined) return { tools: [] };
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as FixtureConfig;
  if (
    fixture.kind !== "omega-tui-sim-tool-fixture/v1" &&
    fixture.kind !== "omega-tui-sim-tool-fixture/v2" &&
    fixture.kind !== "omega-tui-sim-tool-fixture/v3"
  ) {
    throw new Error(`unsupported TUI simulation fixture kind in ${fixturePath}`);
  }
  if (fixture.domain === "tau2-telecom") {
    return createNativeTau2FixtureTools(fixturePath, fixture);
  }
  if (fixture.domain === "webarena") {
    return {
      path: fixturePath,
      instructions: fixture.instructions ?? [
        "WebArena simulation environment context is loaded for this task.",
        "Use the benchmark site URLs supplied in the task fixture. Do not treat localhost default pages as the target site.",
      ].join(" "),
      tools: [],
    };
  }
  // Only fixtures demanding native tool wiring need per-domain support; an
  // instructions-only fixture from any benchmark family passes straight through.
  if (fixture.tools !== undefined || fixture.service !== undefined || fixture.bridgePath !== undefined) {
    throw new Error(`unsupported TUI simulation fixture domain ${String(fixture.domain)} with native tools`);
  }
  return {
    path: fixturePath,
    ...(fixture.instructions !== undefined ? { instructions: fixture.instructions } : {}),
    tools: [],
  };
}

function createNativeTau2FixtureTools(fixturePath: string, fixture: FixtureConfig): TuiSimFixtureTools {
  if (fixture.kind === "omega-tui-sim-tool-fixture/v3") {
    if (
      fixture.service?.transport !== "http-loopback" ||
      !fixture.service.url ||
      !fixture.service.token ||
      !Array.isArray(fixture.tools)
    ) {
      throw new Error(`Tau2 fixture ${fixturePath} is missing its private tool service or tool schemas`);
    }
    return {
      path: fixturePath,
      ...(fixture.instructions !== undefined ? { instructions: fixture.instructions } : {}),
      tools: fixture.tools.map((tool) => nativeServiceFixtureTool(fixture.service!, tool))
    };
  }
  if (fixture.kind !== "omega-tui-sim-tool-fixture/v2") {
    throw new Error(`Tau2 fixture ${fixturePath} must use omega-tui-sim-tool-fixture/v2 or v3`);
  }
  if (!fixture.bridgePath || !fixture.statePath || !Array.isArray(fixture.tools)) {
    throw new Error(`Tau2 fixture ${fixturePath} is missing bridgePath, statePath, or tools`);
  }
  const bridgePath = resolve(dirname(fixturePath), fixture.bridgePath);
  const statePath = resolve(dirname(fixturePath), fixture.statePath);
  return {
    path: fixturePath,
    ...(fixture.instructions !== undefined ? { instructions: fixture.instructions } : {}),
    tools: fixture.tools.map((tool) => nativeFixtureTool(bridgePath, statePath, tool)),
  };
}

function nativeServiceFixtureTool(
  service: NonNullable<FixtureConfig["service"]>,
  tool: NativeFixtureTool
): ToolDefinition {
  const readOnly = tool.readOnly === true;
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: {
      title: tool.name,
      readOnly,
      destructive: false,
      idempotent: readOnly,
      openWorld: false,
      risk: readOnly ? "low" : "medium",
      approval: { mode: "never", reason: "This mutates only the run-local private Tau2 service state." },
      provenance: { kind: "local", source: "@omega/cli/tui-sim-fixture-service" }
    },
    execute(toolInput) {
      return callFixtureService(service, tool.name, toolInput);
    }
  };
}

function callFixtureService(
  service: NonNullable<FixtureConfig["service"]>,
  toolName: string,
  toolInput: JsonObject
): Promise<JsonValue> {
  return new Promise((resolveCall, reject) => {
    const body = JSON.stringify({ toolName, arguments: fixtureToolArguments(toolInput) });
    const target = new URL(service.url!);
    const request = http.request({
      hostname: target.hostname,
      port: Number(target.port),
      path: "/call",
      method: "POST",
      headers: {
        authorization: `Bearer ${service.token}`,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body)
      },
      timeout: 60_000
    }, (response) => {
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { raw += chunk; });
      response.on("end", () => {
        let output: { readonly ok?: boolean; readonly result?: JsonValue; readonly error?: JsonValue } | undefined;
        try { output = JSON.parse(raw) as typeof output; } catch { output = undefined; }
        if (response.statusCode !== 200 || output === undefined) {
          reject(new Error(`Tau2 private tool service failed for ${toolName}: HTTP ${response.statusCode ?? "?"} ${raw.slice(-1000)}`));
          return;
        }
        resolveCall(output.ok === false
          ? { ok: false, error: output.error ?? output.result ?? "Tau2 tool call failed" }
          : output.result ?? null);
      });
    });
    request.on("timeout", () => request.destroy(new Error("Tau2 private tool service timed out")));
    request.on("error", reject);
    request.end(body);
  });
}

function nativeFixtureTool(
  bridgePath: string,
  statePath: string,
  tool: NativeFixtureTool
): ToolDefinition {
  const readOnly = tool.readOnly === true;
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: {
      title: tool.name,
      readOnly,
      destructive: false,
      idempotent: readOnly,
      openWorld: false,
      risk: readOnly ? "low" : "medium",
      approval: { mode: "never", reason: "This mutates only the run-local native Tau2 fixture state." },
      provenance: { kind: "local", source: "@omega/cli/tui-sim-fixture" },
    },
    execute(toolInput) {
      return callFixtureBridge(bridgePath, statePath, tool.name, toolInput);
    },
  };
}

function callFixtureBridge(
  bridgePath: string,
  statePath: string,
  toolName: string,
  toolInput: JsonObject
): JsonValue {
  // The bridge is a script the fixture file the user named points at (module-scope.ts: a user-named script).
  const node = userNodeCommand(bridgePath, ["call", statePath, toolName], process.cwd());
  const run = spawnSync(node.command, [...node.args], {
    encoding: "utf8",
    input: JSON.stringify(fixtureToolArguments(toolInput)),
    maxBuffer: 32 * 1024 * 1024,
  });
  let output: { readonly ok?: boolean; readonly result?: JsonValue; readonly error?: JsonValue } | undefined;
  try {
    output = JSON.parse(String(run.stdout ?? "").trim()) as typeof output;
  } catch {
    output = undefined;
  }
  if (run.status !== 0 || output === undefined) {
    const detail = run.error?.message ?? String(run.stderr || run.stdout || "").trim().slice(-2000);
    throw new Error(`Tau2 fixture bridge failed for ${toolName}: ${detail || `exit ${run.status}`}`);
  }
  return output.ok === false
    ? { ok: false, error: output.error ?? output.result ?? "Tau2 tool call failed" }
    : output.result ?? null;
}

function fixtureToolArguments(toolInput: JsonObject): JsonObject {
  const { callId: _callId, ...argumentsWithoutRuntimeMetadata } = toolInput;
  return argumentsWithoutRuntimeMetadata;
}
