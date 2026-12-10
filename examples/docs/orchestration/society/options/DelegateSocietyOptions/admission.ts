// DelegateSocietyOptions: fanOutAdmission, memberWorkspaceIsolation and fanOutAdmissionGate. The
// model proposes the lanes itself; the tool admits or refuses them before any member runs.
import {
  createDelegateSocietyTool,
  type DelegateSocietyOptions,
  type JsonObject,
  type ModelProvider
} from "@omega/core";
import { callTool } from "../delegate-call.ts";

const members: ModelProvider = {
  id: "members", supports: ["text"], billing: "free", generate: async () => ({ content: "Noted." })
};
const lane = (id: string, goal: string, extra: JsonObject = {}): JsonObject => ({
  id,
  goal,
  role: "explore",
  independent: true,
  scope: [`docs/${id}.md`],
  successCriterion: `exactly "${id}.md" appears in the output`, // (1)
  ...extra
});
const TASK = "Summarise plan pricing and seat limits from the docs";
const READ_BOTH = [
  lane("pricing", "Read the pricing page"),
  lane("limits", "Read the limits page")
];
const READ_AND_FIX = [lane("pricing", "Read the pricing page"),
  lane("limits", "Fix the seat limits on the limits page", { role: "fix" })];

type Options = Partial<DelegateSocietyOptions>;

async function admit(options: Options, children: JsonObject[], callId?: string) {
  const tool = createDelegateSocietyTool({
    workerProvider: members,
    fanOutAdmission: true, // (2)
    workerExecutor: async ({ subtaskId }) => `${subtaskId}.md: read`,
    ...options
  });
  const result = await callTool(tool, { task: TASK, children, ...(callId ? { callId } : {}) });
  const admission = result.admission;
  return `${admission?.decision} (${admission?.reason}), concurrency ${admission?.concurrency}`;
}

export async function main() {
  let stored: string | undefined; // stands in for a row in your task store
  const gate = async (delegationId: string) => { // (3)
    stored ??= delegationId;
    return stored === delegationId;
  };
  return {
    readOnly: await admit({}, READ_BOTH),
    mutatingShared: await admit({}, READ_AND_FIX), // (4)
    mutatingReadOnlyHost: await admit(
      { memberWorkspaceIsolation: "read-only-lanes" },
      READ_AND_FIX
    ),
    gateFirstCall: await admit({ fanOutAdmissionGate: gate }, READ_BOTH, "call-1"),
    gateOtherCall: await admit({ fanOutAdmissionGate: gate }, READ_BOTH, "call-2"),
    gateSameCallAgain: await admit({ fanOutAdmissionGate: gate }, READ_BOTH, "call-1"),
    gateNoCallId: await admit({ fanOutAdmissionGate: gate }, READ_BOTH),
    storedId: stored?.replace(/[0-9a-f]{32}$/, "<hash>")
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
