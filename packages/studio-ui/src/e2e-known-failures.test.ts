import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const E2E = new URL("../e2e/", import.meta.url);

it("each file that e2e/known-failures.json names exists, so the browser run leaves out only what it names", () => {
  const known = JSON.parse(readFileSync(new URL("known-failures.json", E2E), "utf8")) as Record<
    string,
    unknown
  >;
  const missing = Object.keys(known).filter(
    (file) => !existsSync(fileURLToPath(new URL(file, E2E))),
  );
  expect(missing).toEqual([]);
});
