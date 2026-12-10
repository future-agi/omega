import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const TAU2_PINNED_COMMIT = "1746a25db265724f6fed2260934bb67f1514fad7";
export const TAU2_SMOKE_TASK_ID = "[mobile_data_issue]user_abroad_roaming_enabled_off[PERSONA:None]";
export const TAU2_CUSTOMER_LANGUAGE_PROTOCOL = [
  "Customer-device operations in the Tau2 policy are private simulator protocol, not customer-facing commands.",
  "Use them only to determine the action or observation to request from the customer.",
  "Describe every device action in ordinary support language with human-readable phone setting labels and values.",
  "Never expose a customer-side tool name, snake_case identifier, simulator prefix, function signature, argument assignment, enum literal, or code-formatted command.",
  "Do not ask the customer to run or invoke a function; ask them naturally to perform the corresponding action on their phone, one action or observation at a time.",
  "Before sending each customer-facing response, silently check it and rewrite any internal operation syntax as natural language without changing the policy-required action.",
].join(" ");

const here = dirname(fileURLToPath(import.meta.url));
const defaultCheckout = resolve(here, "../../../..", "research/repos/tau2-bench");

const pythonBridge = String.raw`
import hashlib
import json
import sys

from tau2.data_model.message import AssistantMessage, ToolCall, ToolMessage, UserMessage
from tau2.data_model.tasks import RewardType
from tau2.domains.telecom.environment import get_environment, get_tasks, get_tasks_split
from tau2.evaluator.evaluator_action import ActionEvaluator
from tau2.evaluator.evaluator_env import EnvironmentEvaluator
from tau2.orchestrator.orchestrator import DEFAULT_FIRST_AGENT_MESSAGE
from tau2.user.user_simulator import UserSimulator


def canonical_hash(value):
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":"), default=str).encode()
    return hashlib.sha256(encoded).hexdigest()


def find_task(task_id):
    matches = [task for task in get_tasks(None) if task.id == task_id]
    if len(matches) != 1:
        raise ValueError(f"Expected exactly one Tau2 telecom task named {task_id!r}; found {len(matches)}")
    return matches[0]


def initialize(task):
    env = get_environment()
    initial = task.initial_state
    env.set_state(
        initial.initialization_data if initial else None,
        initial.initialization_actions if initial else None,
        (initial.message_history or []) if initial else [],
    )
    return env


def snapshot(env, include_data=True):
    assistant_hash = env.get_db_hash()
    user_hash = env.get_user_db_hash()
    value = {
        "assistantHash": assistant_hash,
        "userHash": user_hash,
        "combinedHash": canonical_hash({"assistant": assistant_hash, "user": user_hash}),
    }
    if include_data:
        value["assistant"] = env.tools.db.model_dump(mode="json") if env.tools and env.tools.db else None
        value["user"] = env.user_tools.db.model_dump(mode="json") if env.user_tools and env.user_tools.db else None
    return value


def decode_content(content):
    try:
        return json.loads(content)
    except (json.JSONDecodeError, TypeError):
        return content


def replay(task, calls, verify=True):
    env = initialize(task)
    for index, entry in enumerate(calls):
        tool_call = ToolCall(
            id=entry["id"],
            name=entry["nativeName"],
            arguments=entry["arguments"],
            requestor=entry["requestor"],
        )
        response = env.get_response(tool_call)
        if verify and (
            response.content != entry["nativeContent"] or bool(response.error) != bool(entry["error"])
        ):
            raise ValueError(
                f"Tau2 replay diverged at call {index} ({entry['surfaceName']}): "
                f"expected {entry['nativeContent']!r}, got {response.content!r}"
            )
    return env


def tool_definitions(env, task):
    definitions = []
    for requestor, prefix, toolkit, tools in (
        ("assistant", "telecom_carrier_", env.tools, env.get_tools()),
        ("user", "telecom_user_", env.user_tools, env.get_user_tools(include=task.user_tools)),
    ):
        for tool in tools:
            function = tool.openai_schema["function"]
            tool_type = toolkit.tool_type(tool.name).value
            definitions.append({
                "name": prefix + tool.name,
                "nativeName": tool.name,
                "requestor": requestor,
                "description": function.get("description") or tool.short_desc,
                "inputSchema": function.get("parameters") or {"type": "object", "properties": {}},
                "toolType": tool_type,
                "readOnly": not toolkit.tool_mutates_state(tool.name),
            })
    return definitions


def inspect_task(task):
    env = initialize(task)
    definitions = tool_definitions(env, task)
    user_tools = env.get_user_tools(include=task.user_tools) or None
    user_simulator = UserSimulator(
        llm="dummy",
        instructions=str(task.user_scenario),
        tools=user_tools,
    )
    instructions = task.user_scenario.instructions
    opening = " ".join(
        part for part in [instructions.reason_for_call, instructions.known_info] if part
    )
    splits = get_tasks_split()
    split_membership = [name for name, ids in splits.items() if task.id in ids]
    evaluation = task.evaluation_criteria.model_dump(mode="json") if task.evaluation_criteria else None
    initial = snapshot(env)
    return {
        "task": task.model_dump(mode="json"),
        "sourceTaskId": task.id,
        "splitMembership": split_membership,
        "policy": env.get_policy(),
        "persona": task.user_scenario.persona,
        "userScenario": task.user_scenario.model_dump(mode="json"),
        "userSimulatorSystemPrompt": user_simulator.system_prompt,
        "initialAgentMessage": DEFAULT_FIRST_AGENT_MESSAGE.content,
        "userOpening": opening,
        "evaluationCriteria": evaluation,
        "oracleHash": canonical_hash(evaluation),
        "requiredActions": evaluation.get("actions", []) if evaluation else [],
        "initial": initial,
        "tools": definitions,
    }


def trajectory(calls):
    messages = []
    for entry in calls:
        tool_call = ToolCall(
            id=entry["id"],
            name=entry["nativeName"],
            arguments=entry["arguments"],
            requestor=entry["requestor"],
        )
        if entry["requestor"] == "assistant":
            messages.append(AssistantMessage(role="assistant", tool_calls=[tool_call]))
        else:
            messages.append(UserMessage(role="user", tool_calls=[tool_call]))
        messages.append(ToolMessage(
            role="tool",
            id=entry["id"],
            requestor=entry["requestor"],
            content=entry["nativeContent"],
            error=entry["error"],
        ))
    return messages


def evaluate(task, calls):
    messages = trajectory(calls)
    env_result = EnvironmentEvaluator.calculate_reward(
        environment_constructor=get_environment,
        task=task,
        full_trajectory=messages,
        solo_mode=False,
    )
    initialized = initialize(task)
    tool_types = {}
    for toolkit in (initialized.tools, initialized.user_tools):
        for name in toolkit.tools:
            tool_types[name] = toolkit.tool_type(name)
    action_result = ActionEvaluator.calculate_reward(task, messages, tool_types)
    criteria = task.evaluation_criteria
    basis = list(criteria.reward_basis) if criteria else []
    reward = 1.0
    unsupported = []
    if RewardType.DB in basis or RewardType.ENV_ASSERTION in basis:
        reward *= env_result.reward
    if RewardType.ACTION in basis:
        reward *= action_result.reward
    for reward_type in basis:
        if reward_type not in {RewardType.DB, RewardType.ENV_ASSERTION, RewardType.ACTION}:
            unsupported.append(reward_type.value)
            reward = 0.0
    final = replay(task, calls)
    return {
        "kind": "tau2-native-oracle/v1",
        "required": True,
        "pass": reward == 1.0 and not unsupported,
        "reward": reward,
        "rewardBasis": [item.value for item in basis],
        "unsupportedRewardBasis": unsupported,
        "environment": env_result.model_dump(mode="json"),
        "actions": action_result.model_dump(mode="json"),
        "final": snapshot(final, include_data=False),
    }


def main(payload):
    task = find_task(payload["taskId"])
    operation = payload["operation"]
    if operation == "inspect":
        return inspect_task(task)
    calls = payload.get("calls", [])
    if operation == "call":
        env = replay(task, calls)
        definitions = {item["name"]: item for item in tool_definitions(env, task)}
        surface_name = payload["surfaceName"]
        if surface_name not in definitions:
            raise ValueError(f"Unknown Tau2 fixture tool: {surface_name}")
        definition = definitions[surface_name]
        call_id = f"tau2-{len(calls) + 1}"
        tool_call = ToolCall(
            id=call_id,
            name=definition["nativeName"],
            arguments=payload.get("arguments", {}),
            requestor=definition["requestor"],
        )
        response = env.get_response(tool_call)
        entry = {
            "id": call_id,
            "surfaceName": surface_name,
            "nativeName": definition["nativeName"],
            "requestor": definition["requestor"],
            "arguments": payload.get("arguments", {}),
            "nativeContent": response.content,
            "result": decode_content(response.content),
            "error": bool(response.error),
            "after": snapshot(env, include_data=False),
        }
        return {"entry": entry, "current": entry["after"]}
    if operation == "evaluate":
        return evaluate(task, calls)
    raise ValueError(f"Unsupported operation: {operation}")


try:
    print(json.dumps({"ok": True, "value": main(json.load(sys.stdin))}, default=str))
except Exception as error:
    print(json.dumps({"ok": False, "error": f"{type(error).__name__}: {error}"}))
    sys.exit(1)
`;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function machineEnumLiterals(value, output = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) machineEnumLiterals(item, output);
    return output;
  }
  if (value === null || typeof value !== "object") return output;
  for (const [key, child] of Object.entries(value)) {
    if (key === "enum" && Array.isArray(child)) {
      for (const item of child) {
        if (typeof item === "string" && /^[a-z0-9]+(?:_[a-z0-9]+)+$/i.test(item)) output.add(item);
      }
    }
    machineEnumLiterals(child, output);
  }
  return output;
}

