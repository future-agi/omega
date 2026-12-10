// README hero: the flagship run (incident-team.ts) drawn live in a terminal, as the runtime reports it.
// The goal, the team and your check come first; the plan's subtasks appear, each with the member who
// took it and a spinner while it runs; your check's verdicts land in red or green; a rejection grows
// a helper team into the tree; the budget line under the header tracks helper levels, the deadline
// and model calls; the accepted answer, its evidence and the fix close the run.
//
// Same run as the README flagship: the call in main() below is main() from incident-team.ts (same goal,
// team, check, budget, deadline and scripted models) plus the runtime's live event hook, onEvent.
// hero-demo.test.ts checks that both runs tell the same story, line for line.
//
// Pacing is for the recording (docs/assets/readme/demos/hero.tape) and for a person watching: the
// delays in PACE wrap the scripted models and your check, so a viewer can read each step. They change
// no input and no verdict; with pace off (the test, or a stdout that is not a terminal) the same run
// takes milliseconds. From the repository root:
//   NODE_NO_WARNINGS=1 node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/readme/hero-demo.ts
import { runSocietyTree, type ModelProvider, type SocietyTreeResult, type SocietyTreeStreamEvent } from "@omega/core";
import { createMembers, createPlanner, lastUserText } from "./incident-team-replies.ts";
import { check, team } from "./incident-team.ts";

// The goal, budget and deadline main() in incident-team.ts passes, unchanged.
const GOAL = "Find why checkout returns 500 since 14:05";
const BUDGET = { steps: 6, depthRemaining: 2 };
const DEADLINE_MS = 60_000;
const CHECK = "your code: the answer must quote a real log line from before the first 500";

/** Milliseconds the recording waits at each step: reading time for a viewer, not model latency. */
const PACE = {
  firstTask: 2400, // hold on the goal, the team, your check and the plan before anyone starts
  planner: [400, 800], // the team's plan; the helper team's plan
  members: [900, 1100, 800, 600, 900, 600],
  check: [1000, 700, 700], // your check running: on the team, on the helper team, on the merged result
  verdict: [2000, 300, 0], // after each verdict; the first is time to read the rejection
  tick: 120 // one spinner frame
};
const SPINNER = "▖▘▝▗";
/** The recording terminal's height (docs/assets/readme/demos/hero.tape); no frame is taller. */
export const ROWS = 23;

interface Task {
  readonly kind: "task";
  readonly id: string;
  /** The objective as the planner wrote it; the member's request opens with it. */
  readonly ask: string;
  readonly objective: string;
  member?: string;
  state: "pending" | "working" | "done" | "failed";
  result?: string;
}
interface Verdict { readonly kind: "check"; state: "checking" | "passed" | "rejected"; reason?: string; merged?: boolean }
interface Team { readonly kind: "team"; readonly title: string; plan?: string; readonly items: Item[] }
type Item = Task | Verdict | Team;
type Event = SocietyTreeStreamEvent;

export interface HeroOptions {
  /** Called with every frame, as lines. Without it, only the final frame is built. */
  readonly onFrame?: (lines: string[]) => void;
  /** Wait between steps (PACE) so a viewer can follow the run. */
  readonly pace?: boolean;
  /** ANSI colours. */
  readonly color?: boolean;
}

function palette(on: boolean) {
  const wrap = (code: string) => (text: string) => (on && text !== "" ? `\x1b[${code}m${text}\x1b[0m` : text);
  return {
    dim: wrap("90"), bold: wrap("1"), red: wrap("31"), green: wrap("32"), yellow: wrap("33"), violet: wrap("35"),
    badge: wrap("30;45"), accepted: wrap("30;42"), refused: wrap("30;41")
  };
}
type Paint = ReturnType<typeof palette>;

const meta = (event: Event) => (event.metadata ?? {}) as Record<string, unknown>;
const label = (text: string, name: string) => [...text.matchAll(new RegExp(`^${name} (.+)$`, "gm"))].at(-1)?.[1];
const sentence = (text: string) => {
  const first = text.split(". ")[0] ?? text;
  return first.charAt(0).toLowerCase() + first.slice(1);
};

/** What a finished subtask handed on, in a few words: the cause, the fix, or the log lines. */
function gist(summary: string): string {
  const said = label(summary, "CAUSE") ?? label(summary, "FIX");
  if (said !== undefined) return said;
  const times = summary.split("\n").map((line) => /^(\d\d:\d\d:\d\d) /.exec(line)?.[1]).filter((time) => time !== undefined);
  return times.length > 0 ? `${times.length} log lines, ${times[0]} to ${times.at(-1)}` : summary.split("\n")[0] ?? "";
}

