// A process that ends while a helper of an ended turn still works (session-sandbox.test.ts): by a signal, or by itself.
import {
  agent,
  createOmega,
  createShellSubagentProfile,
  createSubagentSessionTools,
  SubagentSupervisor,
} from "./index.js";
import { functionModel } from "./testing.js";

const [, , root, marker, script, how] = process.argv as string[];
const supervisor = new SubagentSupervisor();
const profile = createShellSubagentProfile({
  id: "helper",
  name: "Helper",
  command: process.execPath,
  args: ["-e", script!, marker!],
});
let calls = 0;
const model = functionModel({
  id: "scripted",
  respond: async () => {
    calls += 1;
    if (calls === 1)
      return {
        content: "",
        toolCalls: [
          {
            id: "c1",
            name: "subagent_session_start",
            arguments: { task: "Work.", profileId: "helper" },
          },
        ],
      };
    await new Promise((done) => setTimeout(done, 1200));
    return { content: "Started." };
  },
});
const lead = agent({
  id: "lead",
  name: "Lead",
  instructions: "Hand on.",
  model: "scripted",
  memory: false,
  sandbox: { mode: "local", root: root! },
  tools: createSubagentSessionTools({ supervisor, profiles: [profile], approval: "never" }),
});
await createOmega({ agents: [lead], providers: [model] }).run("lead", { input: "go" });
console.log("turn ended");
if (how === "exit") setTimeout(() => process.exit(0), 1000);
else setInterval(() => {}, 1000);