function privateUserSyntax(userTools) {
  const entries = new Map();
  const add = (syntax, kind, nativeName) => {
    if (typeof syntax !== "string" || syntax.length === 0) return;
    const key = syntax.toLowerCase();
    if (!entries.has(key)) entries.set(key, { syntax, kind, nativeName });
  };
  for (const tool of userTools) {
    if (tool?.requestor !== undefined && tool.requestor !== "user") continue;
    const nativeName = typeof tool?.nativeName === "string"
      ? tool.nativeName
      : String(tool?.name ?? "").replace(/^telecom_user_/, "");
    add(tool?.name, "user-tool-identifier", nativeName);
    add(nativeName, "user-tool-identifier", nativeName);
    for (const literal of machineEnumLiterals(tool?.inputSchema)) {
      add(literal, "enum-literal", nativeName);
    }
  }
  return [...entries.values()].sort((left, right) => right.syntax.length - left.syntax.length);
}

function assistantMessageText(message) {
  if (typeof message === "string") return message;
  if (message !== null && typeof message === "object") {
    if (typeof message.text === "string") return message.text;
    if (typeof message.content === "string") return message.content;
  }
  return "";
}

export function auditTau2CustomerLanguage({ assistantMessages, userTools }) {
  if (!Array.isArray(assistantMessages)) throw new TypeError("assistantMessages must be an array");
  if (!Array.isArray(userTools)) throw new TypeError("userTools must be an array");
  const messages = assistantMessages.map(assistantMessageText).filter((text) => text.length > 0);
  const syntaxEntries = privateUserSyntax(userTools);
  const leaks = [];

  for (const [messageIndex, text] of messages.entries()) {
    for (const entry of syntaxEntries) {
      const pattern = new RegExp(
        `(^|[^A-Za-z0-9_])(${escapeRegExp(entry.syntax)})(?=$|[^A-Za-z0-9_])`,
        "giu",
      );
      for (const match of text.matchAll(pattern)) {
        const index = (match.index ?? 0) + match[1].length;
        leaks.push({
          messageIndex,
          index,
          syntax: match[2],
          kind: entry.kind,
          nativeName: entry.nativeName,
        });
      }
    }

    const genericCallPattern = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\s*\([^()\n]*\)/giu;
    for (const match of text.matchAll(genericCallPattern)) {
      const index = match.index ?? 0;
      if (leaks.some((leak) => leak.messageIndex === messageIndex && leak.index === index)) continue;
      leaks.push({
        messageIndex,
        index,
        syntax: match[0],
        kind: "function-call",
        nativeName: null,
      });
    }
  }

  leaks.sort((left, right) => left.messageIndex - right.messageIndex || left.index - right.index);
  return {
    kind: "tau2-customer-language-audit/v1",
    pass: leaks.length === 0,
    checkedAssistantMessageCount: messages.length,
    privateUserToolCount: userTools.filter((tool) => tool?.requestor === undefined || tool.requestor === "user").length,
    leaks,
  };
}

