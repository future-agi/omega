/**
 * Cookbook 69: call another team's agent over A2A, from your agent and from the command line.
 *
 * A remote "FX desk" agent speaks A2A (Agent2Agent) JSON-RPC and wants a bearer token. Your agent
 * delegates currency questions to it through a tool built on Omega's A2AHttpClient, and answers from
 * the remote agent's reply. Then the `omega a2a` CLI does what an operator does by hand: inspect the
 * peer's Agent Card and auth requirements, send a message, look up and try to cancel the task, and
 * check push-notification payloads before acting on them.
 *
 * Keyless by default: the FX desk is a local node:http stand-in (peer.mjs), and a scripted model plays
 * your agent's LLM. With OMEGA_LIVE_VERTEX=1 your agent runs on Gemini through Vertex AI (three model
 * calls at most); the peer stays the local stand-in.
 *
 *     node examples/cookbook/69-a2a-client/index.mjs
 */
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { A2AHttpClient, runAgent, tool } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted, toolOutputs } from "@omega/core/testing";
import { startFxPeer } from "./peer.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const OMEGA_BIN = join(HERE, "../../../packages/cli/dist/index.js");
export const PEER_TOKEN = "fx-desk-token-for-this-demo";

// 1. The client. It fetches the peer's Agent Card, sends JSON-RPC to the URL the card names, and
//    sends `headers` with every JSON-RPC request. authPolicy "enforce" checks the card's declared
//    security against those headers and refuses before anything is sent when they do not satisfy it.
export function createFxClient({ cardUrl, token }) {
  return new A2AHttpClient({
    agentCardUrl: cardUrl,
    ...(token !== undefined ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    authPolicy: "enforce"
  });
}

// 2. The remote agent as a tool. The peer answers message/send with a Task; its answer is in the
//    task's artifacts, so the tool reads the text parts from there.
export function askFxDesk(client) {
  return tool({
    name: "ask_fx_desk",
    description: "Ask the FX desk agent (a remote A2A agent) to convert an amount, e.g. \"100 USD to EUR\".",
    inputSchema: { request: { type: "string", minLength: 3 } },
    execute: async ({ request }) => {
      const exchange = await client.sendMessage({ content: request });
      const task = exchange.responses[0].result;
      const text = (task.artifacts ?? []).flatMap((artifact) => artifact.parts).map((part) => part.text ?? "").join("\n");
      return { taskId: task.id, state: task.status.state, answer: text };
    }
  });
}

// 3. Your agent: it delegates conversions to the FX desk and answers from what the desk said.
export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-travel-desk",
      turns: [
        { content: "", toolCalls: [{ id: "call_fx", name: "ask_fx_desk", arguments: { request: "250 USD to EUR" } }] },
        (request) => {
          const fx = toolOutputs(request).find((item) => item.name === "ask_fx_desk").output;
          return `The FX desk quotes ${fx.answer} (task ${fx.taskId}).`;
        }
      ]
    },
    maxCalls: 3
  });
}

export async function runTravelAgent({ client, model = createModel(), question = "I have 250 US dollars. How many euros is that?" }) {
  return runAgent(
    {
      name: "Travel desk",
      instructions: "You help travellers. For any currency conversion, call ask_fx_desk and answer from its reply in one sentence.",
      model: model.id,
      tools: [askFxDesk(client)]
    },
    question,
    { providers: [model], maxTurns: 1 }
  );
}

