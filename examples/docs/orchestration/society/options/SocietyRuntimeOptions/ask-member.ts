// SocietyRuntimeOptions: askMember and maxPeerRounds. Members talk while they work: the researcher asks
// the reviewer a question with the ask_member tool, and with maxPeerRounds each draft goes to the other
// member and is revised with the reply before the subtask settles. The members are a scripted model.
import { runSociety, SOCIETY_ASK_MEMBER_TOOL, type ModelRequest, type SocietyRunResult } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { base, CANDIDATES, GOAL } from "../crew.ts";

const text = (request: ModelRequest) =>
  request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");

const members = functionModel({
  id: "scripted-members",
  respond: (request) => {
    const instructions = request.agent.instructions;
    const revising = text(request).includes("REVIEW FROM"); // (1)
    if (instructions.includes("asks you a question")) return "WAL mode allows one writer at a time.";
    if (instructions.includes("Respond to peer negotiation")) return "Add a source to each fact.";
    if (instructions.includes("Complete subtask research")) {
      if (revising) return "Fact 1: WAL mode allows one writer (sqlite.org/wal.html). Fact 2: writers queue on a lock (sqlite.org/lockingv3.html).";
      const asked = request.messages.some((m) => m.role === "tool");
      if (!asked && request.tools.some((tool) => tool.name === SOCIETY_ASK_MEMBER_TOOL)) {
        return {
          content: "",
          toolCalls: [{
            id: "ask-1",
            name: SOCIETY_ASK_MEMBER_TOOL, // (2)
            arguments: { memberId: "cy", question: "How many writers does WAL mode allow?", context: "I am listing SQLite writer facts." }
          }]
        };
      }
      return `Fact 1: ${asked ? "WAL mode allows one writer" : "unknown"}. Fact 2: writers queue on a lock.`;
    }
    return revising ? "Both facts supported, each with a source." : "Fact 1 supported. Fact 2 has no source.";
  }
});

const messages = (result: SocietyRunResult) =>
  result.trace.events
    .filter((event) => event.kind === "agent.message.sent" && event.message?.metadata?.["askId"] !== undefined)
    .map((event) => `${event.message?.from.id} -> ${event.message?.to.id} [${event.message?.intent}]`);

export async function main() {
  const { workerExecutor: _work, ...options } = base();
  const talk = await runSociety(GOAL, CANDIDATES, { societyId: "sqlite-desk" }, {
    ...options,
    workerProvider: members,
    askMember: true, // (3)
    maxPeerRounds: 1 // (4)
  });
  const quiet = await runSociety(GOAL, CANDIDATES, { societyId: "sqlite-desk" }, {
    ...options,
    workerProvider: members,
    askMember: false,
    maxPeerRounds: 0 // (5)
  });
  return {
    talk: { merged: talk.mergedArtifact.split("\n---\n"), askMessages: messages(talk) },
    quiet: { merged: quiet.mergedArtifact.split("\n---\n"), askMessages: messages(quiet) }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
