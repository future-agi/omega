// CI runs the research-to-report example's own tests through this file (pnpm docs:snippets). Those
// tests start the example as a separate process and check the report on disk.
import { test } from "node:test";
import { main } from "./example-test-runner.ts";

test("examples/omega-agents/research-report/index.test.mjs passes", () => {
  main("examples/omega-agents/research-report/index.test.mjs");
});
