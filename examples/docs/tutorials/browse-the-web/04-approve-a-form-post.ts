// Tutorial "Browse the web inside an allow-list", step 4: a person approves each click and each
// keystroke before it runs, after the host gate has allowed it. The agent is step 1's.
import { createInterface } from "node:readline/promises";
import type { GovernedBrowserAgent } from "@future-agi/omega-browser-tools-provider";
import {
  createProviderFromModel,
  runAgent,
  type ModelProvider,
  type ToolApprovalHandler
} from "@future-agi/omega-core";
import { createShopBrowser, outcome } from "./01-allow-one-site.ts";

/** Asks a person whether one browser action may run. The run waits for the answer. */
export type AskPerson = (question: string) => Promise<boolean>;

const ACTS_ON_THE_PAGE = new Set(["browser_click", "browser_type"]);

export function approveWithAPerson(
  browserAgent: GovernedBrowserAgent,
  askPerson: AskPerson
): ToolApprovalHandler {
  return async (request, context) => {
    const gate = await browserAgent.approveTool(request, context); // (1)
    if (!gate.approved || !ACTS_ON_THE_PAGE.has(request.toolName)) return gate; // (2)
    const page = new URL(browserAgent.provider.currentUrl()).pathname;
    const args = JSON.stringify(request.arguments);
    const approved = await askPerson(`${request.toolName} ${args} on ${page}`); // (3)
    const reason = approved ? "A person approved it." : "A person refused it.";
    return { approved, reason, reviewerId: "person" }; // (4)
  };
}

/** A person at the terminal: "y" or "yes" approves, anything else refuses. */
export async function askOnTheTerminal(
  question: string,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout
): Promise<boolean> {
  const terminal = createInterface({ input, output });
  try {
    return /^y(es)?$/i.test((await terminal.question(`Allow ${question}? [y/N] `)).trim());
  } finally {
    terminal.close();
  }
}

export async function main(
  shop: string,
  askPerson: AskPerson = askOnTheTerminal,
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  // The person decides each click and keystroke, so the provider's own consequence check is off.
  const browserAgent = createShopBrowser(shop, provider.id, { consequentialApproval: false }); // (1)
  try {
    const form = new URL("/contact", shop).href;
    const task = `With the form on ${form}, ask the shop whether the desk lamp comes in white.`;
    const result = await runAgent(browserAgent.agent, task, { // (2)
      providers: [provider],
      tools: browserAgent.tools,
      approveTool: approveWithAPerson(browserAgent, askPerson),
      preActionAuthorizer: browserAgent.authorizer // (3)
    });
    for (const call of result.toolResults) console.log(outcome(call));
    console.log(`answer: ${result.content}`);
    return result;
  } finally {
    await browserAgent.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine, withPracticeSites } = await import("./model.ts"); // a real model
  await withPracticeSites((sites) => main(sites.shop, askOnTheTerminal, providerFromCommandLine()));
}
