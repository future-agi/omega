// CI runs the coding-task example's own tests through this file (pnpm docs:snippets). Those tests
// propose a fix in one process, approve it in a second and find nothing left to approve in a third.
import { test } from "node:test";
import { main } from "./example-test-runner.ts";

test("examples/omega-agents/coding-task/index.test.mjs passes", () => {
  main("examples/omega-agents/coding-task/index.test.mjs");
});
