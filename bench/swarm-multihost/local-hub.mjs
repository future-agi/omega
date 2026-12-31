/** The hub of a `--local` bench run: `omega serve`'s own server over the test fixture project, on a given port. */
import { fileURLToPath } from "node:url";
import { startAgentServer } from "../../packages/agent-server/dist/index.js";

await startAgentServer({
  projectPath: fileURLToPath(
    new URL("../../packages/agent-server/fixtures/serve-fixture", import.meta.url),
  ),
  token: process.env.OMEGA_BENCH_HUB_TOKEN,
  port: Number(process.env.OMEGA_BENCH_HUB_PORT),
  storePath: process.env.OMEGA_BENCH_HUB_STORE,
  env: {},
});
