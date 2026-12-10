// Societies: RuntimeSociety. One round in which two or three members each answer the same task in
// their own role; failed or empty answers are dropped, and the rest are merged by role confidence.
// You supply the function that runs one member.
import { RuntimeSociety } from "@omega/core";

export async function main() {
  const society = new RuntimeSociety({ roleConfidence: { critic: 0.9, implementer: 0.6 } }); // (1)
  const round = await society.collaborate({
    task: "Make upload() retry on HTTP 503",
    members: [
      { id: "ana", role: "implementer" },
      { id: "cy", role: "critic" },
      { id: "raj", role: "tester" },
      { id: "lee", role: "reviewer" } // (2)
    ],
    run: async (memberId) => { // (3)
      if (memberId === "raj") throw new Error("tester is offline");
      if (memberId === "ana") return "Wrap the call in a retry loop.";
      return "Retry only idempotent requests.";
    }
  });
  console.log(round.summary);
  console.log(round.merged);
  return round;
}

if (process.argv[1] === import.meta.filename) await main();
