import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { runSwarmCli } from "./cli.js";
import { SwarmPrAutofixEngine, classifyAutofixSignal } from "./github/autofix-engine.js";
import {
  SwarmPrReviewEngine,
  formatProofCardMarkdown,
  parseAgentsMdRules,
} from "./github/review-engine.js";
import {
  ALL_MCP_CLIENTS,
  generateAllMcpClientConfigs,
  generateMcpClientConfig,
} from "./mcp/client-configs.js";
import { serveSwarmMcpHttp } from "./mcp/http.js";
import { createDefaultConnectorBridge, createSwarmMcpServer } from "./mcp/runtime-adapter.js";
import { SWARM_MCP_ERROR_CODES } from "./mcp/server.js";
import { serveSwarmMcpStdio } from "./mcp/stdio.js";
import { filterVirtualToolOutput } from "./mcp/virtual-bridge.js";

function asRecord(value: unknown): Record<string, unknown> {
  return (value !== null && typeof value === "object" ? value : {}) as Record<string, unknown>;
}

describe("SwarmMcpServer — 31-tool bidirectional JSON-RPC 2.0 control surface", () => {
  it("handles initialize, ping, tools/list, resources, errors, and all 31 swarm tools", async () => {
    const { server } = createSwarmMcpServer({ serverName: "omega-swarm-test", version: "1.9.0" });

    const init = await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    expect(asRecord(init?.result)["protocolVersion"]).toBe("2025-03-26");
    expect(asRecord(asRecord(init?.result)["serverInfo"])["name"]).toBe("omega-swarm-test");

    const initOld = await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    expect(asRecord(initOld?.result)["protocolVersion"]).toBe("2024-11-05");

    const ping = await server.handleMessage({ jsonrpc: "2.0", id: 3, method: "ping" });
    expect(ping?.result).toEqual({});

    const notification = await server.handleMessage({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notification).toBeNull();

    const unknownMethod = await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "server/unknown",
    });
    expect(unknownMethod?.error?.code).toBe(SWARM_MCP_ERROR_CODES.methodNotFound);

    const listed = await server.handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/list" });
    const tools = asRecord(listed?.result)["tools"] as readonly { readonly name: string }[];
    expect(tools.length).toBe(35);

    const call = async (name: string, args: Record<string, unknown>) => {
      const resp = await server.handleMessage({
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      });
      const res = asRecord(resp?.result);
      expect(res["isError"], `tool ${name} failed: ${JSON.stringify(res)}`).toBe(false);
      return asRecord(res["structuredContent"]);
    };

    const created = await call("swarm_create", {
      name: "alpha",
      objective: "Ship hyperscale swarm",
      budgetCapMicroUsd: "15000000",
    });
    const swarmId = String(created["swarmId"]);
    expect(swarmId.length).toBeGreaterThan(0);

    const fromOrg = await call("swarm_from_org", { templateId: "engineering-swarm" });
    expect(Number(fromOrg["nodeCount"])).toBeGreaterThan(1);

    const expanded = await call("swarm_expand", { swarmId, count: 8, role: "engineer" });
    expect(Number(expanded["currentNodeCount"])).toBe(9);

    const tree1 = await call("swarm_tree", { swarmId, zoom: 1, limit: 10 });
    expect(tree1["zoom"]).toBe(1);

    const status = await call("swarm_status", { swarmId });
    expect(Number(status["totalNodes"])).toBe(9);

    const post = await call("swarm_board_post", {
      swarmId,
      sender: "coordinator",
      text: "@w1 run tests",
      badge: "[handover]",
    });
    expect(Number(post["seq"])).toBe(1);

    const boardRead = await call("swarm_board_read", { swarmId, since: 0, limit: 10 });
    expect((boardRead["messages"] as unknown[]).length).toBe(1);

    const steered = await call("swarm_steer", { swarmId, directive: "Focus on security checks" });
    expect(steered["steered"]).toBe(true);

    const scaled = await call("swarm_scale", { swarmId, targetNodes: 12 });
    expect(Number(scaled["currentNodeCount"])).toBe(12);

    const paused = await call("swarm_pause", { swarmId });
    expect(paused["state"]).toBe("hibernated");

    const resumed = await call("swarm_resume", { swarmId });
    expect(resumed["state"]).toBe("active");

    const budget = await call("swarm_budget", { swarmId, action: "inspect" });
    expect(budget["invariantHolds"]).toBe(true);

    const regNode = await call("swarm_node_register", {
      nodeId: "mac-studio-1",
      provider: "shared-host",
      arch: "arm64",
      os: "darwin",
      sharing: "shared-pool",
      capacity: 12,
    });
    expect(regNode["nodeId"]).toBe("mac-studio-1");

    const nodes = await call("swarm_nodes", { arch: "arm64" });
    expect((nodes["nodes"] as unknown[]).length).toBeGreaterThanOrEqual(1);

    const writeRes = await call("swarm_drive_write", {
      swarmId,
      path: "/SWARM.md",
      content: "# Swarm Charter\n",
      author: "coordinator",
    });
    expect(writeRes["version"]).toBe(2);

    const readRes = await call("swarm_drive_read", { swarmId, path: "/SWARM.md" });
    expect(readRes["content"]).toBe("# Swarm Charter\n");

    const listRes = await call("swarm_drive_list", { swarmId });
    expect((listRes["entries"] as unknown[]).length).toBeGreaterThanOrEqual(1);

    const leaseRes = await call("swarm_lease_acquire", {
      swarmId,
      holderId: "w1",
      paths: ["packages/swarm/src/cli.ts"],
    });
    expect(leaseRes["allAcquired"]).toBe(true);
    const leaseId = String(
      asRecord(asRecord((leaseRes["results"] as unknown[])[0])["lease"])["leaseId"],
    );

    const releaseRes = await call("swarm_lease_release", { swarmId, leaseId });
    expect(releaseRes["released"]).toBe(true);

    const proof = await call("swarm_verify", {
      swarmId,
      taskId: "task-1",
      authorId: "w1",
      verifierId: "v1",
      checks: [{ checkName: "unit-tests", passed: true, strong: true, summary: "green" }],
    });
    const proofId = String(proof["proofId"]);
    const proofRead = await call("swarm_proof_pack", { swarmId, proofId });
    expect(asRecord(proofRead["verification"])["valid"]).toBe(true);

    const prReview = await call("swarm_pr_review", {
      repo: "future-agi/omega",
      prNumber: 42,
      headSha: "b".repeat(40),
      authorId: "w1",
      verifierId: "v1",
      changedFiles: [{ path: "packages/swarm/src/index.ts", additions: 5, deletions: 1 }],
    });
    expect(asRecord(prReview["proofCard"])["autoMergeEligible"]).toBe(true);

    const prAutofix = await call("swarm_pr_autofix", {
      repo: "future-agi/omega",
      prNumber: 42,
      headSha: "b".repeat(40),
      budgetCapMicroUsd: "500000",
      signals: [{ kind: "ci_flake", summary: "Runner shutdown signal", files: [] }],
    });
    expect(prAutofix["finalState"]).toBe("ready_for_merge");

    const race = await call("swarm_race_speculative", { swarmId, taskId: "hard-task" });
    expect(race["winner"]).toBeDefined();

    const forked = await call("swarm_fork_at", { swarmId, seq: 1 });
    expect(String(forked["branchId"]).length).toBeGreaterThan(0);

    const genome = await call("swarm_evolve_genome", { swarmId, action: "propose" });
    expect(genome["activeGenome"]).toBeDefined();

    const merkle = await call("swarm_merkle_proof", { swarmId, action: "build" });
    expect(merkle["inclusionVerified"]).toBe(true);

    const token = await call("swarm_merkle_proof", {
      swarmId,
      action: "mint_token",
      workerId: "w1",
    });
    expect(String(token["encoded"]).length).toBeGreaterThan(20);

    const semLease = await call("swarm_semantic_leases", {
      swarmId,
      action: "acquire",
      holderId: "w1",
      symbols: [{ filePath: "src/api.ts", symbolName: "handleRequest" }],
    });
    expect(Number(semLease["activeLeases"])).toBeGreaterThanOrEqual(1);

    const connectors = await call("swarm_connectors_list", { query: "github" });
    expect(Number(connectors["totalTools"])).toBeGreaterThanOrEqual(10);

    const connCall = await call("swarm_connector_call", {
      swarmId,
      workerId: "w1",
      calls: [{ qualifiedName: "github.list_pull_requests", args: {} }],
      allowedTools: ["github.list_pull_requests"],
    });
    expect((connCall["receipts"] as unknown[]).length).toBe(1);

    const crossPlan = await call("swarm_cross_repo_plan", {});
    expect(Number(crossPlan["waveCount"])).toBeGreaterThanOrEqual(2);

    const crossVerify = await call("swarm_cross_repo_verify_bundle", {});
    expect(crossVerify["valid"]).toBe(true);

    const fedStatus = await call("swarm_federation_status", {});
    expect(fedStatus["status"]).toBe("ready");

    const demoSummary = await call("swarm_run_live_demo", { live: false });
    expect(demoSummary["allPassed"]).toBe(true);

    const halted = await call("swarm_halt", { swarmId, reason: "done" });
    expect(halted["state"]).toBe("halted");

    // Verify all static + template resources read cleanly.
    for (const uri of [
      "swarm://swarms",
      "swarm://nodes",
      "swarm://orgs",
      "swarm://connectors",
      "swarm://mcp-clients",
      `swarm://swarms/${swarmId}/tree`,
      `swarm://swarms/${swarmId}/drive/SWARM.md`,
    ]) {
      const readResource = await server.handleMessage({
        jsonrpc: "2.0",
        id: uri,
        method: "resources/read",
        params: { uri },
      });
      expect(readResource?.error, `resource ${uri} failed`).toBeUndefined();
      const contents = asRecord(readResource?.result)["contents"] as readonly Record<
        string,
        unknown
      >[];
      expect(contents.length).toBe(1);
    }
  });
});

