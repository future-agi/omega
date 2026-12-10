// Orchestration "Shared state", the learning board: a team posts a lesson the moment it learns it,
// and any other team reads the relevant ones on its next step, in the same run.
import { createLearningBoard } from "@omega/core";

export async function main() {
  const board = createLearningBoard();
  board.post({
    text: "the tax API rejects lowercase country codes",
    topic: "tax-api/requests",
    sourceTeam: "payments",
    kind: "pitfall"
  });
  board.post({
    text: "batch at most 50 lines per call", topic: "tax-api/limits", sourceTeam: "payments"
  });
  board.post({
    text: "cache rates for 24 h", topic: "tax-api/rates", sourceTeam: "search", kind: "method"
  });

  const forSearch = board.relevant({ topic: "tax-api", excludeSource: "search", limit: 5 }); // (1)
  console.log(`search reads ${forSearch.length}: ${forSearch.map((p) => p.id).join(", ")}`);
  console.log(`who knows about the tax API: ${board.expertsFor("tax-api").join(", ")}`); // (2)
  console.log(board.render({ topic: "requests" })); // (3)
  return { board, forSearch };
}

if (process.argv[1] === import.meta.filename) await main();