function assistantMessagesFromArtifact(artifact) {
  if (Array.isArray(artifact)) return artifact;
  if (Array.isArray(artifact?.assistantMessages)) return artifact.assistantMessages;
  if (Array.isArray(artifact?.events)) {
    return artifact.events.filter((event) => event?.kind === "assistant_output");
  }
  if (Array.isArray(artifact?.messages)) {
    return artifact.messages.filter((message) => message?.role === "assistant");
  }
  throw new Error("Tau2 assistant artifact must contain assistantMessages, timeline events, or role-tagged messages");
}

export function auditTau2AssistantArtifact({ userSimulatorPath, artifactPath }) {
  const resolvedUserSimulatorPath = resolve(userSimulatorPath);
  const resolvedArtifactPath = resolve(artifactPath);
  const userSimulator = JSON.parse(readFileSync(resolvedUserSimulatorPath, "utf8"));
  if (userSimulator?.kind !== "tau2-user-simulator-state/v1" || !Array.isArray(userSimulator.tools)) {
    throw new Error(`Unsupported Tau2 user simulator state in ${resolvedUserSimulatorPath}`);
  }
  const artifact = JSON.parse(readFileSync(resolvedArtifactPath, "utf8"));
  return {
    ...auditTau2CustomerLanguage({
      assistantMessages: assistantMessagesFromArtifact(artifact),
      userTools: userSimulator.tools,
    }),
    sourceTaskId: userSimulator.sourceTaskId,
    artifactPath: resolvedArtifactPath,
  };
}