function treeLines(node: Team, lead: string, under: string, spin: string, c: Paint): string[] {
  const status = node.plan === undefined ? `${c.yellow(spin)} ${c.dim("planning")}` : c.dim(`plan: ${node.plan}`);
  const lines = [`${lead}${c.violet("◆")} ${c.bold(node.title)}   ${status}`];
  node.items.forEach((item, index) => {
    const last = index === node.items.length - 1;
    const branch = under + c.dim(last ? "╰─ " : "├─ ");
    const next = under + c.dim(last ? "   " : "│  ");
    if (item.kind === "team") lines.push(...treeLines(item, branch, next, spin, c));
    else lines.push(branch + (item.kind === "task" ? taskLine(item, spin, c) : verdictLine(item, spin, c)));
  });
  return lines;
}

function taskLine(task: Task, spin: string, c: Paint): string {
  const mark = { pending: c.dim("○"), working: c.yellow(spin), done: c.green("✓"), failed: c.red("✗") }[task.state];
  const finished = task.state === "done" || task.state === "failed";
  const text = finished ? task.result ?? "" : c.dim(task.objective);
  return `${mark} ${task.id.padEnd(6)} ${c.bold((task.member ?? "").padEnd(10))}${text}`;
}

function verdictLine(verdict: Verdict, spin: string, c: Paint): string {
  if (verdict.state === "checking") return `${c.yellow(spin)} ${"check".padEnd(6)} ${c.dim("checking".padEnd(10))}${c.dim("the answer against the logs")}`;
  if (verdict.state === "rejected") return `${c.red("✗")} ${"check".padEnd(6)} ${c.red("rejected".padEnd(10))}${c.red(verdict.reason ?? "")}`;
  return `${c.green("✓")} ${"check".padEnd(6)} ${c.green("passed".padEnd(10))}${verdict.merged === true ? c.dim("again, on the merged result") : ""}`;
}

