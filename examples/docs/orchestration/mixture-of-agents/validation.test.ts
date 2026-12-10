// Every invalid option throws when the mixture is created; a blank task or a journal throws on run().
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./validation.ts";

test("options and run inputs are validated before any agent runs", async () => {
  assert.deepEqual(await main(), {
    created: {
      noProposers: "RangeError: Mixture of agents requires 1..16 proposers.",
      duplicate: "TypeError: Mixture proposers must be distinct.",
      blankAggregator: "TypeError: Mixture agent ids must be non-empty strings.",
      sixLayers: "RangeError: Mixture layers must be an integer from 1 through 5.",
      fractional: "RangeError: Mixture layers must be an integer from 1 through 5."
    },
    run: {
      blankTask: "TypeError: Mixture task must be a non-empty string.",
      journal: "TypeError: Mixture run options do not support journal."
    }
  });
});
