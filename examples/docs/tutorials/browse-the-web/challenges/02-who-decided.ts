// Challenge 2 of "Browse the web inside an allow-list": step 4's run, and a line for each browser
// call saying who decided it, the host gate or the person, read from the run's trace.
import {
  createProviderFromModel,
  InMemoryTraceSink,
  runAgent,
  type ModelProvider
} from "@future-agi/omega-core";
import { createShopBrowser } from "../01-allow-one-site.ts";
import { approveWithAPerson, askOnTheTerminal, type AskPerson } from "../04-approve-a-form-post.ts";

export async function main(
  shop: string,
  askPerson: AskPerson = askOnTheTerminal,
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const trace = new InMemoryTraceSink(); // (1)
  // As in step 4: the person decides each click and keystroke, so the consequence check is off.
  const browserAgent = createShopBrowser(shop, provider.id, { consequentialApproval: false }); // (2)
  try {
    const form = new URL("/contact", shop).href;
    await runAgent(browserAgent.agent, `With the form on ${form}, ask about a white desk lamp.`, {
      providers: [provider],
      tools: browserAgent.tools,
      approveTool: approveWithAPerson(browserAgent, askPerson),
      preActionAuthorizer: browserAgent.authorizer,
      trace
    });
    const decisions = trace.events.filter((event) => event.kind === "tool.approval.resolved");
    const lines = decisions.map(({ data }) => // (3)
      `${data.toolName}: ${data.approved ? "allowed" : "refused"} by ${data.reviewerId}`);
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browserAgent.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine, withPracticeSites } = await import("../model.ts"); // a real model
  await withPracticeSites((sites) => main(sites.shop, askOnTheTerminal, providerFromCommandLine()));
}
