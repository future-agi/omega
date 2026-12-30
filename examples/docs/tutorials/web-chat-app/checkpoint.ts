// The command behind the Checkpoint blocks of "Build a web chat app". `checkpoint.ts <step>` starts
// that step's server on a free loopback port, plays the page against it, and prints what the page
// receives and sends. The model's turns are recorded OpenAI replies, so no key and no network are
// needed. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderFromModel } from "@future-agi/omega-core";
import { withReplay, type RecordedRequest, type ReplayExchange } from "@future-agi/omega-core/testing";
import { answer, chatRoute, type Turn } from "./01-stream-a-turn.ts";
import { pageRoutes } from "./02-show-the-page.ts";
import { answerInThread, openThreads, threadRoute, type Threads } from "./03-keep-threads.ts";
import { answerAndAsk, cancelled, createApprovals, type Approvals } from "./04-ask-before-acting.ts";
import { answerWithinLimits, explain } from "./05-stop-and-limits.ts";
import { main as serveForReal } from "./06-ship-it.ts";
import { cancelCall, CANCEL, CANCEL_CHAIR, FIND, HOW_MUCH, runaway, STEP1, STEP3, STEP4, WHERE } from "./replies.ts";
import { close, createAppServer, listen } from "./server.ts";

export type Received = [event: string, data: unknown];

/** Read a server-sent event stream, as the page's inline script in public/index.html does. */
export async function* readEvents(response: Response): AsyncGenerator<Received> {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? "message";
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (data !== undefined) yield [event, JSON.parse(data) as unknown];
    }
  }
}

/** POST a JSON body. */
export function post(url: string, body: unknown, signal?: AbortSignal) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {})
  });
}

export interface Approval {
  readonly id: string;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly reason: string;
}

/**
 * Send one chat message and collect every event of the reply. `review` plays the approval card:
 * it answers each `approval` event with the decision the page posts.
 */
export async function chat(
  base: string,
  body: Record<string, unknown>,
  review?: (approval: Approval) => Record<string, unknown>
): Promise<Received[]> {
  const received: Received[] = [];
  for await (const [event, data] of readEvents(await post(`${base}/chat`, body))) {
    received.push([event, data]);
    if (event !== "approval" || review === undefined) continue;
    const decision = review(data as Approval);
    received.push(["POST", decision]);
    const answered = await post(`${base}/approvals/${(data as Approval).id}`, decision);
    if (!answered.ok) throw new Error(`The approval answered ${answered.status}.`);
  }
  return received;
}

/** One line per event, as the Checkpoints show them; ids that change on every run are masked. */
export function show([event, data]: Received) {
  if (event === "POST") return `page -> POST /approvals/<id> ${JSON.stringify(data)}`;
  const masked = event === "approval" ? { ...(data as Approval), id: "<id>" } : data;
  const text = JSON.stringify(masked).replace(/"threadId":"[^"]+"/, '"threadId":"<thread>"');
  return `page <- ${event.padEnd(8)} ${text}`;
}

/** Run `play` against `server` on a free port, and close the server afterwards. */
export async function serving<T>(server: Server, play: (base: string) => Promise<T>): Promise<T> {
  try {
    return await play(await listen(server, 0));
  } finally {
    await close(server);
  }
}