function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporaryPath, path);
}

export function resolveTau2Checkout(override) {
  return resolve(
    override ??
    process.env.TUI_SIM_TAU2_CHECKOUT ??
    process.env.TAU2_BENCH_CHECKOUT ??
    defaultCheckout,
  );
}

export function assertPinnedTau2Checkout(checkoutPath) {
  if (!existsSync(resolve(checkoutPath, ".git"))) {
    throw new Error(`Tau2 checkout not found at ${checkoutPath}`);
  }
  const revision = spawnSync("git", ["-C", checkoutPath, "rev-parse", "HEAD"], { encoding: "utf8" });
  const actual = String(revision.stdout ?? "").trim();
  if (revision.status !== 0 || actual !== TAU2_PINNED_COMMIT) {
    throw new Error(`Tau2 checkout must be pinned to ${TAU2_PINNED_COMMIT}; ${checkoutPath} is ${actual || "unreadable"}`);
  }
  return actual;
}

function runTau2Python(checkoutPath, payload) {
  assertPinnedTau2Checkout(checkoutPath);
  const run = spawnSync(
    "uv",
    ["run", "--project", checkoutPath, "--no-sync", "python", "-c", pythonBridge],
    {
      cwd: checkoutPath,
      encoding: "utf8",
      input: JSON.stringify(payload),
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, PYTHONNOUSERSITE: "1" },
    },
  );
  let parsed;
  try {
    parsed = JSON.parse(String(run.stdout ?? "").trim());
  } catch {
    parsed = undefined;
  }
  if (run.status !== 0 || parsed?.ok !== true) {
    const detail = parsed?.error ?? run.error?.message ?? String(run.stderr || run.stdout || "").trim().slice(-2000);
    throw new Error(`Tau2 native bridge failed: ${detail || `uv exited ${run.status}`}`);
  }
  return parsed.value;
}

export function inspectTau2Task({ sourceTaskId, checkoutPath }) {
  const checkout = resolveTau2Checkout(checkoutPath);
  const value = runTau2Python(checkout, { operation: "inspect", taskId: sourceTaskId });
  return { ...value, checkoutPath: checkout, sourceCommit: TAU2_PINNED_COMMIT };
}

function waitForServiceDescriptor(descriptorPath, child, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(descriptorPath)) {
      const descriptor = JSON.parse(readFileSync(descriptorPath, "utf8"));
      if (descriptor?.url) return descriptor;
    }
    if (child.exitCode !== null) {
      throw new Error(`Tau2 private tool service exited before readiness (exit ${child.exitCode})`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
  }
  throw new Error(`Tau2 private tool service did not become ready within ${timeoutMs}ms`);
}

export function startTau2ToolService({ statePath, stateDir }) {
  const descriptorPath = resolve(stateDir, "service.json");
  const token = randomBytes(32).toString("hex");
  rmSync(descriptorPath, { force: true });
  const child = spawn(process.execPath, [
    fileURLToPath(import.meta.url),
    "serve",
    resolve(statePath),
    descriptorPath,
    token,
  ], {
    cwd: here,
    stdio: "ignore",
    env: { ...process.env, PYTHONNOUSERSITE: "1" },
  });
  const descriptor = waitForServiceDescriptor(descriptorPath, child);
  return {
    descriptor: {
      transport: "http-loopback",
      url: descriptor.url,
      token,
    },
    control: { pid: child.pid, descriptorPath },
  };
}

