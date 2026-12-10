// RuntimeSocietyOptions (maxMembers, roleConfidence), CollaborateInput (task, members, run) and
// MemberSpec (id, role). Who is formed, who is asked, and the order the answers merge in.
import { RuntimeSociety, type MemberSpec } from "@omega/core";

const MEMBERS: MemberSpec[] = [
  { id: "ana", role: "implementer" },
  { id: "ana", role: "critic" }, // (1)
  { id: " ", role: "tester" },
  { id: "cy", role: "critic" },
  { id: "raj", role: "tester" },
  { id: "lee", role: "reviewer" }
];

async function round(society: RuntimeSociety, task = "Make upload() retry", members = MEMBERS) {
  const asked: string[] = [];
  const result = await society.collaborate({
    task,
    members,
    run: async (memberId, prompt) => { // (2)
      asked.push(memberId);
      const critic = prompt.includes('"critic"');
      return `${memberId}: ${critic ? "retry only idempotent calls" : "wrap in a retry loop"}`;
    }
  });
  const order = result.contributions.map((entry) => entry.member);
  return { ran: result.ran, asked, order, summary: result.summary };
}

export async function main() {
  return {
    defaults: await round(new RuntimeSociety()),
    pair: await round(new RuntimeSociety({ maxMembers: 1 })), // (3)
    weighted: await round(
      new RuntimeSociety({ roleConfidence: { critic: 0.9, tester: 0.2 } }) // (4)
    ),
    noTask: await round(new RuntimeSociety(), "   "),
    alone: await round(new RuntimeSociety(), "Make upload() retry", [MEMBERS[0]!])
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
