// The keyless test `omega hub check` runs: Maya's preferences come back in a new chat, Sam gets none,
// secrets are masked before they are stored, and erasing Maya leaves no record of hers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { EXAMPLE_KEY, demo } from "./main.ts";

test("memory is per user, secrets are masked and erasure is verified", async () => {
  const { lines, file } = await demo();
  const text = lines.join("\n");
  assert.match(text, /maya-friday bot: Booked a window seat on Friday's flight to Oslo, with a vegetarian meal\. \(recalled [1-9]/);
  assert.match(text, /sam-friday bot: I have no saved preferences/);
  assert.match(text, /maya's records left: 0/);
  assert.equal(readFileSync(file, "utf8").includes(EXAMPLE_KEY), false);
});

test("the masked line judges the stored records, not the scripted model\'s wording", async () => {
  const { lines } = await demo();
  assert.match(lines.join("\n"), /stored for maya, key masked: true/);
});