/** Draws the flagship run live. Returns the tree, the model calls it made and the final frame. */
export async function main(options: HeroOptions = {}) {
  const c = palette(options.color === true);
  const pause = (ms: number | undefined) => (options.pace === true && ms ? new Promise<void>((done) => setTimeout(done, ms)) : Promise.resolve());
  const root: Team = { kind: "team", title: "team", items: [] };
  const teams = new Map<string, Team>();
  const levelsAllowed = BUDGET.depthRemaining - 1;
  let current = root;
  let calls = 0;
  let checks = 0;
  let started = false;
  let levels = 0;
  let rejection = "";
  let tick = 0;
  let ending: string[] = [];
  let deadline = c.dim("deadline ") + `${DEADLINE_MS / 1000} s`;

  const frame = () => {
    const spin = SPINNER[tick % SPINNER.length] ?? " ";
    const pips = c.green("■".repeat(levels)) + c.dim("□".repeat(Math.max(0, levelsAllowed - levels)));
    const budget = `${c.dim("helper levels")} ${pips} ${levels} of ${levelsAllowed}   ${deadline}   ${c.dim("model calls")} ${calls}`;
    return [
      ` ${c.badge(" omega ")}  ${c.dim("society tree · scripted models, real runtime")}`,
      "",
      `  ${c.dim("goal ")}  ${c.bold(GOAL)}`,
      `  ${c.dim("team ")}  ${team.map((member) => member.id).join(c.dim(" · "))}`,
      `  ${c.dim("check")}  ${CHECK}`,
      `  ${c.dim("budget")} ${budget}`,
      "",
      ...treeLines(root, "  ", "  ", spin, c),
      ...(ending.length > 0 ? ["", ...ending] : [])
    ];
  };
  const draw = () => options.onFrame?.(frame());

  /** The scripted models from incident-team-replies.ts, counted and paced; the replies are theirs. */
  const counted = (model: ModelProvider, delays: number[], after?: (reply: string, asked: string) => void): ModelProvider => {
    let index = 0;
    return {
      ...model,
      async generate(request) {
        calls += 1;
        draw();
        await pause(delays[index++]);
        const response = await model.generate(request);
        after?.(typeof response.content === "string" ? response.content : "", lastUserText(request));
        draw();
        return response;
      }
    };
  };
  const planner = counted(createPlanner(), PACE.planner, (reply) => {
    const { subtasks } = JSON.parse(reply) as { subtasks: { id: string; objective: string; dependsOn: string[] }[] };
    current.plan = subtasks.map((task, i) => (i === 0 ? task.id : `${task.dependsOn.includes(subtasks[i - 1]!.id) ? "→" : "·"} ${task.id}`)).join(" ");
    current.items.push(...subtasks.map((task): Task => ({ kind: "task", id: task.id, ask: task.objective, objective: sentence(task.objective), state: "pending" })));
  });
  // A finished subtask shows what its member answered in full; the completed event carries a bounded summary.
  const answers = new Map<string, string>();
  const members = counted(createMembers(), PACE.members, (reply, asked) => answers.set(asked.split("\n")[0] ?? "", reply));

  const onEvent = (event: Event) => {
    const m = meta(event);
    const node = teams.get(event.nodeId);
    const task = node?.items.find((item): item is Task => item.kind === "task" && item.id === m.subtaskId);
    if (event.kind === "agent.task.delegated" && task !== undefined && typeof m.memberId === "string") {
      task.member = m.memberId;
      task.state = "working";
    } else if (event.kind === "agent.task.completed" && task !== undefined) {
      task.state = m.ok === true ? "done" : "failed";
      task.result = gist(answers.get(task.ask) ?? String(m.summary ?? ""));
    } else if (m.kind === "verify" && node !== undefined) {
      // The runtime's record of your check's verdict; the phase says whether it judged the merged result.
      const verdict = [...node.items].reverse().find((item): item is Verdict => item.kind === "check");
      if (verdict !== undefined) verdict.merged = m.phase === "post-merge";
      if (m.verifiedOk !== true) rejection = String(m.reason ?? "");
    } else if (event.kind === "agent.society.expanded" && m.trigger === "grow-on-struggle") {
      const toldWhy = rejection !== "" && String(m.goal).includes(rejection) ? ", told why" : "";
      const helper: Team = { kind: "team", title: `helper team${toldWhy}`, items: [] };
      teams.set(event.nodeId, helper);
      teams.get(String(m.parentId))?.items.push(helper);
    }
    draw();
  };

  const ticker = options.onFrame !== undefined && options.pace === true ? setInterval(() => { tick += 1; draw(); }, PACE.tick) : undefined;
  let tree: SocietyTreeResult;
  try {
    draw();
    tree = await runSocietyTree({ goal: GOAL, successCriteria: [GOAL], budget: BUDGET, authorityScope: [] }, team, {}, {
      verifyNode: async (input) => {
        const node = teams.get(input.nodeId);
        const verdict: Verdict = { kind: "check", state: "checking", merged: node?.items.some((item) => item.kind === "team") === true };
        node?.items.push(verdict);
        draw();
        const step = checks++;
        await pause(PACE.check[step]);
        const result = await check(input);
        // Your check has decided: draw its verdict now, and hold it before the tree moves on.
        verdict.state = result.ok ? "passed" : "rejected";
        verdict.reason = result.reason ?? "";
        draw();
        await pause(PACE.verdict[step]);
        return result;
      },
      maxWallClockMs: DEADLINE_MS,
      runtimeOptions: { decompositionProvider: planner, workerProvider: members, maxPeerRounds: 0, roleSource: "fixed" },
      onEvent,
      beforeNode: ({ nodeId, depth }) => {
        if (depth === 0) teams.set(nodeId, root);
        current = teams.get(nodeId) ?? current;
        levels = Math.max(levels, depth);
      },
      beforeMemberTask: () => {
        if (started) return;
        started = true;
        return pause(PACE.firstTask);
      }
    });
  } finally {
    if (ticker !== undefined) clearInterval(ticker);
  }

  const { mergedArtifact, succeeded, terminationReason } = tree.rootResult;
  const right = (text: string) => c.dim(text.padStart(10));
  ending = succeeded
    ? [`   ${c.accepted(" ACCEPTED ")}  ${c.bold(label(mergedArtifact, "CAUSE") ?? "")}`,
      `   ${right("evidence")}  ${label(mergedArtifact, "QUOTE") ?? ""}`,
      `   ${right("fix")}  ${label(mergedArtifact, "FIX") ?? ""}`]
    : [`   ${c.refused(" NOT ACCEPTED ")}  ${terminationReason}`];
  const inside = !terminationReason.includes("maxWallClockMs");
  deadline = `${c.dim("deadline ")}${DEADLINE_MS / 1000} s ${inside ? c.green("✓ finished inside") : c.red("✗ stopped at it")}`;
  const lines = frame();
  options.onFrame?.(lines);
  return { tree, calls, lines };
}

// A terminal gets the live view, paced; anything else (a pipe, a file) gets the final frame as text.
// HERO_HOLD_MS keeps the finished frame on screen before the shell prompt returns (the recording sets it).
if (process.argv[1] === import.meta.filename) {
  const out = process.stdout;
  const live = out.isTTY === true;
  if (live) {
    out.write("\x1b[?25l\x1b[2J");
    process.on("exit", () => out.write("\x1b[?25h\n"));
    process.on("SIGINT", () => process.exit(130));
  }
  const draw = (lines: string[]) => out.write(`\x1b[H${lines.join("\x1b[K\n")}\x1b[K\x1b[J`);
  const { lines } = await main({ pace: live, color: live && process.env.NO_COLOR === undefined, ...(live ? { onFrame: draw } : {}) });
  if (live) await new Promise((done) => setTimeout(done, Number(process.env.HERO_HOLD_MS ?? 0)));
  else console.log(lines.map((line) => line.trimEnd()).join("\n"));
}
