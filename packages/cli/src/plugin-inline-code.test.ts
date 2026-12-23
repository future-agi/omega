import { expect, it } from "vitest";
import { variableUse } from "./plugin-inline-code.js";

it.each(["a ", "sh -x ", "!", "^"])("answers soon for a very long line of %j", (part) => {
  const start = performance.now();
  const use = variableUse("run", [part.repeat(100_000), "$ACME_TOKEN"]);
  if (part.includes(" ")) expect(use("ACME_TOKEN")).toBe("runs");
  expect(performance.now() - start).toBeLessThan(4_000);
});