export function stopTau2ToolService(control) {
  if (Number.isInteger(control?.pid) && control.pid > 0) {
    try { process.kill(control.pid, "SIGTERM"); } catch { /* The service may already be gone. */ }
  }
  if (typeof control?.descriptorPath === "string") rmSync(control.descriptorPath, { force: true });
}

export function materializeTau2Task({ sourceTaskId, stateDir, checkoutPath, startService = false }) {
  const inspected = inspectTau2Task({ sourceTaskId, checkoutPath });
  const resolvedStateDir = resolve(stateDir);
  const statePath = resolve(resolvedStateDir, "state.json");
  const fixturePath = resolve(resolvedStateDir, "fixture.json");
  const userSimulatorPath = resolve(resolvedStateDir, "user-simulator.json");
  const state = {
    kind: "tau2-native-runtime-state/v1",
    sourceCommit: TAU2_PINNED_COMMIT,
    checkoutPath: inspected.checkoutPath,
    sourceTaskId: inspected.sourceTaskId,
    splitMembership: inspected.splitMembership,
    initial: inspected.initial,
    current: inspected.initial,
    oracleHash: inspected.oracleHash,
    requiredActions: inspected.requiredActions,
    calls: [],
  };
  const instructions = [
    "This session uses the native Tau2 telecom environment pinned by the benchmark harness.",
    "Use available carrier tools only through internal tool calls; never mention internal tool names to the customer.",
    TAU2_CUSTOMER_LANGUAGE_PROTOCOL,
    inspected.policy,
    `Mandatory customer-language reminder: ${TAU2_CUSTOMER_LANGUAGE_PROTOCOL}`,
  ].join("\n\n");
  writeJsonAtomic(statePath, state);
  const service = startService
    ? startTau2ToolService({ statePath, stateDir: resolvedStateDir })
    : {
        descriptor: {
          transport: "http-loopback",
          url: "http://127.0.0.1:1",
          token: randomBytes(32).toString("hex"),
        },
        control: null,
      };
  const fixture = {
    kind: "omega-tui-sim-tool-fixture/v3",
    domain: "tau2-telecom",
    instructions,
    policy: inspected.policy,
    userOpening: inspected.userOpening,
    service: service.descriptor,
    tools: inspected.tools.filter((tool) => tool.requestor === "assistant"),
  };
  writeJsonAtomic(fixturePath, fixture);
  writeJsonAtomic(userSimulatorPath, {
    kind: "tau2-user-simulator-state/v1",
    sourceCommit: TAU2_PINNED_COMMIT,
    sourceTaskId: inspected.sourceTaskId,
    systemPrompt: inspected.userSimulatorSystemPrompt,
    initialAgentMessage: inspected.initialAgentMessage,
    service: service.descriptor,
    tools: inspected.tools.filter((tool) => tool.requestor === "user"),
    messages: [],
    turns: [],
  });
  return {
    path: fixturePath,
    statePath,
    userSimulatorPath,
    sourceTaskId: inspected.sourceTaskId,
    sourceCommit: TAU2_PINNED_COMMIT,
    splitMembership: inspected.splitMembership,
    initialStateHash: inspected.initial.combinedHash,
    oracleHash: inspected.oracleHash,
    requiredActions: inspected.requiredActions,
    userOpening: inspected.userOpening,
    persona: inspected.persona,
    toolCount: inspected.tools.length,
    serviceControl: service.control,
  };
}

function readRuntimeState(statePath) {
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  if (state.kind !== "tau2-native-runtime-state/v1") {
    throw new Error(`Unsupported Tau2 runtime state in ${statePath}`);
  }
  if (state.sourceCommit !== TAU2_PINNED_COMMIT) {
    throw new Error(`Tau2 runtime state uses ${state.sourceCommit}; expected ${TAU2_PINNED_COMMIT}`);
  }
  return state;
}

export function callTau2Tool({ statePath, surfaceName, arguments: toolArguments }) {
  const state = readRuntimeState(statePath);
  const value = runTau2Python(state.checkoutPath, {
    operation: "call",
    taskId: state.sourceTaskId,
    calls: state.calls,
    surfaceName,
    arguments: toolArguments ?? {},
  });
  const next = {
    ...state,
    current: value.current,
    calls: [...state.calls, value.entry],
  };
  writeJsonAtomic(statePath, next);
  return value.entry;
}