describe("MCP Transports (stdio + Streamable HTTP/SSE) and Client Config Generators", () => {
  it("serves JSON-RPC 2.0 single & batch requests and parse errors over stdio", async () => {
    const { server } = createSwarmMcpServer();
    const input = new PassThrough();
    const output = new PassThrough();
    const stdio = serveSwarmMcpStdio(server, { input, output });

    const lines: string[] = [];
    output.on("data", (chunk: Buffer | string) => {
      for (const line of chunk.toString().split("\n")) {
        if (line.trim().length > 0) lines.push(line);
      }
    });

    input.write("{bad json\n");
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
    input.write(
      `${JSON.stringify([
        { jsonrpc: "2.0", id: 2, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
      ])}\n`,
    );
    input.end();
    await stdio.done;

    expect(lines.length).toBe(3);
    expect(asRecord(JSON.parse(lines[0] ?? "{}")["error"])["code"]).toBe(-32700);
    expect(JSON.parse(lines[1] ?? "{}")["id"]).toBe(1);
    expect((JSON.parse(lines[2] ?? "[]") as unknown[]).length).toBe(1);
  });

  it("enforces Bearer auth, Origin guard, body limits, SSE streams, and health over HTTP", async () => {
    const { server } = createSwarmMcpServer();
    await expect(serveSwarmMcpHttp(server, { host: "0.0.0.0", port: 0 })).rejects.toThrow(
      /authToken/,
    );

    const http = await serveSwarmMcpHttp(server, {
      host: "127.0.0.1",
      port: 0,
      authToken: "secret-mcp-token",
      allowedOrigins: ["https://console.example.com"],
      maxRequestBytes: 2048,
    });

    try {
      const health = await fetch(http.healthUrl);
      expect(health.status).toBe(200);

      const unauth = await fetch(http.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(unauth.status).toBe(401);

      const badOrigin = await fetch(http.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret-mcp-token",
          origin: "https://evil.example.com",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      });
      expect(badOrigin.status).toBe(403);

      const tooLarge = await fetch(http.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret-mcp-token",
        },
        body: "x".repeat(4096),
      });
      expect(tooLarge.status).toBe(413);

      const ok = await fetch(http.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret-mcp-token",
          origin: "https://console.example.com",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
      });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("mcp-session-id")).toBeTruthy();

      const badUrl = await fetch(`${http.url.replace(/\/mcp$/, "")}//`);
      expect(badUrl.status).toBe(400);

      const badContentType = await fetch(http.url, {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          authorization: "Bearer secret-mcp-token",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" }),
      });
      expect(badContentType.status).toBe(415);

      const sseReply = await fetch(http.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          authorization: "Bearer secret-mcp-token",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
      });
      expect(sseReply.status).toBe(200);
      expect(await sseReply.text()).toContain("event: message");
    } finally {
      await http.close();
    }
  });

  it("generates configs and deep-links for all 6 MCP clients in stdio and http modes", () => {
    const stdioConfigs = generateAllMcpClientConfigs({ transport: "stdio" });
    const httpConfigs = generateAllMcpClientConfigs({
      transport: "http",
      httpUrl: "https://omega.example.com/mcp",
    });
    expect(stdioConfigs.length).toBe(ALL_MCP_CLIENTS.length);
    expect(httpConfigs.length).toBe(ALL_MCP_CLIENTS.length);

    const cursor = generateMcpClientConfig("cursor", { transport: "stdio" });
    expect(cursor.installLink).toContain("cursor://anysphere.cursor-deeplink/mcp/install");

    const codexHttp = generateMcpClientConfig("codex", {
      transport: "http",
      httpUrl: "https://omega.example.com/mcp",
    });
    expect(codexHttp.format).toBe("toml");
    expect(codexHttp.configText).toContain("bearer_token_env_var");
  });
});

