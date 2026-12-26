// An incident team. A check you write rejects the team's first answer, so the society tree grows a helper
// team and tells it why. The result comes back only when your check passes, on the helper's answer and
// again on the merged result. The tree may grow one level and has one deadline. With no key, scripted
// models play the planner and the members; the tree, the bidding, the handoffs, the check and the growth
// are the real runtime.
import { runSocietyTree, type ModelProvider, type ModelRequest, type SocietyTreeResult } from "@omega/core";
import { isLive, liveOrScripted, scriptedModel } from "@omega/core/testing";


// The logs. Here the SRE's scripted model hands them to the team; your check reads them directly,
// so an answer cannot pass by quoting a line that is not there.
export const LOGS = [
  "14:02:10 db pool 41/100 connections in use",
  "14:04:51 deploy d-4812 set PAYMENT_TIMEOUT_MS=0",
  "14:05:02 api POST /checkout 500: payment call timed out after 0 ms",
  "14:05:03 api POST /checkout 500: payment call timed out after 0 ms",
  "14:05:40 db pool 97/100 connections in use"
];
export const FIRST_500 = LOGS.find((line) => line.includes(" 500"))!.slice(0, 8);

// Your check, not the model's: quote a real log line from before the first 500.
export async function check({ artifact }: { artifact: string }) {
  const quote = [...artifact.matchAll(/QUOTE "(.+)"/g)].at(-1)?.[1] ?? ""; // the last answer
  if (!LOGS.includes(quote)) return { ok: false, reason: `"${quote}" is not in the logs` };
  if (quote.slice(0, 8) < FIRST_500) return { ok: true };
  return { ok: false, reason: `"${quote}" is after the first 500` };
}
export const team = [
  { id: "sre", name: "SRE", capabilities: "gathers the logs and explores the incident" },
  { id: "reviewer", name: "Reviewer", capabilities: "reviews the evidence for correctness" },
  { id: "dev", name: "Developer", capabilities: "implements the fix based on the findings" }
];
export async function runIncidentTeam(planner: ModelProvider, members: ModelProvider) {
  const goal = "Find why checkout returns 500 since 14:05";
  // Society members see their subtask, not the charter goal, so a live team gets the logs through
  // `withIncidentContext` on the members' model (the stand-in for an SRE tool), not through the goal.
  const asked = goal;
  const budget = { steps: 6, depthRemaining: 2 }; // (1)
  const charter = { goal: asked, successCriteria: [goal], budget, authorityScope: [] };
  return runSocietyTree(charter, team, {}, { // (2)
    verifyNode: check, maxWallClockMs: 60_000, // (3)
    runtimeOptions: { decompositionProvider: planner, workerProvider: members, maxPeerRounds: 0, roleSource: "fixed" }
  });
}

/** The planner's decomposition for a goal. The runtime puts the goal on a "Society goal:" line. */
export function plan(goal: string) {
  return {
    mode: "society",
    rationale: "collect the evidence, name the cause, then fix it",
    subtasks: [
      { id: "logs", objective: "Collect the log lines around the first 500", role: "explore", dependsOn: [], successCriterion: "the raw log lines" },
      { id: "cause", objective: `Name the cause and quote the log line that shows it. Goal: ${goal}`, role: "review", dependsOn: ["logs"], successCriterion: "one CAUSE line and one QUOTE line" },
      { id: "fix", objective: "Write the fix for that cause", role: "implement", dependsOn: ["cause"], successCriterion: "one FIX line" }
    ]
  };
}

const CAUSE: Record<string, string> = {
  db: "the database ran out of connections",
  deploy: "deploy d-4812 set the payment timeout to 0 ms"
};
const FIX: Record<string, string> = {
  db: "raise the database pool to 200 connections",
  deploy: "revert d-4812"
};

