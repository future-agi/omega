import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const option = (name) => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
const serverRoot = option("--server-root"), out = option("--out");
if (!serverRoot || !out || !path.isAbsolute(serverRoot) || !path.isAbsolute(out)) throw new Error("Absolute --server-root and --out are required.");
const cli = path.join(serverRoot, "packages/cli/dist/index.js");
const sample = path.join(serverRoot, "packages/studio-adapter-bridge/fixtures/pydantic-ai");
const artifacts = path.join(serverRoot, ".omega", "python-client-native");
mkdirSync(artifacts, { recursive: true });
const work = path.join(mkdtempSync(path.join(artifacts, "python-client-native-")), "sample");
const name = `python-client-${randomUUID().replaceAll("-", "").slice(0, 16)}`, port = "18167";
cpSync(sample, work, { recursive: true });
const env = { ...process.env, OMEGA_FI_TRACING: "off", OMEGA_NO_UPDATE_CHECK: "1" };
delete env.ANTHROPIC_API_KEY;
const sourceFiles = ["README.md", "agent.py", "server.py", "omega.studio.json"];
const digests = () => Object.fromEntries(sourceFiles.map((file) => [file, createHash("sha256").update(readFileSync(path.join(work, file))).digest("hex")]));
const before = digests();
const report = { tier: "served-framework-test-model", serverRoot, sample, work, name, model_keys_forwarded: false,
  checks: [], tool: { ok: false, attempted: false }, deploy: null, teardown: null, sourceDigests: before, unchanged: false, ok: false };
let token;
async function run(program, args, input, timeout = 20 * 60_000) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(program, args, { cwd: serverRoot, env, stdio: ["pipe", "pipe", "pipe"], timeout });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.stdin.on("error", (error) => { if (error.code !== "EPIPE") reject(error); });
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr, ms: performance.now() - started }));
    child.stdin.end(input);
  });
}
try {
  const deployed = await run(process.execPath, [cli, "deploy", "--project", work, "--local-docker", "--name", name, "--port", port, "--json", "--timeout", "600"]);
  report.deploy = { code: deployed.code, signal: deployed.signal, ms: deployed.ms };
  if (deployed.code !== 0) throw new Error(`Local deployment exited ${deployed.code}; no client acceptance was attempted.`);
  const details = JSON.parse(deployed.stdout);
  const url = details.url ?? `http://127.0.0.1:${port}`;
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(parsed.hostname) || parsed.port !== port || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error("Deployment did not return the expected loopback endpoint.");
  // Only this fresh test deployment's generated credential is read; it is never printed or pulled.
  const tokenFile = realpathSync(details.tokenFile ?? path.join(work, ".omega/deploy/local", name, "token"));
  const relative = path.relative(realpathSync(work), tokenFile);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Credential path escaped the fresh test deployment.");
  token = readFileSync(tokenFile, "utf8").trim();
  const pythonReport = `${out.replace(/\.json$/, "")}-python.json`;
  const python = fileURLToPath(new URL("./native_acceptance.py", import.meta.url));
  const result = await run("python3", ["-I", python, "--url", url, "--entry", "agent", "--report", pythonReport], JSON.stringify({ token }), 5 * 60_000);
  report.clientExit = result.code;
  report.clientSignal = result.signal;
  report.clientMs = result.ms;
  report.client = JSON.parse(readFileSync(pythonReport, "utf8"));
  report.checks = report.client.checks;
  report.tool = report.client.tool;
} catch (error) {
  report.error = token ? String(error).split(token).join("[redacted]") : "Native acceptance did not complete; no authentication material is included in this report.";
} finally {
  try {
    const result = await run(process.execPath, [cli, "deploy", "teardown", "--project", work, "--local-docker", "--name", name, "--yes"], undefined, 5 * 60_000);
    report.teardown = { code: result.code, signal: result.signal, ms: result.ms };
  } catch {
    report.teardown = { error: "Teardown could not be executed; no exit code was observed." };
  }
  try {
    report.sourceDigestsAfter = digests();
    report.unchanged = JSON.stringify(before) === JSON.stringify(report.sourceDigestsAfter);
  } catch {
    report.unchanged = false;
    report.sourceDigestError = "Fixture source digests could not be read after teardown.";
  }
}
const expectedChecks = ["C1", "C2", "C3", "C4", "C5", "C6"];
report.ok = !report.error && report.deploy?.code === 0 && report.clientExit === 0 && report.client?.ok === true
  && Array.isArray(report.checks) && report.checks.length === expectedChecks.length
  && report.checks.every((check, index) => check.id === expectedChecks[index] && check.ok === true)
  && report.tool?.ok === true && report.unchanged === true && report.teardown?.code === 0;
const text = JSON.stringify(report, null, 2);
if (token && text.includes(token)) throw new Error("Report contains authentication material.");
writeFileSync(out, text + "\n");
process.exitCode = report.ok ? 0 : 1;
