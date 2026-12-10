// AssembleOrganizedContextInput: what assembleOrganizedContext builds from each field.
import { assembleOrganizedContext, type Message } from "@omega/core";

export async function main() {
  const recent: Message[] = [{ role: "user", content: "Where am I staying?" }];
  const progressSummary = "Flight TP123 leaves at 07:40.";

  const plain = assembleOrganizedContext({ anchor: [], progressSummary, recent }); // (1)
  const custom = assembleOrganizedContext({
    anchor: [{ role: "system", content: "Answer in one sentence." }], // (2)
    progressSummary,
    recent,
    memoryPointers: ["mem:hotel-booking"], // (3)
    summaryRole: "assistant",
    summaryHeader: "Earlier in this chat:"
  });
  const blank = assembleOrganizedContext({ anchor: [], progressSummary: "  ", recent }); // (4)
  return { plain, custom, blank };
}

if (process.argv[1] === import.meta.filename) await main();
