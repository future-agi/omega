// Orchestration "Society formation and evolution", answer qualification: when a tool result in a
// run says a delegation did not succeed, the runtime puts a notice derived from that result in
// front of the answer, whatever the model wrote. The receipt carry keeps that evidence when a
// transcript is compacted.
import {
  createSocietyReceiptCarryLedger, runAgent, societyAnswerQualification, tool, type Message
} from "@omega/core";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const checkRelease = tool({
    name: "check_release_with_team",
    description: "Ask the release team to verify the release.",
    inputSchema: { version: "string" },
    execute: () => ({ // (1)
      ok: false, executionSucceeded: false,
      message: "2 of 3 members could not verify their area"
    })
  });
  const lead = {
    name: "Release lead", model, tools: [checkRelease],
    instructions: "Check the release with the team, then report."
  };
  const run = await runAgent(lead, "Is 2.4.0 ready to ship?");
  const [notice, answer] = String(run.content).split("\n\n"); // (2)
  console.log(`notice: ${notice?.slice(0, 96)}...`);
  console.log(`model's answer: ${answer}`);

  const failed = JSON.stringify({ ok: false, executionSucceeded: false });
  const toolMessage: Message = { role: "tool", toolCallId: "call_1", content: failed };
  const carry = createSocietyReceiptCarryLedger(); // (3)
  carry.harvest([toolMessage], []);
  const saved = JSON.parse(JSON.stringify(carry.snapshot())) as unknown; // (4)
  const resumed = createSocietyReceiptCarryLedger(saved).snapshot();
  const afterResume = societyAnswerQualification([], [], resumed);
  const plainRun = societyAnswerQualification([], [{ role: "tool", content: '{"rows":3}' }]);
  const carried = afterResume?.failedDelegations;
  console.log(`after a compaction and a resume: ${carried} failed delegation`);
  const plain = plainRun === undefined ? "no notice" : "notice";
  console.log(`a run without delegation results: ${plain}`);
  return { run, afterResume, plainRun };
}

if (process.argv[1] === import.meta.filename) await main();