describe("VirtualConnectorBridge, AGENTS.md PR Review, Autofix FSM, and CLI", () => {
  it("filters verbose tool output by >85% and enforces least-privilege allowlists", async () => {
    const bridge = createDefaultConnectorBridge();
    const noisy = Array.from({ length: 400 }, (_, i) => `debug line ${i} payload=verbose`).join(
      "\n",
    );
    const filtered = filterVirtualToolOutput(`${noisy}\nERROR: build failed\n`, 600);
    expect(filtered.filteredBytes).toBeLessThan(filtered.rawBytes * 0.15);

    const denied = await bridge.invokeTool(
      "slack.post_message",
      { text: "hello" },
      { swarmId: "s1", workerId: "w1", allowedTools: ["github.list_pull_requests"] },
    );
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain("not authorized");
  });

  it("enforces AGENTS.md rules, blind verification, and SHA-256 Proof Cards in PR Review", () => {
    const agentsMd = [
      "# Repo Rules",
      "- NEVER edit `README.md` directly.",
      "- NEVER use `console.debug` in production code.",
      "- MUST include unit tests when editing `packages/swarm/src/`.",
    ].join("\n");
    expect(parseAgentsMdRules(agentsMd).length).toBe(3);

    const engine = new SwarmPrReviewEngine();
    const bad = engine.reviewPullRequest({
      repo: "future-agi/omega",
      prNumber: 10,
      headSha: "1".repeat(40),
      baseBranch: "develop",
      authorId: "same-agent",
      verifierId: "same-agent",
      agentsMd,
      changedFiles: [
        {
          path: "README.md",
          additions: 2,
          deletions: 0,
          patch: "@@ -1,1 +1,2 @@\n+console.debug('oops')\n",
        },
      ],
    });
    expect(bad.proofCard.blindVerified).toBe(false);
    expect(bad.proofCard.verdict).toBe("failed");
    expect(bad.proofCard.errorCount).toBeGreaterThanOrEqual(3);
    expect(formatProofCardMarkdown(bad.proofCard, bad.annotations)).toContain(
      bad.proofCard.digestSha256,
    );
  });

  it("runs bounded GitHub autofix FSM with zero micro-USD overshoot and blind verification", async () => {
    expect(classifyAutofixSignal("<<<<<<< HEAD merge conflict")).toBe("merge_conflict");
    expect(classifyAutofixSignal("The runner has received a shutdown signal")).toBe("ci_flake");
    expect(classifyAutofixSignal("error TS2322: type mismatch")).toBe("ci_typecheck");

    const engine = new SwarmPrAutofixEngine();
    const exhausted = await engine.run({
      config: {
        repo: "future-agi/omega",
        prNumber: 99,
        headSha: "2".repeat(40),
        maxRounds: 3,
        budgetCapMicroUsd: 100_000n,
      },
      signals: [{ kind: "ci_test", summary: "test failed", files: ["src/a.ts"] }],
      solver(round) {
        return {
          round,
          patchAuthorId: "coder",
          verifierId: "verifier",
          filesTouched: ["src/a.ts"],
          estimatedCostMicroUsd: 200_000n,
          action: "apply_patch",
          verifierPassed: true,
        };
      },
    });
    expect(exhausted.finalState).toBe("budget_exhausted");
    expect(exhausted.budgetOvershootMicroUsd).toBe(0n);
    expect(exhausted.receiptSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("supports CLI --help, --version, mcp configs, org launch, and non-zero invalid commands", async () => {
    const capture = async (args: readonly string[]) => {
      let out = "";
      let err = "";
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdout.on("data", (c: Buffer | string) => {
        out += c.toString();
      });
      stderr.on("data", (c: Buffer | string) => {
        err += c.toString();
      });
      const code = await runSwarmCli(args, { stdout, stderr });
      return { code, out, err };
    };

    const help = await capture(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("omega-swarm mcp --stdio");

    const ver = await capture(["--version"]);
    expect(ver.code).toBe(0);
    expect(ver.out.trim()).toBe("1.9.0");

    const org = await capture(["org", "launch", "--template", "engineering-swarm", "--json"]);
    expect(org.code).toBe(0);
    expect(asRecord(JSON.parse(org.out))["blueprintId"]).toBe("engineering-swarm");

    const bad = await capture(["__omega_bin_invalid_command__"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("Unknown command");

    // P1-26: fail-closed CLI flag parsing (--token followed by another flag, invalid --budget).
    const badTokenFlag = await capture(["serve", "--token", "--allow-exec"]);
    expect(badTokenFlag.code).toBe(1);
    expect(badTokenFlag.err).toContain("Missing value for flag --token");

    const badBudgetFlag = await capture(["org", "launch", "--budget", "2.50"]);
    expect(badBudgetFlag.code).toBe(1);
    expect(badBudgetFlag.err).toContain("Invalid integer value for --budget");

    // P0-2: refuse unauthenticated non-loopback or --allow-exec node join without --token.
    const unauthNode = await capture(["node", "join", "--host", "0.0.0.0", "--allow-exec"]);
    expect(unauthNode.code).toBe(1);
    expect(unauthNode.err).toContain("--token");
  });

  it("enforces fail-closed MCP verification, empty Merkle proofs, and allowExec gating", async () => {
    const { server } = createSwarmMcpServer({ allowExec: false });
    const callRaw = async (name: string, args: Record<string, unknown>) => {
      const res = await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
      return asRecord(res?.result);
    };

    const created = asRecord(
      JSON.parse(
        String(
          asRecord(
            ((await callRaw("swarm_create", { name: "strict-swarm" }))["content"] as unknown[])[0],
          )["text"],
        ),
      ),
    );
    const swarmId = String(created["swarmId"]);

    // Empty swarm MUST NOT fabricate a passing Merkle proof card.
    const emptyMerkle = asRecord(
      JSON.parse(
        String(
          asRecord(
            ((await callRaw("swarm_merkle_proof", { swarmId }))["content"] as unknown[])[0],
          )["text"],
        ),
      ),
    );
    expect(emptyMerkle["leafCount"]).toBe(0);
    expect(emptyMerkle["acceptedForMerge"]).toBe(false);
    expect(emptyMerkle["merkleRoot"]).toBeNull();

    // swarm_verify rejects omitted checks and checks missing explicit boolean passed.
    const missingChecks = await callRaw("swarm_verify", {
      swarmId,
      taskId: "t1",
      authorId: "w1",
      verifierId: "v1",
    });
    expect(missingChecks["isError"]).toBe(true);

    const omittedPassed = await callRaw("swarm_verify", {
      swarmId,
      taskId: "t1",
      authorId: "w1",
      verifierId: "v1",
      checks: [{ checkName: "unit-tests" }],
    });
    expect(omittedPassed["isError"]).toBe(true);

    // swarm_race_speculative refuses real command execution when allowExec is false.
    const deniedRace = await callRaw("swarm_race_speculative", {
      swarmId,
      taskId: "r1",
      repoPath: "/tmp",
      verifyCommand: { command: process.execPath, args: ["-e", "process.exit(0)"] },
      candidates: [{ command: { command: process.execPath, args: ["-e", "process.exit(0)"] } }],
    });
    expect(deniedRace["isError"]).toBe(true);
  });
});
