// The command behind the Checkpoint blocks of "Browse the web inside an allow-list".
// `checkpoint.ts <step>` starts the two practice sites on loopback, runs that step's file in a real
// Chromium against recorded OpenAI replies (no key; the model is the only thing recorded), prints
// what the step prints, then what the sites received. Port numbers are masked. From the repo root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import type { RunOutput } from "@omega/core";
import { withReplay, type RecordedRequest, type ReplayExchange } from "@omega/core/testing";
import { main as step1 } from "./01-allow-one-site.ts";
import { main as step2 } from "./02-browse-and-extract.ts";
import { main as step3 } from "./03-refuse-a-redirect.ts";
import { main as step4, type AskPerson } from "./04-approve-a-form-post.ts";
import * as replies from "./replies.ts";
import { startPracticeSites, type PracticeSites } from "./sites.ts";

/** A person who answers from a script, and says what they were asked. */
export function scriptedPerson(answers: readonly boolean[]): AskPerson & { asked: string[] } {
  const asked: string[] = [];
  const person = async (question: string) => {
    const approved = answers[asked.length] ?? false;
    asked.push(question);
    console.log(`asked a person: ${question}: ${approved ? "yes" : "no"}`);
    return approved;
  };
  return Object.assign(person, { asked });
}

interface Step {
  readonly replies: (sites: PracticeSites) => ReplayExchange[];
  readonly run: (sites: PracticeSites) => Promise<unknown>;
  /** What the sites received, printed after the step's own lines. */
  readonly report: (sites: PracticeSites) => string[];
}

const received = (requests: readonly string[]) => requests.join(", ") || "nothing";

export const STEPS: Readonly<Record<string, Step>> = {
  "1": {
    replies: replies.step1,
    run: (sites) => step1(sites.shop, sites.other),
    report: (sites) => [`the other site received: ${received(sites.otherRequests)}`]
  },
  "2": {
    replies: replies.step2,
    run: (sites) => step2(sites.shop),
    report: (sites) => [`the shop received: ${received(sites.shopRequests)}`]
  },
  "3": {
    replies: (sites) => [...replies.step3HostGateOnly(sites), ...replies.step3WithBoundary(sites)],
    run: (sites) => step3(sites.shop),
    report: (sites) => [`the other site received: ${received(sites.otherRequests)}`]
  },
  "4": {
    replies: (sites) => [...replies.step4(sites, "s4a", true), ...replies.step4(sites, "s4b", false)],
    run: async (sites) => {
      console.log("a person who approves both actions");
      const approves = await step4(sites.shop, scriptedPerson([true, true]));
      console.log("a person who refuses to send");
      const refuses = await step4(sites.shop, scriptedPerson([true, false]));
      return [approves, refuses];
    },
    report: (sites) => [`messages the shop received: ${sites.messages.join(" | ") || "none"}`]
  }
};

const maskPorts = (text: string) => text.replace(/(127\.0\.0\.1|localhost):\d+/g, "$1:<port>");

export async function main(step = process.argv[2] ?? "1"): Promise<{
  result: unknown;
  requests: readonly RecordedRequest[];
  sites: PracticeSites;
}> {
  const entry = STEPS[step];
  if (entry === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  const sites = await startPracticeSites();
  const log = console.log;
  console.log = (...args: unknown[]) => log(...args.map((arg) => maskPorts(String(arg))));
  try {
    const { result, requests } = await withReplay({ exchanges: entry.replies(sites) }, () => entry.run(sites));
    for (const line of entry.report(sites)) console.log(line);
    return { result, requests, sites };
  } finally {
    console.log = log;
    await sites.close();
  }
}

/** `checkpoint.ts view`: in step 2, part of the page the model read, and the call it made next. */
export async function modelView(): Promise<string[]> {
  const log = console.log;
  console.log = () => {}; // the step's own lines are not part of this view
  const { requests, result } = await main("2").finally(() => {
    console.log = log;
  });
  const page = JSON.parse(requests[1]!.view.toolResults[0]!.output) as {
    title: string;
    visibleTables: { items: { headers: string[][]; rows: string[][] }[] };
    accessibilitySnapshot: string;
  };
  const table = page.visibleTables.items[0]!;
  const link = page.accessibilitySnapshot.split("\n").find((line) => line.includes('link "Desk lamp"'));
  const calls = (result as RunOutput).messages.flatMap((message) => message.toolCalls ?? []);
  const click = calls.find((call) => call.name === "browser_click")!;
  const lines = [
    "the page the model read, in part:",
    `  title: ${page.title}`,
    `  table: ${table.headers[0]!.join(" | ")}`,
    ...table.rows.map((row) => `         ${row.join(" | ")}`),
    `  accessibility tree: ${link?.trim()}`,
    `the model's next call: ${click.name} ${JSON.stringify(click.arguments)}`
  ];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) {
  if (process.argv[2] === "view") await modelView();
  else await main();
}
