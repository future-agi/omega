// Serve mode against a real local `omega serve` (loopback, a bearer token in a temporary file, no model key): the
// whole journey runs --live on the local stub (stub-model.ts) with every agent run created on the server by
// `omega runs create`. The runs must be in GET /studio/v1/runs, each on its version-tagged entry, and the
// journey's outcome must be the stub run's (the same answers graded). Also: the prompt versions of S1b, and the
// arguments of record.sh --console's Console walk (console-walk.ts; the walk itself needs a Console checkout).
// Needs a built CLI (pnpm --filter "@omega/cli..." build).
//
//   node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/demos/rsi-journey/serve.test.ts
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import { runDemo } from "./demo.ts";
import { OMEGA_BIN } from "./journey.ts";
import { entryIdOf, serveConfig, serveLine, titleOf, runNameOf, nameVersion } from "./serve-mode.ts";
import { manifest, runNames, writeServeProject } from "./serve-project.ts";
import { PROMPT_ID, promptVersionPlan } from "./serve-prompts.ts";
import { CORE_RUNS_PATH, SETTINGS_KEY, WALK_CONFIG, WALK_SPEC, consoleSettings, consoleWalkPlan, playwrightBrowsersPath, runPath, runRowName, walkRunIds } from "./console-walk.ts";
import { startStubModel } from "./stub-model.ts";

const scratch = mkdtempSync(join(tmpdir(), "omega-rsi-journey-serve-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A real `omega serve` of the journey's project on 127.0.0.1, port 0, a token file it creates. */
async function startServe(): Promise<{ url: string; tokenFile: string; child: ChildProcess; stop: () => Promise<void> }> {
  const project = writeServeProject(join(scratch, "serve-project"));
  const tokenFile = join(scratch, "serve", "token");
  const child = spawn(process.execPath, [OMEGA_BIN, "serve", "--project", project, "--host", "127.0.0.1", "--port", "0",
    "--store", join(scratch, "serve", "studio.sqlite"), "--token-file", tokenFile, "--create-token-file"], {
    env: { ...process.env, HOME: scratch, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`omega serve did not start: ${out}`)), 60_000);
    const check = setInterval(() => {
      const found = /^ {2}URL {5}(http:\/\/127\.0\.0\.1:\d+)/m.exec(out)?.[1];
      if (found !== undefined) {
        clearInterval(check);
        clearTimeout(timer);
        resolve(found);
      }
    }, 100);
    child.on("exit", (code) => {
      clearInterval(check);
      clearTimeout(timer);
      reject(new Error(`omega serve exited ${code}: ${out}`));
    });
  });
  const stop = async () => {
    if (child.exitCode !== null) return;
    const exited = new Promise((resolve) => child.on("exit", resolve));
    child.kill("SIGTERM");
    const killer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    await exited;
    clearTimeout(killer);
  };
  return { url, tokenFile, child, stop };
}

