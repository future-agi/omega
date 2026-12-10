// Runs one browser options example against the fixture site on loopback, in a real Chromium, with
// port numbers masked so the printed lines are stable. The governed agent's run-options examples run
// against recorded model replies:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> click-and-hover
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as agentLock } from "./agent-lock.ts";
import { main as clickAndHover } from "./click-and-hover.ts";
import { main as domQuery } from "./dom-query.ts";
import { main as download } from "./download.ts";
import { main as fillForm } from "./fill-form.ts";
import { startFixtureSite } from "./fixture-site.ts";
import { main as links } from "./links.ts";
import { main as nativeEvidence } from "./native-evidence.ts";
import { main as navigate } from "./navigate.ts";
import { main as pageLogs } from "./page-logs.ts";
import { main as pressKey } from "./press-key.ts";
import { main as readRecord } from "./read-record.ts";
import { main as runApprovalThreshold } from "./run-approval-threshold.ts";
import { main as runConcurrency } from "./run-concurrency.ts";
import { main as runOptions } from "./run-options.ts";
import { main as runSyscall } from "./run-syscall.ts";
import { main as screencast } from "./screencast.ts";
import { main as scroll } from "./scroll.ts";
import { main as selectOption } from "./select-option.ts";
import { main as sessionOrigins } from "./session-origins.ts";
import { main as signedInSession } from "./signed-in-session.ts";
import { main as snapshotOptions } from "./snapshot-options.ts";
import { main as tableAggregate } from "./table-aggregate.ts";
import { main as typeText } from "./type-text.ts";
import { main as wait } from "./wait.ts";

/** The model opens the order page, tries an off-list tracking site, then answers. */
export function recordedRun(site: string): ReplayExchange[] {
  const call = (id: string, name: string, args: Record<string, unknown>) =>
    replyExchange(MODELS.openai, { id, toolCalls: [{ id: `call_${id}`, name, arguments: args }] });
  return [
    call("01", "browser_open", { url: site }),
    call("02", "browser_open", { url: "https://tracking.example.net/1042" }),
    replyExchange(MODELS.openai, { id: "03", text: "Order 1042 shipped on 2026-09-20." })
  ];
}

/** The model opens the order page, asks for two snapshots in one turn, then answers. */
export function recordedSnapshots(site: string): ReplayExchange[] {
  return [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [{ id: "call_01", name: "browser_open", arguments: { url: site } }]
    }),
    replyExchange(MODELS.openai, {
      id: "02",
      toolCalls: [
        { id: "call_a", name: "browser_snapshot", arguments: {} },
        { id: "call_b", name: "browser_snapshot", arguments: {} }
      ]
    }),
    replyExchange(MODELS.openai, { id: "03", text: "Order 1042 shipped on 2026-09-20." })
  ];
}

export const EXAMPLES: Record<string, (site: string) => Promise<unknown>> = {
  "click-and-hover": clickAndHover,
  "type-text": typeText,
  "fill-form": fillForm,
  "select-option": selectOption,
  scroll,
  "press-key": pressKey,
  navigate,
  wait,
  "dom-query": domQuery,
  links,
  "page-logs": pageLogs,
  "read-record": readRecord,
  "table-aggregate": tableAggregate,
  "snapshot-options": snapshotOptions,
  "signed-in-session": signedInSession,
  screencast,
  download,
  "agent-lock": agentLock,
  "session-origins": sessionOrigins,
  "native-evidence": nativeEvidence,
  "run-options": (site) => withReplay({ exchanges: recordedRun(site) }, () => runOptions(site)),
  "run-approval-threshold": (site) =>
    withReplay({ exchanges: recordedRun(site) }, () => runApprovalThreshold(site)),
  "run-syscall": (site) => withReplay({ exchanges: recordedRun(site) }, () => runSyscall(site)),
  "run-concurrency": (site) =>
    withReplay({ exchanges: recordedSnapshots(site) }, () => runConcurrency(site))
};

export async function main(name: string) {
  const example = EXAMPLES[name];
  if (example === undefined) {
    throw new Error(`Unknown example ${name}; one of ${Object.keys(EXAMPLES).join(", ")}.`);
  }
  const site = await startFixtureSite();
  const log = console.log;
  console.log = (...args: unknown[]) =>
    log(...args.map((arg) => String(arg).replace(/(127\.0\.0\.1|localhost):\d+/g, "$1:<port>")));
  try {
    return await example(site.url);
  } finally {
    console.log = log;
    await site.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? "");
