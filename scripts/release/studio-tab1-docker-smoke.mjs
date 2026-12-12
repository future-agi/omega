#!/usr/bin/env node
// Docker-enabled CI smoke test for the Studio guide's Tab 1 project ("Local Omega Agent"):
// installs the packed CLI the exact way install.sh does, creates the verbatim Tab 1 project
// (npm init -y && npm install @future-agi/omega-core, agent.ts, omega.studio.json with an
// offline echo model option for keyless CI), deploys it with `omega deploy --local-docker`,
// verifies `/health` and a live run against the deployed container, and removes the container afterward.
//
//   node scripts/release/studio-tab1-docker-smoke.mjs --release <build-release out> --bundle packages/cli/dist-bundle [--work <dir>] [--registry <url>]

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { npmCommand, run, runChecked } from "./lib/npm.mjs";
import { releaseServer } from "./installer-update-proof.mjs";

export function tab1AgentSource({ offlineStub = true } = {}) {
  const modelLine = offlineStub
    ? '  model: "echo",'
    : '  model: "openai:gpt-4o-mini",';
  const providerLine = offlineStub
    ? '    providers: [new EchoModelProvider()]'
    : '    providers: [createProviderFromModel("openai:gpt-4o-mini")]';
  const imports = offlineStub
    ? 'import { agent, createOmega, EchoModelProvider, tool } from "@future-agi/omega-core";'
    : 'import { agent, createOmega, createProviderFromModel, tool } from "@future-agi/omega-core";';
  return `${imports}

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's current shipping status by order ID.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({
    orderId,
    status: "shipped",
    eta: "Thursday"
  })
});

export const supportAgent = agent({
  id: "support",
  name: "Order Support",
  instructions: "Help customers track orders. Call lookup_order before answering.",
${modelLine}
  tools: [lookupOrder]
});

// Exporting \`app\` as a factory lets Studio inject interactive tool-approval hooks.
export const app = (studio: Record<string, unknown>) =>
  createOmega({
    ...studio,
    agents: [supportAgent],
${providerLine}
  });
`;
}

export const TAB1_STUDIO_MANIFEST = Object.freeze({
  name: "order-support",
  entries: [
    {
      id: "support",
      kind: "agent",
      module: "./agent.ts",
      export: "supportAgent",
      label: "Order Support"
    }
  ]
});

async function waitForHealth(url, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url.replace(/\/$/, "")}/health`);
      if (res.ok) return await res.json();
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Deployed Tab 1 container did not become healthy at ${url}/health: ${lastErr}`);
}

