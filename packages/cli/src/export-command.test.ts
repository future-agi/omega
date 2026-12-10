import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { validateAgentSpec } from "@omega/core";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { exportCommand } from "./export-command.js";
import { publicHelpFamilies } from "./help-public.js";

const roots: string[] = [];
const omitted = [
  { item: "Connected apps and credentials", reason: "Never exported. Connect the apps again in the workspace you import into." },
  { item: "Per-tool Auto / Ask / Deny settings", reason: "They name tools of connections that do not travel with the agent." },
  { item: "Skills", reason: "Skills belong to the original workspace's library." },
  { item: "Memory and history from the original workspace", reason: "They describe people and work in the workspace it came from." },
  { item: "Run history", reason: "Runs and their receipts stay where they happened." }
];
const fixture = () => ({
  schemaVersion: "omega-workforce-agent/v1", exportedAt: "2026-01-01T00:00:00Z",
  agent: { name: "Helpful Writer", role: "Writing assistant", purpose: "Make prose clear.", responsibilities: ["Keep the meaning."], workMode: "on_demand", examples: [{ prompt: "Hello", response: "Hello there." }] },
  notCarried: omitted
});
const files = [".env.example", "README.md", "agent.ts", "omega.smoke.agent.json", "omega.studio.json", "skills.json"].sort();
const flattenedInstructions = "Writing assistant\n\nMake prose clear.\n\nKeep the meaning.\n\nUser: Hello\nAssistant: Hello there.";
function setup(parent = tmpdir()) {
  const root = realpathSync(mkdtempSync(path.join(parent, "export-test-")));
  roots.push(root);
  const definition = path.join(root, "omega-agent.json"), out = path.join(root, "project");
  writeFileSync(definition, JSON.stringify(fixture()));
  const printed: string[] = [];
  return { root, definition, out, printed, run: (extra: string[] = []) => exportCommand(["--definition", definition, "--out", out, ...extra], { print: (line) => printed.push(line) }) };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("omega export", () => {
  it("creates a native runnable project, preserves authored instructions and reports paths", () => {
    const t = setup();
    expect(t.run(["--json"])).toBe(0);
    expect(readdirSync(t.out).sort()).toEqual(files);
    expect(JSON.parse(readFileSync(path.join(t.out, "omega.studio.json"), "utf8"))).toEqual({ name: "Helpful Writer", entries: [{ id: "helpful-writer", kind: "agent", module: "./agent.ts", export: "agent" }] });
    const source = readFileSync(path.join(t.out, "agent.ts"), "utf8");
    for (const text of ["Writing assistant", "Make prose clear.", "Keep the meaning.", "User: Hello", "Assistant: Hello there.", "export const app", "export const agent"]) expect(source).toContain(text);
    expect(JSON.parse(t.printed[0]!)).toEqual({ out: t.out, files: files.map((name) => path.join(t.out, name)).sort(), model: "echo", echoFallback: true });
    const readme = readFileSync(path.join(t.out, "README.md"), "utf8");
    for (const entry of omitted) expect(readme).toContain(`${entry.item}: ${entry.reason}`);
    for (const command of ["omega dev", "omega serve", "--token-file <path>", "--create-token-file"]) expect(readme).toContain(command);
    expect(JSON.parse(readFileSync(path.join(t.out, "skills.json"), "utf8"))).toEqual({ skills: [], notCarried: "Skills are not part of the archive; reconnect them in the workspace." });
  });

  it.each([undefined, "echo", "openai:example-model"])("exports a validated, closed echo companion preserving authored identity and instructions (%s)", (modelId) => {
    const t = setup(), definition = fixture();
    if (modelId !== undefined) Object.assign(definition.agent, { modelId });
    writeFileSync(t.definition, JSON.stringify(definition));
    expect(t.run(["--json"])).toBe(0);
    const spec = JSON.parse(readFileSync(path.join(t.out, "omega.smoke.agent.json"), "utf8"));
    expect(validateAgentSpec(spec).ok).toBe(true);
    expect(spec).toMatchObject({
      id: "helpful-writer", name: "Helpful Writer", instructions: flattenedInstructions,
      model: "echo", tools: [], skills: []
    });
    const studio = JSON.parse(readFileSync(path.join(t.out, "omega.studio.json"), "utf8"));
    expect(spec.id).toBe(studio.entries[0].id);
    expect(spec.name).toBe(studio.name);
    expect(readFileSync(path.join(t.out, "agent.ts"), "utf8")).toContain(`instructions: ${JSON.stringify(spec.instructions)}`);
    expect(readdirSync(t.out).sort()).toEqual(files);
    expect(JSON.parse(t.printed[0]!).files).toEqual(files.map((name) => path.join(t.out, name)).sort());
  });

  it("defines the Studio agent with explicitly empty tools and skills", () => {
    const t = setup();
    expect(t.run()).toBe(0);
    const source = readFileSync(path.join(t.out, "agent.ts"), "utf8");
    // Check the actual defineAgent options, not an unrelated empty array or comment.
    const options = source.match(/export\s+const\s+agent\s*=\s*defineAgent\(\s*\{([\s\S]*?)\}\s*\)/u)?.[1];
    expect(options).toBeDefined();
    expect(options).toMatch(/(?:^|,)\s*tools\s*:\s*\[\s*\]\s*(?:,|$)/u);
    expect(options).toMatch(/(?:^|,)\s*skills\s*:\s*\[\s*\]\s*(?:,|$)/u);
  });

  describe.each([undefined, "echo", "openai:example-model"])("destination guidance for model %s", (modelId) => {
    function readme() {
      const t = setup(), definition = fixture();
      if (modelId !== undefined) Object.assign(definition.agent, { modelId });
      writeFileSync(t.definition, JSON.stringify(definition));
      expect(t.run()).toBe(0);
      return readFileSync(path.join(t.out, "README.md"), "utf8");
    }
    // Ignore Markdown emphasis/code formatting and wrapping, but assert each promise separately.
    const prose = (text: string) => text.replace(/[`*]/gu, "").replace(/\s+/gu, " ");

    it("states the Node and separately installed, resolvable runtime prerequisites", () => {
      const text = prose(readme());
      expect(text).toMatch(/Node(?:\.js)?\s*(?:version\s*)?(?:(?:>=|≥|at least)\s*22\.18(?:\.\d+)?|22\.18(?:\.\d+)?(?:\+|\s+or (?:newer|later|higher)))/iu);
      expect(text).toContain("@omega/core");
      expect(text).toMatch(/(?:separately|already|pre[- ]installed).{0,100}(?:install|runtime|@omega\/core)|(?:install|runtime|@omega\/core).{0,100}(?:separately|already)/iu);
      expect(text).toMatch(/(?:resolv(?:e|able)|resolution).{0,100}(?:project|directory|destination)|(?:project|directory|destination).{0,100}(?:resolv(?:e|able)|resolution)/iu);
    });

    it("requires destination model/key setup and does not auto-load the example environment", () => {
      const text = prose(readme());
      expect(text).toContain("OMEGA_EXPORT_MODEL");
      expect(text).toMatch(/(?:set|configur|supply|provid).{0,100}(?:provider|model).{0,60}(?:key|credential)/iu);
      expect(text).toMatch(/(?:destination|shell|environment)/iu);
      expect(text).toMatch(/\.env\.example.{0,100}(?:not|never|isn't).{0,40}(?:auto|load)/iu);
    });

    it("does not advertise an installer, Docker generation or fresh-machine portability", () => {
      const raw = readme(), text = prose(raw);
      expect(text).toMatch(/(?:no|not|doesn't|without).{0,100}(?:dependency install|install dependencies|install packages|package install)/iu);
      expect(text).toMatch(/(?:no|not|doesn't|without).{0,100}(?:Docker|container (?:image|recipe))/iu);
      expect(text).toMatch(/(?:no|not|doesn't|without).{0,100}(?:fresh[- ]machine|clean[- ]machine|portab|standalone|self[- ]contained)/iu);
      const commands = [...raw.matchAll(/```[^\n]*\n([\s\S]*?)```/gu)].map((match) => match[1]).join("\n");
      expect(commands).toContain("omega dev");
      expect(commands).not.toMatch(/\b(?:docker\s+(?:run|build)|omega\s+deploy\s+build)\b/iu);
    });

    it("documents loopback token serving, preferred digest configuration and TLS for external exposure", () => {
      const raw = readme(), text = prose(raw);
      const serve = raw.split("\n").find((line) => /^\s*omega serve\b/u.test(line));
      expect(serve).toMatch(/--host\s+127\.0\.0\.1/u);
      expect(serve).toMatch(/--token-file\s+\S+/u);
      expect(text).toMatch(/(?:prefer|recommend).{0,140}(?:digest|sha256)|(?:digest|sha256).{0,140}(?:prefer|recommend)/iu);
      expect(text).toContain("sha256:");
      expect(text).toMatch(/(?:configur|--token-file|OMEGA_SERVE_TOKEN).{0,140}(?:digest|sha256)|(?:digest|sha256).{0,140}(?:configur|--token-file|OMEGA_SERVE_TOKEN)/iu);
      expect(text).toMatch(/TLS.{0,160}(?:external|expos|beyond|non[- ]loopback|public)|(?:external|expos|beyond|non[- ]loopback|public).{0,160}TLS/iu);
    });

    it("distinguishes local worker isolation from EE tenant isolation", () => {
      const text = prose(readme());
      expect(text).toMatch(/(?:worker|process).{0,60}isolation|isolat.{0,60}(?:worker|process)/iu);
      expect(text).toMatch(/(?:not|no|isn't|doesn't).{0,120}(?:EE|enterprise|multi[- ]tenant|tenant isolation|tenancy)/iu);
    });

    it("documents the JSON companion and an isolated, closed echo smoke command", () => {
      const raw = readme(), text = prose(raw);
      const commands = [...raw.matchAll(/```[^\n]*\n([\s\S]*?)```/gu)]
        .map((match) => match[1]).join("\n").replace(/\\\r?\n\s*/gu, " ");
      const smoke = commands.split("\n").find((line) => /\brun\s+--spec\b/u.test(line));
      expect(smoke).toBeDefined();
      expect(smoke).toMatch(/--spec\s+(?:\.\/)?omega\.smoke\.agent\.json/u);
      expect(smoke).toMatch(/--input\s+["']export smoke["']/u);
      for (const flag of ["--no-learned-skills", "--no-route-policy", "--no-context-repair-policy"]) expect(smoke).toContain(flag);
      expect(smoke).not.toMatch(/--(?:backend|mcp)(?:[=\s]|$)/u);
      expect(text).toMatch(/(?:JSON|companion).{0,120}(?:smoke|echo)|(?:smoke|echo).{0,120}(?:JSON|companion)/iu);
      expect(text).toMatch(/(?:not|without|never|doesn't).{0,80}(?:import|load).{0,40}agent\.ts/iu);
      expect(text).toMatch(/(?:isolat|clean|empty|fresh|temporary).{0,80}HOME|HOME.{0,80}(?:isolat|clean|empty|fresh|temporary)/iu);
      expect(text).toMatch(/(?:clean|empty|fresh|isolat).{0,80}(?:environment|env\b)|env\s+-i/iu);
      expect(text).toMatch(/(?:clean|empty|fresh|isolat).{0,80}(?:directory|cwd|project)/iu);
      expect(text).toMatch(/(?:no|without|not|disable|avoid).{0,100}(?:ambient|config)/iu);
      expect(text).toContain("Echo: export smoke");
    });

    it("limits echo evidence to transport/runtime rather than instruction obedience", () => {
      const text = prose(readme());
      expect(text).toMatch(/echo.{0,160}(?:transport|runtime)|(?:transport|runtime).{0,160}echo/iu);
      expect(text).toMatch(/(?:not|no|doesn't|cannot).{0,120}(?:instruction|obedien)|(?:instruction|obedien).{0,120}(?:not|cannot)/iu);
    });
  });

  it.each([
    ["legacy omissions", omitted.filter((entry) => !entry.item.startsWith("Per-tool"))],
    ["empty omissions", []],
    ["absent omissions", undefined]
  ] as const)("always explains omitted automation, channels and tool policy with %s", (_label, notCarried) => {
    const t = setup();
    writeFileSync(t.definition, JSON.stringify({ ...fixture(), notCarried }));
    expect(t.run()).toBe(0);
    const paragraphs = readFileSync(path.join(t.out, "README.md"), "utf8").split(/\n\s*\n/u)
      .map((text) => text.replace(/[`*]/gu, "").replace(/\s+/gu, " "));
    const omission = /(?:omitt|left out|not (?:carried|exported|activated|included|recreated)|do not (?:travel|carry)|does not (?:include|export|recreate))/iu;
    for (const topic of [/schedules?/iu, /triggers?/iu, /channels?/iu, /(?:tool.{0,30}(?:polic|Auto|Ask|Deny)|Auto\s*\/\s*Ask\s*\/\s*Deny)/iu]) {
      expect(paragraphs.some((paragraph) => topic.test(paragraph) && omission.test(paragraph)), `missing omission guidance for ${topic}`).toBe(true);
    }
  });

  it.each([undefined, "openai:example-model"])("documents echo independently of export-time environment (%s)", (modelId) => {
    const t = setup();
    const definition = fixture();
    Object.assign(definition.agent, modelId === undefined ? {} : { modelId });
    writeFileSync(t.definition, JSON.stringify(definition));
    const previous = process.env.OMEGA_EXPORT_MODEL;
    process.env.OMEGA_EXPORT_MODEL = "echo";
    try { t.run(); } finally { if (previous === undefined) delete process.env.OMEGA_EXPORT_MODEL; else process.env.OMEGA_EXPORT_MODEL = previous; }
    const readme = readFileSync(path.join(t.out, "README.md"), "utf8");
    expect(readme).toContain('"echo" stand-in model');
    expect(readme).toContain("only echoes input");
    expect(readme).toContain("must not be read as the agent's");
    expect(t.printed.join("\n")).toContain("omega dev");
    if (modelId !== undefined) expect(readFileSync(path.join(t.out, ".env.example"), "utf8")).toBe("OMEGA_EXPORT_MODEL=\nOPENAI_API_KEY=\n");
  });

  it("does not claim a fallback for an explicitly authored keyless echo model", () => {
    const t = setup(), definition = fixture();
    Object.assign(definition.agent, { modelId: "echo" });
    writeFileSync(t.definition, JSON.stringify(definition));
    t.run(["--json"]);
    expect(JSON.parse(t.printed[0]!).echoFallback).toBe(false);
    expect(readFileSync(path.join(t.out, "README.md"), "utf8")).not.toContain("until OMEGA_EXPORT_MODEL");
  });

  it.each([
    ["credential key", (d: ReturnType<typeof fixture>) => Object.assign(d.agent, { api_key: "obviously fake" })],
    ["unknown agent key", (d: ReturnType<typeof fixture>) => Object.assign(d.agent, { surprise: true })],
    ["unknown manifest key", (d: ReturnType<typeof fixture>) => Object.assign(d, { surprise: true })],
    ["schema", (d: ReturnType<typeof fixture>) => { d.schemaVersion = "unknown"; }],
    ["wrong type", (d: ReturnType<typeof fixture>) => Object.assign(d.agent, { responsibilities: "not a list" })],
    ["invalid example", (d: ReturnType<typeof fixture>) => Object.assign(d.agent, { examples: [{ prompt: "hello", response: 7 }] })],
    ["nested credential key", (d: ReturnType<typeof fixture>) => Object.assign(d.agent.examples[0]!, { password: "obviously fake" })],
    ["credential string", (d: ReturnType<typeof fixture>) => { d.agent.purpose = "api_key=obviously fake"; }],
    ["invalid unattended", (d: ReturnType<typeof fixture>) => Object.assign(d.agent, { unattended: "true" })],
    ["invalid workMode", (d: ReturnType<typeof fixture>) => { d.agent.workMode = "sometimes"; }],
    ["oversize name", (d: ReturnType<typeof fixture>) => { d.agent.name = "a".repeat(201); }],
    ["control character", (d: ReturnType<typeof fixture>) => { d.agent.role = "hello\u0001"; }],
    ["wrong notCarried type", (d: ReturnType<typeof fixture>) => Object.assign(d, { notCarried: "missing list" })],
    ["wrong exportedAt type", (d: ReturnType<typeof fixture>) => Object.assign(d, { exportedAt: 7 })]
  ])("refuses %s before creating output", (_label, mutate) => {
    const t = setup(), definition = fixture();
    mutate(definition);
    writeFileSync(t.definition, JSON.stringify(definition));
    expect(() => t.run()).toThrow();
    expect(readdirSync(t.root)).toEqual(["omega-agent.json"]);
    expect(t.printed).toEqual([]);
  });

  it("refuses malformed JSON, oversized inputs and missing own required keys", () => {
    for (const raw of ["{", " ".repeat(256 * 1024 + 1), JSON.stringify({ schemaVersion: "omega-workforce-agent/v1", agent: { role: "Writer", purpose: "Help", responsibilities: [], workMode: "on_demand" } })]) {
      const t = setup(); writeFileSync(t.definition, raw);
      expect(() => t.run()).toThrow();
      expect(readdirSync(t.root)).toEqual(["omega-agent.json"]);
    }
  });

  it("leaves non-empty directories, files and dangling symlinks untouched", () => {
    const t = setup(); mkdirSync(t.out); writeFileSync(path.join(t.out, "keep"), "unchanged");
    expect(() => t.run()).toThrow(); expect(readdirSync(t.out)).toEqual(["keep"]);
    expect(readFileSync(path.join(t.out, "keep"), "utf8")).toBe("unchanged");
    const f = setup(); writeFileSync(f.out, "unchanged"); expect(() => f.run()).toThrow();
    expect(readFileSync(f.out, "utf8")).toBe("unchanged");
    const s = setup(); symlinkSync(path.join(s.root, "absent"), s.out);
    expect(() => s.run()).toThrow(); expect(readdirSync(s.root).sort()).toEqual(["omega-agent.json", "project"]);
  });

  it("refuses both a symlinked output directory and a symlinked parent", () => {
    const t = setup(), target = path.join(t.root, "real"); mkdirSync(target); symlinkSync(target, t.out);
    expect(() => t.run()).toThrow();
    expect(() => exportCommand(["--definition", t.definition, "--out", path.join(t.out, "nested")])).toThrow();
    expect(readdirSync(target)).toEqual([]);
  });

  it("accepts an empty existing directory and never embeds credential values", () => {
    const t = setup(), definition = fixture(); mkdirSync(t.out);
    Object.assign(definition.agent, { modelId: "anthropic:example-model" });
    writeFileSync(t.definition, JSON.stringify(definition)); t.run();
    const env = readFileSync(path.join(t.out, ".env.example"), "utf8");
    expect(env).toBe("OMEGA_EXPORT_MODEL=\nANTHROPIC_API_KEY=\n");
    expect(env.trim().split("\n").every((line) => /^[A-Z_]+=$/u.test(line))).toBe(true);
    for (const name of files) expect(readFileSync(path.join(t.out, name), "utf8")).not.toMatch(/(?:sk|ghp)[-_][A-Za-z0-9]{16,}|Bearer\s+\S+/u);
  });

  it("has public help and rejects unknown/duplicate/missing flags without writes", () => {
    expect(publicHelpFamilies()).toContain("export");
    const printed: string[] = [];
    expect(exportCommand(["--help"], { print: (line) => printed.push(line) })).toBe(0);
    expect(printed.join("\n")).toContain("omega export --definition");
    const t = setup();
    for (const args of [[], ["--definition"], ["--unknown"], ["--definition", t.definition, "--out", t.out, "--out", t.out], ["--definition", t.definition, "--out", t.out, "--json", "--json"]]) expect(() => exportCommand(args)).toThrow();
    expect(readdirSync(t.root)).toEqual(["omega-agent.json"]);
  });

  it("runs the JSON smoke companion outside the checkout with no ambient config, TypeScript import or network", () => {
    const repository = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
    const t = setup();
    expect(path.relative(repository, t.root).startsWith(`..${path.sep}`)).toBe(true);
    const definition = fixture();
    Object.assign(definition.agent, { modelId: "openai:example-model" });
    writeFileSync(t.definition, JSON.stringify(definition));
    expect(t.run()).toBe(0);
    expect(readdirSync(t.out).sort()).toEqual(files);
    const spec = JSON.parse(readFileSync(path.join(t.out, "omega.smoke.agent.json"), "utf8"));
    expect(validateAgentSpec(spec).ok).toBe(true);
    expect(spec).toMatchObject({ model: "echo", tools: [], skills: [], instructions: flattenedInstructions });
    // A successful JSON run must not depend on Studio's TypeScript module or project-local dependencies.
    writeFileSync(path.join(t.out, "agent.ts"), 'throw new Error("smoke must not import agent.ts");\n');
    const home = path.join(t.root, "home"), temporary = path.join(t.root, "tmp");
    mkdirSync(home); mkdirSync(temporary);
    expect(readdirSync(home)).toEqual([]);
    // Test-only preload is a sibling of the generated project, never an exported artifact.
    const preload = path.join(t.root, "deny-network.cjs"), attempts = path.join(t.root, "network-attempts.txt");
    writeFileSync(attempts, "");
    writeFileSync(preload, `
const { appendFileSync } = require("node:fs");
const deny = (api) => () => {
  appendFileSync(${JSON.stringify(attempts)}, api + "\\n");
  process.exit(97); // Fail even if application code would catch a thrown network error.
};
globalThis.fetch = deny("fetch");
const net = require("node:net");
net.Socket.prototype.connect = deny("net.Socket.connect");
for (const name of ["connect", "createConnection"]) net[name] = deny("net." + name);
require("node:tls").connect = deny("tls.connect");
for (const module of ["http", "https"]) {
  for (const name of ["request", "get"]) require("node:" + module)[name] = deny(module + "." + name);
}
require("node:dgram").Socket.prototype.send = deny("dgram.send");
const dns = require("node:dns");
for (const name of ["lookup", "resolve", "resolve4", "resolve6"]) {
  dns[name] = deny("dns." + name);
  dns.promises[name] = deny("dns.promises." + name);
}
require("node:module").syncBuiltinESMExports();
`);
    // No inherited PATH, NODE_OPTIONS, credentials, OMEGA_EXPORT_MODEL or user config locations.
    // In particular there is no --backend override or --mcp attachment to mask the companion's model.
    const result = spawnSync(process.execPath, [
      "--require", preload, path.join(repository, "packages/cli/dist/index.js"),
      "run", "--spec", "omega.smoke.agent.json", "--input", "export smoke",
      "--no-learned-skills", "--no-route-policy", "--no-context-repair-policy"
    ], {
      cwd: t.out,
      env: {
        PATH: path.dirname(process.execPath), HOME: home, OMEGA_HOME: path.join(home, ".omega"),
        XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local/share"),
        XDG_CACHE_HOME: path.join(home, ".cache"), TMPDIR: temporary,
        OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1"
      },
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024
    });
    // spawnSync reaps the child, including on timeout; afterEach removes all temp files on any assertion failure.
    expect(readFileSync(attempts, "utf8"), result.stderr).toBe("");
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.signal, result.stderr).toBeNull();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("Echo: export smoke\n");
  }, 30_000);

  it("serves the exported entry keylessly through the built CLI", async () => {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const t = setup(path.join(root, "packages/cli"));
    const definition = fixture(); Object.assign(definition.agent, { name: "Helper", modelId: "openai:example-model" });
    writeFileSync(t.definition, JSON.stringify(definition));
    t.run();
    const reservation = createServer();
    await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
    const port = (reservation.address() as AddressInfo).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    const tokenFile = path.join(t.root, "serve-token"), home = path.join(t.root, "home"); mkdirSync(home);
    const child = spawn(process.execPath, [path.join(root, "packages/cli/dist/index.js"), "serve", "--project", t.out, "--host", "127.0.0.1", "--port", String(port), "--store", path.join(t.root, "runs.sqlite"), "--token-file", tokenFile, "--create-token-file"], {
      cwd: root, env: { PATH: process.env.PATH, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_OPTIONS: process.env.NODE_OPTIONS }, stdio: ["ignore", "pipe", "pipe"]
    });
    let logs = "";
    child.stdout.on("data", (chunk: Buffer) => { logs = (logs + chunk.toString()).slice(-32_768); });
    child.stderr.on("data", (chunk: Buffer) => { logs = (logs + chunk.toString()).slice(-32_768); });
    const exited = once(child, "exit"), url = `http://127.0.0.1:${port}`;
    try {
      let ready = false;
      for (let i = 0; i < 200 && child.exitCode === null; i++) {
        if ((await fetch(`${url}/health`).catch(() => undefined))?.status === 200) { ready = true; break; }
        await delay(100);
      }
      expect(ready, "exported project did not become healthy").toBe(true);
      expect((await fetch(`${url}/studio/v1/threads`)).status).toBe(401);
      // The served /studio/v1 API, called directly: create a thread on the exported entry, say Hello, read the chat.
      const token = readFileSync(tokenFile, "utf8").trim();
      const call = async (method: string, route: string, body?: unknown) => {
        const response = await fetch(`${url}${route}`, {
          method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
        expect(response.status, `${method} ${route}: ${logs}`).toBeLessThan(300);
        return await response.json() as Record<string, any>;
      };
      const thread = await call("POST", "/studio/v1/threads", { entryId: "helper" });
      const reply = await call("POST", `/studio/v1/threads/${encodeURIComponent(thread.id)}/chat/messages`, { message: "Hello" });
      const chat = await call("GET", `/studio/v1/threads/${encodeURIComponent(thread.id)}/chat`);
      const result = { status: reply.status, transcript: chat.transcript };
      expect(result.status).toBe("succeeded");
      expect(result.transcript.some((message: { role: string; text: string }) => message.role === "agent" && message.text.includes("Hello"))).toBe(true);
      expect(logs.includes(readFileSync(tokenFile, "utf8").trim())).toBe(false);
    } finally {
      child.kill("SIGTERM");
      const kill = globalThis.setTimeout(() => child.kill("SIGKILL"), 10_000);
      await exited; clearTimeout(kill);
    }
    expect(child.exitCode).toBe(0);
  }, 60_000);
});