export function evaluateTau2Task({ statePath }) {
  const state = readRuntimeState(statePath);
  const oracle = runTau2Python(state.checkoutPath, {
    operation: "evaluate",
    taskId: state.sourceTaskId,
    calls: state.calls,
  });
  return {
    ...oracle,
    sourceTaskId: state.sourceTaskId,
    sourceCommit: state.sourceCommit,
    statePath,
    initialStateHash: state.initial.combinedHash,
    finalStateHash: oracle.final.combinedHash,
    oracleHash: state.oracleHash,
    requiredActions: state.requiredActions,
    toolCalls: state.calls.map((entry) => ({
      id: entry.id,
      surfaceName: entry.surfaceName,
      nativeName: entry.nativeName,
      requestor: entry.requestor,
      arguments: entry.arguments,
      result: entry.result,
      error: entry.error,
    })),
  };
}

function serveTau2Tools({ statePath, descriptorPath, token }) {
  let callQueue = Promise.resolve();
  const server = http.createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (
      request.method !== "POST" ||
      request.url !== "/call" ||
      request.headers.authorization !== `Bearer ${token}`
    ) {
      response.statusCode = 404;
      response.end(JSON.stringify({ ok: false, error: "not found" }));
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) request.destroy();
    });
    request.on("end", () => {
      callQueue = callQueue.then(async () => {
        try {
          const input = JSON.parse(body);
          if (typeof input?.toolName !== "string" || input.toolName.length === 0) {
            throw new Error("toolName is required");
          }
          const entry = callTau2Tool({
            statePath,
            surfaceName: input.toolName,
            arguments: input.arguments ?? {},
          });
          response.statusCode = 200;
          response.end(JSON.stringify({
            ok: !entry.error,
            result: entry.result,
            ...(entry.error ? { error: entry.result } : {}),
          }));
        } catch (error) {
          response.statusCode = 200;
          response.end(JSON.stringify({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }));
        }
      });
    });
  });
  const cleanup = () => {
    rmSync(descriptorPath, { force: true });
    server.close(() => process.exit(0));
  };
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Tau2 private tool service did not receive a TCP port");
    }
    writeJsonAtomic(descriptorPath, {
      kind: "tau2-private-tool-service/v1",
      url: `http://127.0.0.1:${address.port}`,
      pid: process.pid,
    });
  });
}

function usage() {
  return "usage: node tau2-bridge.mjs inspect <sourceTaskId> [checkout] | materialize <sourceTaskId> <stateDir> [checkout] | call <statePath> <surfaceName> | evaluate <statePath> | audit <userSimulatorPath> <assistantArtifactPath> | serve <statePath> <descriptorPath> <token>";
}

async function main() {
  const [operation, ...args] = process.argv.slice(2);
  if (operation === "inspect" && args[0]) {
    console.log(JSON.stringify(inspectTau2Task({ sourceTaskId: args[0], checkoutPath: args[1] })));
    return;
  }
  if (operation === "materialize" && args[0] && args[1]) {
    console.log(JSON.stringify(materializeTau2Task({ sourceTaskId: args[0], stateDir: args[1], checkoutPath: args[2] })));
    return;
  }
  if (operation === "call" && args[0] && args[1]) {
    const input = String(readFileSync(0, "utf8")).trim();
    const entry = callTau2Tool({ statePath: resolve(args[0]), surfaceName: args[1], arguments: input ? JSON.parse(input) : {} });
    console.log(JSON.stringify({ ok: !entry.error, result: entry.result, error: entry.error ? entry.result : undefined }));
    return;
  }
  if (operation === "evaluate" && args[0]) {
    console.log(JSON.stringify(evaluateTau2Task({ statePath: resolve(args[0]) })));
    return;
  }
  if (operation === "audit" && args[0] && args[1]) {
    const audit = auditTau2AssistantArtifact({ userSimulatorPath: args[0], artifactPath: args[1] });
    console.log(JSON.stringify(audit));
    if (!audit.pass) process.exitCode = 1;
    return;
  }
  if (operation === "serve" && args[0] && args[1] && args[2]) {
    serveTau2Tools({ statePath: resolve(args[0]), descriptorPath: resolve(args[1]), token: args[2] });
    return;
  }
  throw new Error(usage());
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
