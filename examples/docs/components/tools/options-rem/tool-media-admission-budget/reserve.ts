// ToolMediaAdmissionBudget: reserve() admits or refuses media against a part and byte limit, and
// snapshot() reports what has been admitted. release() gives a reservation back.
import { createToolMediaAdmissionBudget, type ContentPart } from "@omega/core";

const image = (data: string): ContentPart => ({ type: "image", data });

export async function main() {
  const budget = createToolMediaAdmissionBudget({ maxParts: 2, maxEncodedBytes: 200 }); // (1)

  const first = budget.reserve([image("A".repeat(40))]); // (2)
  const tooLarge = budget.reserve([image("B".repeat(400))]); // (3)
  const second = budget.reserve([image("C".repeat(40))]);
  const third = budget.reserve([image("D")]); // (4)
  const full = budget.snapshot();

  if (first.accepted) first.release(); // (5)
  const afterRelease = budget.snapshot();
  return { first, tooLarge, second, third, full, afterRelease };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