// 4. The same peer from the command line. `omega` runs as a child process with a throwaway HOME. The
//    call is asynchronous on purpose: the peer lives in this process and must keep answering.
export function omega(args, { cwd }) {
  const env = { ...process.env, HOME: tempDir("omega-cookbook-69-home-"), OMEGA_NO_UPDATE_CHECK: "1" };
  for (const name of ["OMEGA_LIVE_VERTEX", "GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS", "OMEGA_TRACE_FILE"]) delete env[name];
  for (const name of Object.keys(env)) if (name.startsWith("OTEL_EXPORTER_OTLP")) delete env[name];
  return new Promise((resolve) => {
    execFile(process.execPath, [OMEGA_BIN, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 }, (error, stdout, stderr) => {
      resolve({ args, exit: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
    });
  });
}

export async function operatorSession({ peer, dir = tempDir("omega-cookbook-69-cli-") }) {
  const auth = ["--header", `Authorization=Bearer ${PEER_TOKEN}`];
  const steps = {};
  // Each step keeps the requests the peer received while it ran.
  const step = async (name, args) => {
    const seen = peer.requests.length;
    steps[name] = { ...(await omega(args, { cwd: dir })), peerRequests: peer.requests.slice(seen) };
  };
  await step("cardUrl", ["a2a", "card-url", peer.base]);
  await step("authProfile", ["a2a", "auth-profile", "--card", peer.cardUrl]);
  await step("authProfileWithToken", ["a2a", "auth-profile", "--card", peer.cardUrl, ...auth]);
  await step("sendRefused", ["a2a", "send", "--card", peer.cardUrl, "--input", "100 USD to GBP", "--auth-policy", "enforce"]);
  await step("send", ["a2a", "send", "--card", peer.cardUrl, "--input", "100 USD to GBP", ...auth, "--json", "--trace-out", "a2a-trace.json"]);
  const taskId = steps.send.exit === 0 ? JSON.parse(steps.send.stdout).responses[0].result.id : "task-unknown";
  await step("taskGet", ["a2a", "task", "get", taskId, "--card", peer.cardUrl, ...auth]);
  await step("taskCancel", ["a2a", "task", "cancel", taskId, "--card", peer.cardUrl, ...auth]);
  return { dir, taskId, steps, trace: steps.send.exit === 0 ? JSON.parse(readFileSync(join(dir, "a2a-trace.json"), "utf8")) : undefined };
}

// 5. Push notifications: a peer that works asynchronously POSTs task updates to your webhook. Before
//    acting on one, check it is for a task you are waiting on and carries the token you registered.
export const PUSH_TOKEN = "push-token-registered-with-the-peer";

export async function verifyPushPayloads({ taskId, dir = tempDir("omega-cookbook-69-push-") }) {
  const payload = join(dir, "push.json");
  writeFileSync(payload, JSON.stringify({ task: { kind: "task", id: taskId, contextId: "ctx-push", status: { state: "completed", timestamp: "2026-09-24T09:00:00Z" } } }));
  const verify = (...extra) => omega(["a2a", "push", "verify-payload", "--payload-file", payload, "--task-id", taskId, "--token", PUSH_TOKEN, ...extra], { cwd: dir });
  return {
    accepted: await verify("--header", `X-A2A-Push-Token=${PUSH_TOKEN}`, "--delivery-id", "delivery-1", "--json"),
    wrongToken: await verify("--header", "X-A2A-Push-Token=guessed"),
    replayed: await verify("--header", `X-A2A-Push-Token=${PUSH_TOKEN}`, "--delivery-id", "delivery-1", "--seen-delivery-id", "delivery-1"),
    otherTask: await omega(["a2a", "push", "verify-payload", "--payload-file", payload, "--task-id", "task-999", "--token", PUSH_TOKEN, "--header", `X-A2A-Push-Token=${PUSH_TOKEN}`], { cwd: dir })
  };
}

if (isMain(import.meta.url)) {
  const peer = await startFxPeer({ token: PEER_TOKEN });
  try {
    const agentRun = await runTravelAgent({ client: createFxClient({ cardUrl: peer.cardUrl, token: PEER_TOKEN }) });
    console.log(`travel desk: ${agentRun.content}`);
    for (const call of agentRun.toolResults) console.log(`  tool ${call.name} -> ${JSON.stringify(call.ok ? call.content : call.error)}`);

    const { steps, taskId } = await operatorSession({ peer });
    const first = (result) => (result.stdout.trim() || result.stderr.trim()).split("\n")[0];
    console.log(`omega a2a card-url            exit ${steps.cardUrl.exit}  ${first(steps.cardUrl)}`);
    console.log(`omega a2a auth-profile        exit ${steps.authProfile.exit}  ${first(steps.authProfile)}; with the token: exit ${steps.authProfileWithToken.exit}`);
    console.log(`omega a2a send (no token)     exit ${steps.sendRefused.exit}  ${first(steps.sendRefused)}`);
    const sent = JSON.parse(steps.send.stdout).responses[0].result;
    console.log(`omega a2a send                exit ${steps.send.exit}  ${sent.id} ${sent.status.state}: ${sent.artifacts[0].parts[0].text}`);
    const lineOf = (result, prefix) => result.stdout.split("\n").find((line) => line.startsWith(prefix)) ?? "(no such line)";
    console.log(`omega a2a task get ${taskId}     exit ${steps.taskGet.exit}  ${lineOf(steps.taskGet, "Task:")}; ${lineOf(steps.taskGet, "Response:")}; ${lineOf(steps.taskGet, "Trace events:")}`);
    console.log(`omega a2a task cancel ${taskId}  exit ${steps.taskCancel.exit}  ${first(steps.taskCancel)}`);

    const push = await verifyPushPayloads({ taskId });
    const verdict = (result) => {
      if (result.stdout.startsWith("{")) {
        const { report } = JSON.parse(result.stdout);
        return `${report.ok ? "accepted" : "rejected"}, HTTP ${report.recommendedStatus}`;
      }
      const issue = lineOf(result, "Issue:").replace(/^Issue: /, "");
      return `${lineOf(result, "A2A push payload:").replace(/^A2A push payload: /, "")}, HTTP ${result.stdout.match(/Recommended status: (\d+)/)[1]}` +
        (issue === "(no such line)" ? "" : ` (${issue.split(" - ")[0]})`);
    };
    for (const [label, result] of Object.entries(push)) console.log(`push ${label.padEnd(11)} exit ${result.exit}  ${verdict(result)}`);
  } finally {
    await peer.close();
  }
}
