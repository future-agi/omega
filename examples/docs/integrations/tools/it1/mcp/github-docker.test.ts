// Connect GitHub over stdio: the `github` catalog entry runs `docker`. A stand-in `docker` first on
// the PATH answers MCP instead of starting a container, and records what it was given.
import assert from "node:assert/strict";
import { test } from "node:test";
import { getCatalogServer } from "@omega/core";
import { main } from "./github-docker.ts";
import { standInDocker } from "./github-stand-in.ts";

const TOKEN = "github_pat_11EXAMPLE0123456789";

test("github starts docker with GitHub's image and forwards the token the env grant names", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const docker = await standInDocker();
  try {
    const { github } = await main(TOKEN, { PATH: `${docker.dir}:${process.env.PATH ?? ""}` });
    try {
      assert.deepEqual(github.toolNames, ["github.get_me", "github.search_repositories", "github.list_issues"]);
      assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
        "registered: github.get_me, github.search_repositories, github.list_issues"
      ]);
      const entry = getCatalogServer("github")!;
      assert.equal(entry.command, "docker");
      // docker received the catalog's arguments, and its environment held the token, so `-e` forwards it.
      assert.deepEqual(await docker.starts(), [{ argv: [...entry.args!], token: TOKEN }]);
    } finally {
      await github.client.close?.();
    }
  } finally {
    await docker.remove();
  }
});

test("without the env grant, docker gets no token to forward", async (t) => {
  t.mock.method(console, "log", () => {});
  const docker = await standInDocker();
  const before = process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
  process.env.GITHUB_PERSONAL_ACCESS_TOKEN = "set-in-the-parent-only";
  try {
    const { connectAndRegisterMcpServer, ToolRegistry } = await import("@omega/core");
    // The stdio client passes a minimal environment: a variable the parent holds does not reach docker.
    const mounted = await connectAndRegisterMcpServer("github", new ToolRegistry(), {
      env: { PATH: `${docker.dir}:${process.env.PATH ?? ""}` }
    });
    await mounted.client.close?.();
    assert.deepEqual((await docker.starts()).map((start) => start.token), [null]);
  } finally {
    if (before === undefined) delete process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
    else process.env.GITHUB_PERSONAL_ACCESS_TOKEN = before;
    await docker.remove();
  }
});