/** One member's reply: the subtask's objective is the first line, then what the runtime handed over. */
export function work(objective: string, handedOver: string): string {
  const lines = handedOver.split("\n").filter((line) => /^\d\d:\d\d:\d\d \w+ /.test(line));
  if (objective.startsWith("Collect the log lines")) return LOGS.join("\n");
  if (objective.startsWith("Name the cause")) {
    const firstError = lines.find((line) => line.includes(" 500"))?.slice(0, 8) ?? "";
    const quote = objective.includes("verification failed") // your check's reason, carried by the goal
      ? lines.filter((line) => line.slice(0, 8) < firstError).at(-1)
      : lines.filter((line) => line.includes(" pool ")).sort().at(-1);
    const source = quote?.split(" ")[1] ?? "";
    return `CAUSE ${CAUSE[source] ?? "unknown"}\nQUOTE "${quote ?? ""}"`;
  }
  if (objective.startsWith("Write the fix")) {
    const cause = /^CAUSE (.+)$/m.exec(handedOver)?.[1];
    const source = Object.keys(CAUSE).find((key) => CAUSE[key] === cause);
    return `FIX ${source === undefined ? "none" : FIX[source]}`;
  }
  throw new Error(`no scripted reply for subtask: ${objective}`);
}

/** Counts every model call of the run, so the story can report it. */
export const calls = { n: 0 };
/** The most model calls of a live run; `omega hub run` takes the number from the manifest. */
const CAP = Number(process.env.OMEGA_HUB_MAX_CALLS ?? 30);

function lastUserText(request: ModelRequest): string {
  const content = request.messages.filter((message) => message.role === "user").at(-1)?.content ?? "";
  return typeof content === "string" ? content : JSON.stringify(content);
}

/** The planner's model: scripted with no key, the live model when OMEGA_LIVE_MODEL names it. */
export function createPlanner() {
  const reply = (request: ModelRequest) => {
    calls.n += 1;
    const goal = /^Society goal: (.*)$/m.exec(lastUserText(request))?.[1];
    if (goal === undefined) throw new Error("the planner was asked for no goal");
    return { content: JSON.stringify(plan(goal)) };
  };
  return liveOrScripted({ maxCalls: CAP, scripted: { id: "scripted-planner", turns: Array.from({ length: 30 }, () => reply) } });
}

/** What a live member needs and cannot fetch: the logs and the answer format your check reads. */
export const INCIDENT_CONTEXT = `Incident context (the SRE's log export):\n${LOGS.join("\n")}\nWhen you name the cause, the answer has two lines: CAUSE <one sentence>, then QUOTE "<one log line copied exactly, from before the first 500>".`;

/** Append the incident context to every request's last user message, so each member sees the logs. */
export function withIncidentContext<T extends ModelProvider>(model: T): T {
  const generate = (request: ModelRequest) => {
    const messages = [...request.messages];
    const at = messages.map((m) => m.role).lastIndexOf("user");
    const message = messages[at];
    if (message !== undefined && typeof message.content === "string") messages[at] = { ...message, content: `${message.content}\n\n${INCIDENT_CONTEXT}` };
    return model.generate({ ...request, messages });
  };
  return new Proxy({} as T, { // an empty target: the provider may be frozen, so its own properties cannot be proxied by invariant
    get(_target, prop) {
      if (prop === "generate") return generate;
      const value = Reflect.get(model, prop, model);
      return typeof value === "function" ? value.bind(model) : value;
    }
  });
}

/** Live, the planner and the members are one model with one budget, so the cap holds for the whole run. */
export const liveTeam = <T extends ModelProvider>(model: T) => ({ planner: model, members: withIncidentContext(model) });

/** The members' model of a run with no key. */
export function createMembers() {
  const reply = (request: ModelRequest) => {
    calls.n += 1;
    const [objective = "", ...rest] = lastUserText(request).split("\n");
    return { content: work(objective, rest.join("\n")) };
  };
  return scriptedModel({ id: "scripted-members", turns: Array.from({ length: 60 }, () => reply) });
}