test("serve mode: the journey's runs are recorded on a real omega serve, each titled by its version and case", { timeout: 900_000 }, async () => {
  const serve = await startServe();
  const stub = await startStubModel({});
  const saved = { base: process.env.OMEGA_MODEL_BASE_URL, model: process.env.OMEGA_MODEL, key: process.env.OMEGA_MODEL_API_KEY };
  try {
    process.env.OMEGA_MODEL_BASE_URL = stub.baseUrl;
    process.env.OMEGA_MODEL = "stub-model";
    delete process.env.OMEGA_MODEL_API_KEY;
    const config = { server: serve.url, tokenFile: serve.tokenFile };
    const fixturePath = join(scratch, "serve-run.json");
    const run = await runDemo("live", { fixturePath, live: { wire: "chat-completions", model: "stub-model" }, print: () => {}, serve: config });
    for (const [index, report] of run.reports.entries()) assert.ok(report.ok, `step ${index + 1} passed: ${report.result} ${JSON.stringify(report.checks)}`);
    assert.equal(run.reports.length, 5);
    assert.ok(run.ok);
    // S2: the one line at the start, and what stays in this process.
    assert.equal(run.said[3], serveLine(serve.url));
    assert.ok(run.said[4]!.startsWith("serve mode: every agent run of the measurements and of step 5 is created with omega runs create; step 4's forging run stays in this process"));
    // The same answers graded as on the stub in-process (demo.test.ts's first test asserts the same outcomes).
    const data = (step: number) => run.reports[step - 1]!.data;
    assert.equal(data(1)["kbOutageRuns"], 2);
    // Step 3's generate run on the stub proposer: it selects generated-r2-c2 on the fit cases, and the held-out gate
    // blocks it (no held-out gain), so the agent keeps its instructions and step 3 measures no held-out run.
    assert.equal(data(3)["selected"], "generated-r2-c2");
    assert.equal((data(3)["promotion"] as { status: string }).status, "blocked");
    assert.deepEqual(data(3)["nowPassing"], []);
    assert.deepEqual((data(5)["deliberateRegression"] as { lost: string[] }).lost, ["h-closed-keep", "h-closed-where", "h-closed-days", "h-closed-now", "h-closed-back"]);
    assert.deepEqual(data(5)["promotedDiff"], [`+ instructions (appended): "${(data(5)["versions"] as { v1: { instructions: string }; v0: { instructions: string } }).v1.instructions.slice((data(5)["versions"] as { v0: { instructions: string } }).v0.instructions.length).trim()}"`]);
    assert.match(run.state.rollback ?? "", /^exact: v1 .* ends serving v1$/);

    // The runs are on the server: GET /studio/v1/runs lists every run the journey created, on its titled entry.
    const token = readFileSync(serve.tokenFile, "utf8").trim();
    const get = async (path: string) => {
      const response = await fetch(`${serve.url}${path}`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(response.status, 200, `${path}: HTTP ${response.status}`);
      return await response.json() as Record<string, unknown>;
    };
    const listed = await get("/studio/v1/runs?limit=1000") as { runs: { id: string; entryId: string | null; status: string }[]; total: number };
    const served = run.served ?? [];
    // One run per entry: each version, set and case the journey runs is run once (step 5's gate reuses a replay).
    // The step3 entries get a run only when step 3's gate promotes its instructions; on the stub it blocks them.
    const expected = manifest().entries.map((e) => e.id).filter((id) => !id.startsWith("step3."));
    assert.deepEqual(served.map((s) => s.entryId).sort(), expected.sort(), "one run on every entry of the project but step 3's");
    assert.equal(listed.total, served.length, "the server lists exactly the runs the journey created");
    const byId = new Map(listed.runs.map((r) => [r.id, r]));
    for (const s of served) {
      assert.equal(byId.get(s.runId)?.entryId, s.entryId, `run ${s.runId} is on ${s.entryId}`);
      assert.equal(byId.get(s.runId)?.status, "succeeded");
    }
    const entries = new Set(listed.runs.map((r) => r.entryId));
    for (const id of ["step1.held-out.change-email", "step1.fit.reset-password", "step2-candidate.held-out.proration",
      "step4.held-out.deadline-oct-29", "v0.held-out.h-closed-keep", "v1.held-out.h-closed-keep", "no-tools-candidate.held-out.proration",
      "regressing-candidate.held-out.h-closed-keep", "v0.day-1.p1-invoice", "v1.day-2.p2-chargeback"]) {
      assert.ok(entries.has(id), `a run on ${id}`);
    }
    // Each entry's label is the run's title, and a run's output is the answer the journey graded.
    const entry = await get("/studio/v1/entries/v1.held-out.h-closed-keep") as { label?: string; entry?: { label?: string } };
    assert.equal(entry.label ?? entry.entry?.label, "v1 · held-out · h-closed-keep");
    const one = served.find((s) => s.entryId === "v1.held-out.h-closed-keep")!;
    assert.equal(one.title, "v1 · held-out · h-closed-keep");
    const view = await get(`/studio/v1/runs/${encodeURIComponent(one.runId)}`) as { output: { content: { title: string; answer: string; tools: { name: string }[] } } };
    assert.equal(view.output.content.title, "v1 · held-out · h-closed-keep");
    assert.match(view.output.content.answer.toLowerCase(), /60 day/);

    // S1b: the versions' instructions are prompt versions on the same server, oldest first, labelled.
    const versions = await get(`/studio/v1/prompts/${encodeURIComponent(PROMPT_ID)}/versions?limit=50`) as { items: { version: number; label?: string; template: string; metadata?: { tools?: string[] } }[] };
    const labels = [...versions.items].sort((a, b) => a.version - b.version).map((v) => v.label);
    // Step 3 changed nothing on the stub (its gate blocked the generated instructions), so it adds no version.
    assert.deepEqual(labels, ["step1 agent", "step2 promoted", "step4 forged tool = v0", "v1 promoted"]);
    assert.ok(run.said.some((line) => line === `serve mode: ${served.length} runs recorded on ${serve.url}; 4 prompt versions pushed to prompt ${PROMPT_ID} ` +
      "(step1 agent, step2 promoted, step4 forged tool = v0, v1 promoted)"), run.said.slice(-3).join(" | "));
  } finally {
    await stub.close();
    await serve.stop();
    for (const [key, value] of [["OMEGA_MODEL_BASE_URL", saved.base], ["OMEGA_MODEL", saved.model], ["OMEGA_MODEL_API_KEY", saved.key]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("serve mode is opt-in and names what it misses", () => {
  assert.equal(serveConfig({}), undefined);
  assert.equal(serveConfig({ OMEGA_RUNS_SERVER: "http://127.0.0.1:1", OMEGA_RUNS_TOKEN_FILE: "/t" }), undefined, "the pair alone does not turn it on");
  assert.deepEqual(serveConfig({ OMEGA_JOURNEY_SERVE: "1" }), { missing: "OMEGA_RUNS_SERVER, OMEGA_RUNS_TOKEN_FILE" });
  assert.deepEqual(serveConfig({ OMEGA_JOURNEY_SERVE: "1", OMEGA_RUNS_SERVER: "http://127.0.0.1:9/", OMEGA_RUNS_TOKEN_FILE: "/t" }), { server: "http://127.0.0.1:9", tokenFile: "/t" });
});

test("every run name the journey makes is an entry of the serve project, and entry ids are valid", () => {
  const ids = manifest().entries.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, "no entry twice");
  for (const id of ids) assert.match(id, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
  assert.equal(entryIdOf(runNameOf("s1-baseline-heldout/change-email")), "step1.held-out.change-email");
  assert.equal(titleOf(runNameOf("s5-serve-day2/p2-chargeback")), "v1 · day-2 · p2-chargeback");
  nameVersion("1a2b3c4d", "v1");
  assert.equal(titleOf(runNameOf("s5-heldout-1a2b3c4d/h-closed-keep")), "v1 · held-out · h-closed-keep");
  assert.throws(() => runNameOf("s5-heldout-ffffffff/x"), /no version name/);
  assert.ok(runNames().every((n) => ids.includes(entryIdOf(n))));
});

test("the prompt versions: one per change, step 5's v0 named on the step-4 version", () => {
  const v = (step: number, instructions: string, tools: string[]) => ({ step, instructions, tools });
  const step5 = { ok: true, result: "", checks: {}, data: { versions: { v0: { instructions: "b", tools: ["k", "f", "d"] }, v1: { instructions: "b rule", tools: ["k", "f", "d"] } } } };
  const plan = promptVersionPlan([v(1, "a", ["k"]), v(2, "a", ["k", "f"]), v(3, "a", ["k", "f"]), v(4, "b", ["k", "f", "d"]), v(5, "b", ["k", "f", "d"])], step5);
  assert.deepEqual(plan.map((p) => p.label), ["step1 agent", "step2 promoted", "step4 forged tool = v0", "v1 promoted"]);
});

test("record.sh --console: the Console walk's commands and environment (the walk needs a Console checkout)", () => {
  const plan = consoleWalkPlan({ consoleRepo: "/w/omega-console", out: "/o", coreUrl: "http://127.0.0.1:4100", tokenFile: "/o/serve/token", port: 4173,
    operatorKeyFile: "/tmp/k/operator-key", v0RunId: "run_v0 1", v1RunId: "run_v1", browsersPath: "/h/.cache/ms-playwright" });
  assert.deepEqual(plan.install, { argv: ["pnpm", "--dir", "/w/omega-console/apps/console", "exec", "playwright", "install", "chromium"], env: { PLAYWRIGHT_BROWSERS_PATH: "/h/.cache/ms-playwright" } });
  assert.deepEqual(plan.build.argv, ["pnpm", "--dir", "/w/omega-console/apps/console", "build"]);
  assert.deepEqual(plan.preview.argv, ["pnpm", "--dir", "/w/omega-console/apps/console", "exec", "vite", "preview", "--host", "127.0.0.1", "--port", "4173", "--strictPort"]);
  for (const step of [plan.build, plan.preview]) {
    assert.deepEqual(step.env, { OMEGA_CORE_SERVER_URL: "http://127.0.0.1:4100", OMEGA_CORE_SERVER_TOKEN_FILE: "/o/serve/token", OMEGA_CORE_SERVER_OPERATOR_KEY_FILE: "/tmp/k/operator-key" });
  }
  assert.deepEqual(plan.walk.argv, ["pnpm", "--dir", "/w/omega-console/apps/console", "exec", "playwright", "test", "--config", "/w/omega-console/apps/console/.rsi-journey-walk/walk.config.mjs"]);
  assert.deepEqual(plan.walk.env, {
    PLAYWRIGHT_BROWSERS_PATH: "/h/.cache/ms-playwright",
    RSI_JOURNEY_CONSOLE_URL: "http://127.0.0.1:4173",
    RSI_JOURNEY_V0_RUN: "run_v0 1",
    RSI_JOURNEY_V1_RUN: "run_v1",
    RSI_JOURNEY_OPERATOR_KEY_FILE: "/tmp/k/operator-key",
    RSI_JOURNEY_AUTH_FIXTURE: "/w/omega-console/apps/console/e2e/account-auth-fixture.ts",
    RSI_JOURNEY_WALK_OUT: "/o/console-walk-results"
  });
  // (e) the page's side never gets the Core token or its file: only vite preview's proxy does.
  assert.ok(!Object.values(plan.walk.env).includes("/o/serve/token") && !Object.values(plan.walk.env).includes("http://127.0.0.1:4100"));
  assert.ok(!/OMEGA_CORE_SERVER_(URL|TOKEN)|OMEGA_RUNS_TOKEN|serve\/token/.test(WALK_SPEC), "the walk spec reads no Core token, token file or Core server variable");
  assert.equal(plan.walkDir, "/w/omega-console/apps/console/.rsi-journey-walk");
  assert.deepEqual(plan.video.argv.slice(-1), ["/o/console-walk.mp4"]);
});

test("record.sh --console: the Playwright browsers directory (PLAYWRIGHT_BROWSERS_PATH when writable, else $HOME/.cache/ms-playwright)", () => {
  const home = join(scratch, "browsers-home");
  const fallback = join(home, ".cache", "ms-playwright");
  // Writable: kept, and created when missing.
  const writable = join(scratch, "browsers-writable");
  mkdirSync(writable, { recursive: true });
  assert.deepEqual(playwrightBrowsersPath(writable, home), { path: writable, line: `playwright browsers: ${writable} (PLAYWRIGHT_BROWSERS_PATH)` });
  const missing = join(scratch, "browsers-missing", "ms-playwright");
  assert.equal(playwrightBrowsersPath(missing, home).path, missing);
  assert.ok(existsSync(missing));
  assert.ok(!existsSync(fallback), "a writable PLAYWRIGHT_BROWSERS_PATH creates no fallback directory");
  // Unset or empty: the fallback, created (mkdir -p).
  assert.deepEqual(playwrightBrowsersPath(undefined, home), { path: fallback, line: `playwright browsers: ${fallback} (PLAYWRIGHT_BROWSERS_PATH is unset)` });
  assert.ok(existsSync(fallback));
  assert.equal(playwrightBrowsersPath("", home).path, fallback);
  // A file, not a directory: the fallback.
  const file = join(scratch, "browsers-file");
  writeFileSync(file, "");
  assert.equal(playwrightBrowsersPath(file, home).path, fallback);
  assert.equal(playwrightBrowsersPath("0", home).path, "0");
  // Not writable (the rig's /opt/ms-playwright): the fallback, with the reason. Root writes anywhere, so this part needs a non-root user.
  if (process.getuid?.() === 0) return;
  const readOnly = join(scratch, "browsers-read-only");
  mkdirSync(readOnly, { recursive: true });
  chmodSync(readOnly, 0o555);
  try {
    assert.deepEqual(playwrightBrowsersPath(readOnly, home), { path: fallback, line: `playwright browsers: ${fallback} (PLAYWRIGHT_BROWSERS_PATH=${readOnly} is not writable)` });
    assert.equal(playwrightBrowsersPath(join(readOnly, "ms-playwright"), home).path, fallback, "a missing directory under a read-only parent");
    // record.sh reads it with console-walk.ts --browsers-path: the directory on stdout, the line on stderr.
    const walk = join(import.meta.dirname, "console-walk.ts");
    const freshHome = join(scratch, "browsers-home-2");
    const chosen = spawnSync(process.execPath, ["--import", "tsx", walk, "--browsers-path"],
      { encoding: "utf8", env: { ...process.env, HOME: freshHome, PLAYWRIGHT_BROWSERS_PATH: readOnly } });
    assert.equal(chosen.status, 0, chosen.stderr);
    assert.equal(chosen.stdout, `${join(freshHome, ".cache", "ms-playwright")}\n`);
    // The stderr line names both directories relative (W1c): under ~ (the child's HOME) and $TMPDIR, never absolute.
    assert.equal(chosen.stderr, `playwright browsers: ~/.cache/ms-playwright (PLAYWRIGHT_BROWSERS_PATH=$TMPDIR/${relative(tmpdir(), readOnly)} is not writable)\n`);
    assert.ok(existsSync(join(freshHome, ".cache", "ms-playwright")));
    const kept = spawnSync(process.execPath, ["--import", "tsx", walk, "--browsers-path"],
      { encoding: "utf8", env: { ...process.env, HOME: freshHome, PLAYWRIGHT_BROWSERS_PATH: writable } });
    assert.equal(kept.stdout, `${writable}\n`);
  } finally {
    chmodSync(readOnly, 0o755);
  }
});

test("record.sh --console: the walk's routes and urls (Core runs directly, runs by id)", () => {
  assert.equal(CORE_RUNS_PATH, "/console#/core-runs");
  assert.equal(runPath("run_01J9"), "/console#/core-runs/run_01J9");
  assert.equal(runPath("a/b c#d"), "/console#/core-runs/a%2Fb%20c%23d");
  assert.equal(runRowName("run_01J9"), "Open run run_01J9");
  assert.equal(new URL(runPath("run_01J9"), "http://127.0.0.1:4173").hash, "#/core-runs/run_01J9");
  // (a) no goto("/") (a redirect shim to /app); (b) no click on the "Operate" group label; (c) rows by run id, not by text.
  assert.ok(!/goto\(["']\/["']\)/.test(WALK_SPEC));
  assert.ok(!/operate/i.test(WALK_SPEC));
  assert.ok(!/getByText/.test(WALK_SPEC));
  assert.ok(WALK_SPEC.includes(`const CORE_RUNS = ${JSON.stringify(CORE_RUNS_PATH)};`));
  assert.ok(WALK_SPEC.includes(`page.goto(CORE_RUNS)`));
  assert.ok(WALK_SPEC.includes(`page.getByRole("row", { name: "Open run " + runId, exact: true })`));
  assert.ok(WALK_SPEC.includes(`page.goto(runPath(runId))`) && WALK_SPEC.includes(`page.goBack()`));
  // (d) the sign-in: the Console's fixture, else the same routes inline; the settings key carries the operator key.
  for (const part of ["installAuthenticatedConsoleFixture", `page.route("**/os"`, `page.route("**/auth/me"`, "<title>Omega OS Cockpit</title>", "<h1>OMEGA OS COCKPIT</h1>",
    `const SETTINGS_KEY = ${JSON.stringify(SETTINGS_KEY)};`, "page.addInitScript"]) {
    assert.ok(WALK_SPEC.includes(part), part);
  }
  // Both generated files parse as ES modules.
  for (const [name, text] of [["walk.spec.mjs", WALK_SPEC], ["walk.config.mjs", WALK_CONFIG]] as const) {
    const file = join(scratch, name);
    writeFileSync(file, text);
    const checked = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    assert.equal(checked.status, 0, `${name}: ${checked.stderr}`);
  }
});

test("record.sh --console: the page's Console settings and the runs the walk opens", () => {
  assert.equal(SETTINGS_KEY, "omega.console.settings");
  assert.deepEqual(consoleSettings({}, "op-key", "bearer", "http://127.0.0.1:4173"),
    { baseUrl: "", apiKey: "op-key", sessionToken: "bearer", sessionOrigin: "http://127.0.0.1:4173", refreshSeconds: 0 });
  // A fixture's own session and fields stay; the base URL, key, origin and refresh are the walk's.
  assert.deepEqual(consoleSettings({ sessionToken: "fixture-session", baseUrl: "http://elsewhere.invalid", apiKey: "other", theme: "dark" }, "op-key", "bearer", "http://127.0.0.1:4173"),
    { sessionToken: "fixture-session", baseUrl: "", apiKey: "op-key", sessionOrigin: "http://127.0.0.1:4173", refreshSeconds: 0, theme: "dark" });
  const r = (runId: string, entryId: string) => ({ runId, entryId, title: entryId });
  const served = [r("a", "step1.fit.f-1"), r("b", "v0.fit.f-1"), r("c", "v0.held-out.h-closed-keep"), r("d", "v1.fit.f-1"), r("e", "v1.held-out.h-closed-keep")];
  assert.deepEqual(walkRunIds(served), { v0: "c", v1: "e" });
  assert.deepEqual(walkRunIds(served.filter((s) => !s.entryId.includes("held-out"))), { v0: "b", v1: "d" });
  assert.deepEqual(walkRunIds([r("a", "step1.fit.f-1"), r("b", "v0.fit.f-1")]), { missing: "v1" });
  assert.deepEqual(walkRunIds([]), { missing: "v0 and v1" });
  // record.sh reads them with console-walk.ts --run-id.
  const runsFile = join(scratch, "served-runs.json");
  writeFileSync(runsFile, JSON.stringify(served));
  const walk = join(import.meta.dirname, "console-walk.ts");
  const id = (version: string, file = runsFile) => spawnSync(process.execPath, ["--import", "tsx", walk, "--run-id", version, file], { encoding: "utf8" });
  assert.deepEqual([id("v0").stdout, id("v1").stdout], ["c\n", "e\n"]);
  writeFileSync(join(scratch, "no-v1.json"), JSON.stringify(served.slice(0, 3)));
  const missing = id("v1", join(scratch, "no-v1.json"));
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /has no v1 run/);
});
