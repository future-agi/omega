// The command behind the Checkpoint blocks of "Browse the web inside an allow-list".
// `checkpoint.ts <step>` starts the two practice sites on loopback, runs that step's file in a real
// Chromium against recorded OpenAI replies (no key; the model is the only thing recorded), prints
// what the step prints, then what the sites received. Port numbers are masked. From the repo root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import type { RunOutput } from "@future-agi/omega-core";
import { installReplayFetch, type RecordedRequest, type ReplayExchange, type ReplayFixture } from "@future-agi/omega-core/testing";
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

/** A step's browser did not start; the message says why and what to install. */
export class BrowserStartError extends Error {
  override readonly name = "BrowserStartError";
}

/** The command "Before you start" gives for Playwright's Chromium. */
export const INSTALL_CHROMIUM = "pnpm --filter ./packages/browser-tools-provider exec playwright install chromium";

/**
 * Why the browser did not start, from the tool results the model was shown, or undefined when it did.
 * A failed browser call sends the replay off its recording, and the replay's mismatch says nothing
 * about the browser, so this is reported first.
 */
export function browserStartFailure(requests: readonly RecordedRequest[]): string | undefined {
  for (const { output } of requests.flatMap((request) => request.view.toolResults)) {
    const at = output.indexOf("browserType.launch");
    if (at < 0) continue;
    // The tool result may be JSON, so its line breaks may arrive escaped.
    const reason = output.slice(at).split(/\\n|\n/)[0]!.replace(/["}\s]+$/, "");
    if (/executable doesn't exist/i.test(reason)) {
      return (
        `Chromium is not installed, so the checkpoint cannot open the practice sites (${reason}).\n` +
        `Install it once per machine from the repository root:\n  ${INSTALL_CHROMIUM}\n` +
        "On Linux, add --with-deps after install to also install the system libraries Chromium needs."
      );
    }
    return (
      `Chromium did not start, so the checkpoint cannot open the practice sites (${reason}).\n` +
      `On Linux, install the system libraries it needs from the repository root:\n  ${INSTALL_CHROMIUM.replace("install", "install --with-deps")}`
    );
  }
  return undefined;
}

/**
 * `withReplay` for a run in a real Chromium: when the browser did not start, it throws a
 * BrowserStartError that says why and what to install, instead of the replay's mismatch.
 */
export async function withBrowserReplay<T>(
  fixture: ReplayFixture,
  run: () => Promise<T>
): Promise<{ readonly result: T; readonly requests: readonly RecordedRequest[] }> {
  const replay = installReplayFetch(fixture);
  let result: T;
  try {
    result = await run();
    replay.restore();
    replay.assertDone();
  } catch (error) {
    replay.restore();
    const browser = browserStartFailure(replay.requests);
    if (browser !== undefined) throw new BrowserStartError(browser, { cause: error });
    if (replay.failures.length > 0) replay.assertDone(); // the replay's mismatch explains more than the provider's error about it
    throw error;
  }
  return { result, requests: replay.requests };
}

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
    const { result, requests } = await withBrowserReplay({ exchanges: entry.replies(sites) }, () => entry.run(sites));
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
  try {
    if (process.argv[2] === "view") await modelView();
    else await main();
  } catch (error) {
    if (!(error instanceof BrowserStartError)) throw error;
    console.error(error.message); // what to do, without the replay's stack under it
    process.exitCode = 1;
  }
}