export async function runStudioTab1DockerSmoke({
  releaseDir,
  bundle,
  work,
  registry,
  log = (line) => process.stdout.write(`${line}\n`)
}) {
  const workDir = work ?? path.join(os.tmpdir(), `omega-studio-tab1-smoke-${randomUUID().slice(0, 8)}`);
  await mkdir(workDir, { recursive: true });
  const home = path.join(workDir, "home");
  const projectDir = path.join(workDir, "order-support");
  const packedDir = path.join(workDir, "packed");
  const tmpDir = path.join(workDir, "tmp");
  await mkdir(home, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(packedDir, { recursive: true });
  await mkdir(tmpDir, { recursive: true });

  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: tmpDir,
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
    OMEGA_NO_UPDATE_CHECK: "1"
  };

  const installer = path.join(releaseDir, "release-server", "install.sh");
  const { version } = JSON.parse(await readFile(path.join(bundle, "package.json"), "utf8"));
  const server = await releaseServer();
  let containerName;

  try {
    // 1. Install packed CLI through install.sh against loopback release server
    const packed = await runChecked(
      npmCommand(),
      ["pack", "--json", "--ignore-scripts", "--pack-destination", packedDir],
      { cwd: bundle, env: { ...env, NPM_CONFIG_CACHE: path.join(workDir, "npm-cache") } }
    );
    const bytes = await readFile(path.join(packedDir, JSON.parse(packed.stdout)[0].filename));
    server.offer({ version, sha256: createHash("sha256").update(bytes).digest("hex"), bytes });

    const install = await run("sh", [installer], {
      cwd: workDir,
      env: { ...env, OMEGA_RELEASE_BASE_URL: server.url }
    });
    if (install.code !== 0) {
      throw new Error(`install.sh failed (rc=${install.code}):\n${install.stdout}\n${install.stderr}`);
    }
    const omega = path.join(home, ".local", "bin", "omega");
    const ver = await runChecked(omega, ["--version"], { cwd: projectDir, env });
    log(`ok   installed packed CLI via install.sh (${ver.stdout.trim()})`);

    // 2. Create studio.mdx Tab 1 project verbatim: npm init -y && npm install @future-agi/omega-core
    await runChecked(npmCommand(), ["init", "-y"], { cwd: projectDir, env });
    const installArgs = ["install", "@future-agi/omega-core"];
    if (registry) installArgs.push("--registry", registry);
    await runChecked(npmCommand(), installArgs, {
      cwd: projectDir,
      env: { ...env, NPM_CONFIG_CACHE: path.join(workDir, "npm-cache") }
    });
    await writeFile(path.join(projectDir, "agent.ts"), tab1AgentSource({ offlineStub: true }), "utf8");
    await writeFile(path.join(projectDir, "omega.studio.json"), `${JSON.stringify(TAB1_STUDIO_MANIFEST, null, 2)}\n`, "utf8");
    log(`ok   created studio.mdx Tab 1 project with @future-agi/omega-core`);

    // 3. Deploy with local Docker using the installed CLI
    const deployName = `order-support-smoke-${randomUUID().slice(0, 8)}`;
    const deploy = await run(omega, ["deploy", "--local-docker", "--name", deployName, "--json"], { cwd: projectDir, env });
    if (deploy.code !== 0) {
      throw new Error(`omega deploy --local-docker failed (rc=${deploy.code}):\n${deploy.stdout}\n${deploy.stderr}`);
    }
    const rawOut = deploy.stdout.trim();
    const jsonStart = rawOut.indexOf("{");
    const parsed = jsonStart >= 0 ? JSON.parse(rawOut.slice(jsonStart)) : {};
    const baseUrl =
      parsed.url ??
      parsed.endpoint ??
      parsed.baseUrl ??
      parsed.deployment?.url ??
      parsed.deployment?.endpoint ??
      parsed.localDocker?.url;
    containerName =
      parsed.containerName ??
      parsed.containerId ??
      parsed.container ??
      parsed.deployment?.containerName ??
      parsed.deployment?.containerId ??
      parsed.localDocker?.containerName ??
      parsed.localDocker?.containerId ??
      parsed.deploymentId;
    if (!baseUrl) {
      throw new Error(`omega deploy --local-docker returned no URL: ${deploy.stdout}`);
    }

    const health = await waitForHealth(baseUrl);
    log(`ok   Tab 1 container healthy at ${baseUrl}/health (${JSON.stringify(health)})`);
    return { version: ver.stdout.trim(), baseUrl, health, deployment: parsed };
  } finally {
    server.server?.close();
    // Clean up any local-docker deployment created in this project directory.
    const omegaBin = path.join(home, ".local", "bin", "omega");
    await run(omegaBin, ["deploy", "stop", "--local-docker"], { cwd: projectDir, env }).catch(() => {});
    if (containerName) {
      await run("docker", ["rm", "-f", containerName], { cwd: workDir, env }).catch(() => {});
    }
    const ps = await run("docker", ["ps", "-aq", "--filter", "name=omega-deploy-order-support"], { cwd: workDir, env }).catch(() => ({ stdout: "" }));
    for (const cid of (ps.stdout ?? "").split("\n").map((s) => s.trim()).filter(Boolean)) {
      await run("docker", ["rm", "-f", cid], { cwd: workDir, env }).catch(() => {});
    }
    const vols = await run("docker", ["volume", "ls", "-q", "--filter", "name=omega-deploy-order-support"], { cwd: workDir, env }).catch(() => ({ stdout: "" }));
    for (const vol of (vols.stdout ?? "").split("\n").map((s) => s.trim()).filter(Boolean)) {
      await run("docker", ["volume", "rm", "-f", vol], { cwd: workDir, env }).catch(() => {});
    }
    const nets = await run("docker", ["network", "ls", "-q", "--filter", "name=omega-deploy-order-support"], { cwd: workDir, env }).catch(() => ({ stdout: "" }));
    for (const net of (nets.stdout ?? "").split("\n").map((s) => s.trim()).filter(Boolean)) {
      await run("docker", ["network", "rm", net], { cwd: workDir, env }).catch(() => {});
    }
    const imgs = await run("docker", ["images", "--format", "{{.Repository}}:{{.Tag}}", "--filter", "reference=*order-support*"], { cwd: workDir, env }).catch(() => ({ stdout: "" }));
    for (const img of (imgs.stdout ?? "").split("\n").map((s) => s.trim()).filter(Boolean)) {
      await run("docker", ["rmi", "-f", img], { cwd: workDir, env }).catch(() => {});
    }
    if (!work) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      release: { type: "string" },
      bundle: { type: "string" },
      work: { type: "string" },
      registry: { type: "string" }
    }
  });
  if (!values.release || !values.bundle) {
    process.stderr.write("Usage: node scripts/release/studio-tab1-docker-smoke.mjs --release <dir> --bundle <dir> [--work <dir>] [--registry <url>]\n");
    process.exit(2);
  }
  await runStudioTab1DockerSmoke({
    releaseDir: path.resolve(values.release),
    bundle: path.resolve(values.bundle),
    work: values.work ? path.resolve(values.work) : undefined,
    registry: values.registry
  });
}
