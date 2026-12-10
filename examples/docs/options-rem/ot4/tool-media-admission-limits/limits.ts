// ToolMediaAdmissionLimits: the two limits createToolMediaAdmissionBudget(limits) enforces, how it
// reads them, and what it uses when you pass none.
import { createToolMediaAdmissionBudget, type ContentPart } from "@omega/core";

const image = (data: string): ContentPart => ({ type: "image", data });

export function main() {
  const runDefault = createToolMediaAdmissionBudget(); // (1)
  const rounded = createToolMediaAdmissionBudget({ maxParts: 2.9, maxEncodedBytes: 120.7 }); // (2)
  const broken = createToolMediaAdmissionBudget({ maxParts: NaN, maxEncodedBytes: 1_000 }); // (3)

  return {
    runDefault: runDefault.snapshot(),
    rounded: rounded.snapshot(),
    roundedParts: ["a", "b", "c"].map((data) => rounded.reserve([image(data)])),
    broken: broken.snapshot(),
    brokenFirst: broken.reserve([image("a")])
  };
}

if (process.argv[1] === import.meta.filename) console.log(main());
