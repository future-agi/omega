// A login wall and a hand-over: the agent reaches a sign-in page, a person takes over, the agent
// sees nothing while the person types, and the person's actions are logged without their values.
import {
  HumanActionLog,
  createAgentProcessRef,
  detectLoginWall,
  isAgentBrowserError,
  summarizeHumanActions
} from "@omega/core";
import { InMemoryBrowserSessionProvider } from "@omega/core/testing";

export async function main() {
  let tick = 0;
  const provider = new InMemoryBrowserSessionProvider({
    clock: () => Date.parse("2026-09-27T00:00:00.000Z") + ++tick * 1000,
    idFactory: ((n) => (prefix: string) => `${prefix}-${++n}`)(0),
    pages: {
      "https://crm.example/login": { title: "Sign in", text: "Enter your password to continue" }
    }
  });
  const agentRef = createAgentProcessRef({ id: "proc-1", kind: "agent", agentName: "crm-helper" });
  const session = await provider.openSession({ agentRef, task: "Export this week's leads" });

  await provider.navigate(session.id, { url: "https://crm.example/login" });
  const page = await provider.readDom(session.id);
  const wall = detectLoginWall({ url: "https://crm.example/login", textPreview: page.text }); // (1)
  console.log(`login wall: ${wall.detected}`);

  const actor = "user:ana";
  await provider.startTakeover!(session.id, { actor, reason: "sign in" });
  try {
    await provider.screenshot(session.id); // (2)
  } catch (error) {
    if (isAgentBrowserError(error)) console.log(`agent screenshot during hand-over: ${error.code}`);
  }

  const log = new HumanActionLog(() => Date.parse("2026-09-27T00:01:00.000Z")); // (3)
  log.navigate("https://crm.example/login?next=%2Fleads&token=abc");
  log.enterCredential();
  log.fieldEdit("password");
  log.exitCredential();
  log.submit(["email", "password", "remember"]);
  console.log(summarizeHumanActions(log.entries));

  const receipt = await provider.endTakeover!(session.id, { actor });
  console.log(`hand-back: ${receipt.suspendedObservations} agent observation refused`);
  return { wall, receipt, entries: log.entries };
}

if (process.argv[1] === import.meta.filename) await main();