type TreeEvent = SocietyTreeResult["events"][number];
const meta = (event: TreeEvent) => (event.metadata ?? {}) as Record<string, string | boolean | undefined>;
const last = (text: string, label: string) => [...text.matchAll(new RegExp(`^${label} (.+)$`, "gm"))].at(-1)?.[1];

/** Who took which subtask in one team: `sre (logs), reviewer (cause), dev (fix)`. */
function assignments(events: readonly TreeEvent[], nodeId: string): string {
  return events
    .filter((event) => event.kind === "agent.task.delegated" && event.nodeId === nodeId && meta(event).memberId)
    .map((event) => `${meta(event).memberId} (${meta(event).subtaskId})`)
    .join(", ");
}

/** The lines the README prints: each team's answer, your check's verdicts, the growth, the result. */
export function story(tree: SocietyTreeResult, modelCalls: number, cap = Infinity): string[] {
  const { events, rootNode, rootResult, metrics } = tree;
  const lines = [`goal: ${rootNode.charter.goal.split("\n")[0]}`, `team: ${assignments(events, rootNode.id)}`];
  let rejection = "";
  for (const event of events) {
    const m = meta(event);
    if (event.kind === "agent.task.completed" && m.subtaskId === "cause") {
      lines.push(`  answer: ${last(String(m.summary), "CAUSE")}`);
    } else if (m.kind === "verify" && m.phase === "node-output") {
      if (m.verifiedOk !== true) rejection = String(m.reason);
      lines.push(m.verifiedOk === true ? "  your check: passed" : `  your check: rejected, ${m.reason}`);
    } else if (m.kind === "verify" && m.phase === "post-merge") {
      lines[lines.length - 1] += m.verifiedOk === true ? ", and again on the merged result" : "; the merged result was rejected";
    } else if (event.kind === "agent.society.expanded" && m.trigger === "grow-on-struggle") {
      const toldWhy = rejection !== "" && String(m.goal).includes(rejection) ? ", told why" : "";
      lines.push(`helper team${toldWhy}: ${assignments(events, event.nodeId)}`);
    }
  }
  const artifact = rootResult.mergedArtifact;
  if (rootResult.succeeded) {
    // A live planner may plan no "fix" (or "cause") subtask, so a line can be missing: say so, never print undefined.
    const line = (label: string) => last(artifact, label) ?? `(the answer has no ${label} line)`;
    lines.push(`accepted: ${line("CAUSE")}`, `  evidence: ${line("QUOTE")}`, `  fix: ${line("FIX")}`);
  } else {
    lines.push(`not accepted: ${rootResult.terminationReason}`);
  }
  const allowed = rootNode.charter.budget.depthRemaining - 1;
  const deadline = rootResult.terminationReason.includes("maxWallClockMs") ? "stopped at the deadline" : "finished inside the deadline";
  lines.push(`limits: ${metrics.maxDepthReached} of ${allowed} helper levels, ${modelCalls} model calls, ${deadline}`);
  if (modelCalls >= cap) lines.push(`the cap of ${cap} model calls was reached, so the model got no more questions`);
  return lines;
}

export async function run() {
  calls.n = 0;
  const model = createPlanner();
  const { planner, members } = isLive() ? liveTeam(model) : { planner: model, members: createMembers() };
  const tree = await runIncidentTeam(planner, members);
  return { tree, lines: isLive() ? story(tree, (model as unknown as { calls: number }).calls, CAP) : story(tree, calls.n) };
}

/** The exit code of a run: 0 when the team's answer was accepted by your check, 1 when it was not. */
export const exitCodeFor = (tree: SocietyTreeResult): number => (tree.rootResult.succeeded ? 0 : 1);

if (process.argv[1] === import.meta.filename) {
  const { tree, lines } = await run();
  console.log(lines.join("\n"));
  // The hub contract: an entry whose own check fails exits non-zero, so `omega hub run` does too.
  process.exitCode = exitCodeFor(tree);
}