/** Run `use` with a database file in a new temporary directory, and remove it afterwards. */
export async function withDatabase<T>(use: (file: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "web-chat-app-"));
  try {
    return await use(join(dir, "threads.db"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const provider = () => createProviderFromModel("openai:gpt-6-luna");
const print = (lines: readonly string[]) => {
  for (const line of lines) console.log(line);
};

/** Step 1: one question, and the events of its reply. */
export async function step1() {
  const server = createAppServer({ "POST /chat": chatRoute(answer(provider())) });
  const received = await serving(server, (base) => chat(base, { message: WHERE }));
  print(received.map(show));
  return received;
}

/** Step 2: the same server also serves the page and its script. */
export async function step2() {
  const server = createAppServer({ ...pageRoutes(), "POST /chat": chatRoute(answer(provider())) });
  const lines = await serving(server, async (base) => {
    const shown: string[] = [];
    const response = await fetch(`${base}/`);
    const html = await response.text();
    shown.push(`GET /       ${response.status} ${response.headers.get("content-type")}`);
    const controls = [...html.matchAll(/<(?:input|button) id="(\w+)"/g)].map((match) => match[1]);
    shown.push(`  the page has: ${controls.join(", ")}`);
    const events = (await chat(base, { message: WHERE })).map(([event]) => event);
    shown.push(`POST /chat  200 ${events.join(", ")}`);
    return shown;
  });
  print(lines);
  return lines;
}

/** Step 3's server: the page, the stored threads and the chat. */
export function threadServer(threads: Threads) {
  return createAppServer({
    ...pageRoutes(),
    "GET /threads/:id": threadRoute(threads),
    "POST /chat": chatRoute(answerInThread(provider(), threads))
  });
}

/** Step 3: turn 1 starts a thread, the server restarts, and turn 2 continues the same thread. */
export async function step3() {
  return withDatabase(async (file) => {
    const lines: string[] = [];
    const first = openThreads(file);
    const turn1 = await serving(threadServer(first), (base) => chat(base, { message: WHERE }));
    first.close();
    const threadId = (turn1[0]![1] as { id: string }).id;
    lines.push("turn 1 started a new thread", `  ${show(turn1.at(-1)!)}`, "the server restarts");
    const again = openThreads(file);
    const stored = await serving(threadServer(again), async (base) => {
      const turn2 = await chat(base, { message: HOW_MUCH, threadId });
      lines.push("turn 2 on the same thread", `  ${show(turn2.at(-1)!)}`);
      return (await fetch(`${base}/threads/${threadId}`)).json() as Promise<{ turns: { role: string; text: string; tools: string[] }[] }>;
    });
    lines.push("GET /threads/<thread>");
    for (const turn of stored.turns) {
      const tools = turn.tools.map((name) => `[${name}] `).join("");
      lines.push(`  ${turn.role.padEnd(10)} ${tools}${turn.text}`);
    }
    again.close();
    print(lines);
    return { lines, threadId, turns: stored.turns };
  });
}

/** Step 4's server: step 3's, with the approval route and the approving turn. */
export function approvalServer(threads: Threads, approvals: Approvals, turn: Turn = answerAndAsk(provider(), threads, approvals)) {
  return createAppServer({
    ...pageRoutes(),
    "GET /threads/:id": threadRoute(threads),
    "POST /approvals/:id": approvals.route,
    "POST /chat": chatRoute(turn, explain)
  });
}

/** The page's card in step 4: approve the first cancel with store credit, reject the second. */
export function customer(approval: Approval): Record<string, unknown> {
  if (approval.arguments.orderId === "A-1042") {
    return { approved: true, arguments: { ...approval.arguments, refundTo: "store_credit" } };
  }
  return { approved: false, reason: "Keep this one." };
}

/** Step 4: two cancels in one thread; the customer edits the first and rejects the second. */
export async function step4() {
  cancelled.length = 0;
  return withDatabase(async (file) => {
    const threads = openThreads(file);
    const approvals = createApprovals();
    const lines: string[] = [];
    await serving(approvalServer(threads, approvals), async (base) => {
      lines.push(`$ ${CANCEL}`);
      const first = await chat(base, { message: CANCEL }, customer);
      const threadId = (first[0]![1] as { id: string }).id;
      lines.push(...first.slice(1).map(show));
      lines.push(`$ ${CANCEL_CHAIR}`);
      lines.push(...(await chat(base, { message: CANCEL_CHAIR, threadId }, customer)).slice(1).map(show));
    });
    lines.push(`cancelled: ${cancelled.join(", ")}`);
    threads.close();
    print(lines);
    return lines;
  });
}

/** `"was still running ..."` once `ms` pass. The timer does not keep the process alive. */
const stillRunningAfter = (ms: number) =>
  new Promise<string>((resolve) => setTimeout(resolve, ms, `was still running ${ms / 1000} s after Stop`).unref());

/** Step 5, Stop: the page aborts its request while the approval waits. */
export async function stopWhileWaiting() {
  cancelled.length = 0;
  return withDatabase(async (file) => {
    const threads = openThreads(file);
    // Shorter than the default, so a run that Stop fails to end still finishes before the test file times out.
    const approvals = createApprovals(10_000);
    const turn = answerWithinLimits(provider(), threads, approvals);
    let ended: Promise<string> = Promise.resolve("never started");
    const watched: Turn = (request) => {
      const run = turn(request);
      ended = run.then(() => "finished", (error: Error) => `ended with ${error.name}`);
      return run;
    };
    const lines = ["Stop while the approval waits"];
    const stored = await serving(approvalServer(threads, approvals, watched), async (base) => {
      const page = new AbortController();
      const response = await post(`${base}/chat`, { message: "Cancel order A-1043.", threadId: "thread-5" }, page.signal);
      for await (const event of readEvents(response)) {
        if (event[0] === "tool" || event[0] === "thread") continue;
        lines.push(`  ${show(event)}`);
        if (event[0] === "approval") break; // (the page's Stop button)
      }
      page.abort();
      lines.push("  page aborts its request");
      lines.push(`  the run ${await Promise.race([ended, stillRunningAfter(3_000)])}`);
      return threads.load("thread-5");
    });
    lines.push(`  approvals waiting: ${approvals.waiting()}, orders cancelled: ${cancelled.length}, messages stored: ${stored.length}`);
    threads.close();
    print(lines);
    return lines;
  });
}

/** Step 5, limits: a model that would call tools forever is stopped at maxModelCalls. */
export async function runawayTurn() {
  return withDatabase(async (file) => {
    const threads = openThreads(file);
    const lines = ["A turn that keeps calling the model"];
    const approvals = createApprovals();
    const server = approvalServer(threads, approvals, answerWithinLimits(provider(), threads, approvals));
    const received = await serving(server, (base) => chat(base, { message: FIND, threadId: "thread-6" }));
    lines.push(`  ${show(received.at(-1)!)}`);
    lines.push(`  tool calls streamed: ${received.filter(([event]) => event === "tool").length}`);
    threads.close();
    print(lines);
    return lines;
  });
}

/** Step 6: the finished server, started as `main` starts it, answers its health check. */
export async function step6() {
  return withDatabase(async (file) => {
    const log = console.log;
    const said: string[] = [];
    console.log = (line: string) => void said.push(line);
    const server = await serveForReal({ PORT: "0", THREADS_DB: file }, provider()).finally(() => (console.log = log));
    const base = said[0]!.replace(/^listening on /, "");
    const lines = [said[0]!.replace(/:\d+$/, ":<port>")];
    try {
      for (const path of ["/healthz", "/"]) {
        const response = await fetch(`${base}${path}`);
        const body = await response.text();
        const shown = path === "/healthz" ? body : response.headers.get("content-type");
        lines.push(`${`GET ${path}`.padEnd(12)} ${response.status} ${shown}`);
      }
    } finally {
      await close(server);
    }
    print(lines);
    return lines;
  });
}

/** Each step's recorded replies and the function that plays it. */
export const STEPS: Readonly<Record<string, readonly [readonly ReplayExchange[], () => Promise<unknown>]>> = {
  "1": [STEP1, step1],
  "2": [STEP1, step2],
  "3": [STEP3, step3],
  "4": [STEP4, step4],
  "5": [[cancelCall("s5-0", "A-1043"), ...runaway(6)], async () => [...(await stopWhileWaiting()), ...(await runawayTurn())]],
  "6": [[], step6]
};

export async function main(step = process.argv[2] ?? "1"): Promise<{ result: unknown; requests: readonly RecordedRequest[] }> {
  const entry = STEPS[step];
  if (entry === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  const [exchanges, play] = entry;
  return withReplay({ exchanges }, play);
}

if (process.argv[1] === import.meta.filename) await main();
