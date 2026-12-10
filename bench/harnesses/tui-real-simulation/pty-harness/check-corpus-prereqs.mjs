/**
 * Corpus prerequisite preflight — what each family needs, checked rather than documented.
 *
 * WHY THIS EXISTS. `RUN-PLAN-CORPUS-10K.md` names exactly one prerequisite: Docker. On 2026-08-21 a
 * live campaign lost four whole families to prerequisites nobody had written down:
 *
 *   terminal-bench   the corpus records were missing `materialSnapshotSha256`, and the spec
 *                    projection dropped it again after the corpus was repaired
 *   swe-bench        `conda create` was OOM-killed against an 8 GiB VM (exit 137)
 *   tau2-telecom     `ModuleNotFoundError: No module named 'tau2'` — the checkout's venv was empty
 *   webarena/        host playwright pinned chromium build 1223 while the cache held 1228, so every
 *   webvoyager/      `Browser: open` failed in 0.0s and the non-waivable capability gate failed the
 *   browsecomp       task before its answer was read
 *
 * Every one of those was reported as a per-task failure with a plausible-looking reason, and every
 * one was really a missing dependency. A campaign that runs for three hours and then reports 0/25 on
 * a family is worse than one that refuses to start: the first produces a number people quote.
 *
 * So this asks the questions BEFORE the campaign, and it asks them the way the drivers ask them.
 *
 *   node check-corpus-prereqs.mjs                 # human report
 *   node check-corpus-prereqs.mjs --json          # machine readable
 *   node check-corpus-prereqs.mjs --strict        # exit 1 if any REQUIRED prerequisite is missing
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../..");
const args = new Set(process.argv.slice(2));

const ok = (name, detail = "") => ({ name, ok: true, detail });
const bad = (name, detail, fix) => ({ name, ok: false, detail, fix });

function sh(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { encoding: "utf8", timeout: 120_000, ...opts });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim(), error: r.error };
}

/** Docker reachable AND able to run a container — `docker info` passes over a corrupt store. */
function checkDocker() {
  if (sh("docker", ["image", "ls"]).status !== 0) {
    return bad("docker", "`docker image ls` failed", "start colima (`colima start`), or repair the docker context");
  }
  const run = sh("docker", ["run", "--rm", "hello-world"]);
  if (run.status !== 0) return bad("docker run", run.out.slice(0, 160), "check the daemon can start containers");
  return ok("docker", "image ls + run both succeed");
}

/** VM headroom. SWE-bench's `conda create` is OOM-killed under ~8 GiB shared with other containers. */
function checkVmMemory() {
  const r = sh("colima", ["ssh", "--", "free", "-m"]);
  if (r.status !== 0) return ok("vm memory", "not a colima host — skipped");
  const line = r.out.split("\n").find((l) => /^Mem:/.test(l));
  const total = Number((line ?? "").split(/\s+/)[1] ?? 0);
  const available = Number((line ?? "").split(/\s+/)[6] ?? 0);
  if (total < 12_000) {
    return bad("vm memory", `${total} MiB total`, "colima stop && colima start --cpu 8 --memory 16 — SWE-bench conda needs headroom");
  }
  if (available < 3_000) {
    return bad("vm memory", `${available} MiB available of ${total}`, "reclaim leaked sandboxes: docker rm -f $(docker ps -q --filter name=omega-)");
  }
  return ok("vm memory", `${available} MiB available of ${total}`);
}

/**
 * THE ONE THAT COST 20 TASKS — and not where it first appeared to be.
 *
 * The agent's browser tool launches Playwright ON THE HOST, not inside the model sandbox. The
 * sandbox having no browser is true and irrelevant. What actually broke it: the installed
 * `playwright` package pins a specific chromium BUILD NUMBER, and the cached browsers were a
 * different build —
 *
 *     browserType.launch: Executable doesn't exist at …/chromium_headless_shell-1223/…
 *     (cache contained 1228)
 *
 * — so every `Browser: open` failed in 0.0s. An INSTANT failure, not a timeout, which is the
 * signature of a missing executable rather than a network problem. The capability gate then failed
 * the task before its answer was read, and webarena/webvoyager/browsecomp scored 0.
 *
 * So this check does what the failure demanded: it actually launches a browser and loads a page.
 * Asking "is a browser installed?" is what produced the wrong diagnosis the first time.
 */
function checkHostBrowser() {
  const probe = `
    const pw = await import(${JSON.stringify(resolve(REPO, "packages/browser-tools-provider/node_modules/playwright/index.mjs"))});
    const b = await pw.chromium.launch({ headless: true });
    const p = await b.newPage();
    await p.goto("about:blank");
    await b.close();
    console.log("BROWSER_OK");
  `;
  const r = sh(process.execPath, ["--input-type=module", "-e", probe]);
  if (!/BROWSER_OK/.test(r.out)) {
    const missing = /Executable doesn't exist at (\S+)/.exec(r.out);
    return bad(
      "host browser",
      missing ? `playwright cannot find ${missing[1]}` : r.out.split("\n")[0].slice(0, 140),
      "cd packages/browser-tools-provider && npx playwright install chromium — the package pins a build number and the cache must match it",
    );
  }
  return ok("host browser", "chromium launches and navigates");
}

/** tau2's bridge runs `uv run --no-sync`, so an unsynced venv fails with ModuleNotFoundError. */
function checkTau2() {
  const checkout = process.env.TUI_SIM_TAU2_CHECKOUT
    ?? process.env.TAU2_BENCH_CHECKOUT
    ?? resolve(REPO, "research/repos/tau2-bench");
  if (!existsSync(resolve(checkout, ".git"))) {
    return bad("tau2", `no checkout at ${checkout}`, "clone tau2-bench at the pinned commit");
  }
  const r = sh("uv", ["run", "--project", checkout, "--no-sync", "python", "-c", "import tau2; print(tau2.__file__)"],
    { cwd: checkout, env: { ...process.env, PYTHONNOUSERSITE: "1" } });
  if (r.status !== 0) {
    return bad("tau2", "`import tau2` fails", `uv sync --frozen  (in ${checkout}) — the bridge runs --no-sync and never installs it`);
  }
  return ok("tau2", "import succeeds");
}

/** BFCL needs both the dataset checkout and its own interpreter. */
function checkBfcl() {
  const checkout = process.env.TUI_SIM_BFCL_CHECKOUT;
  const python = process.env.TUI_SIM_BFCL_PYTHON;
  if (!checkout || !existsSync(checkout)) return bad("bfcl", "TUI_SIM_BFCL_CHECKOUT unset or missing", "point it at the gorilla berkeley-function-call-leaderboard checkout");
  if (!python || !existsSync(python)) return bad("bfcl", "TUI_SIM_BFCL_PYTHON unset or missing", "point it at the bfcl venv's python");
  return ok("bfcl", "checkout + interpreter present");
}

/** The corpus must carry the digests the terminal-bench driver requires. */
function checkTerminalBenchCorpus() {
  const corpus = process.env.TUI_SIM_CORPUS ?? resolve(REPO, ".omega/bench/tui-corpus-10k/corpus-10k.json");
  if (!existsSync(corpus)) return ok("terminal-bench corpus", "no corpus at the default path — skipped");
  let records;
  try {
    records = JSON.parse(execFileSync("cat", [corpus], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 }));
  } catch { return bad("terminal-bench corpus", "corpus unreadable", "check the path"); }
  const tb = records.filter((t) => String(t?.family ?? "").startsWith("terminal-bench"));
  if (tb.length === 0) return ok("terminal-bench corpus", "no terminal-bench records");
  const hex = /^[0-9a-f]{64}$/u;
  const good = tb.filter((t) => hex.test(String(t?.evaluator?.materialSnapshotSha256 ?? ""))
    && hex.test(String(t?.terminalBench?.materialSnapshotSha256 ?? ""))).length;
  if (good < tb.length) {
    return bad("terminal-bench corpus", `${good}/${tb.length} carry materialSnapshotSha256 on BOTH paths`,
      "rebuild the terminal-bench slice with the current builder; the driver reads task.terminalBench, the record also carries it under evaluator");
  }
  return ok("terminal-bench corpus", `${good}/${tb.length} carry the digests`);
}

/**
 * Terminal-Bench task images. Each task pins its own image; outside the release gate the driver may
 * now fetch a missing one, but a campaign that has to pull dozens of multi-GB images mid-run will
 * look like it has stalled. Report what is already local so the operator can pre-warm deliberately.
 */
function checkTerminalBenchImages() {
  const corpus = process.env.TUI_SIM_CORPUS ?? resolve(REPO, ".omega/bench/tui-corpus-10k/corpus-10k.json");
  if (!existsSync(corpus)) return ok("terminal-bench images", "no corpus at the default path — skipped");
  let records;
  try {
    records = JSON.parse(execFileSync("cat", [corpus], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 }));
  } catch { return ok("terminal-bench images", "corpus unreadable — skipped"); }
  const images = [...new Set(records
    .filter((t) => String(t?.family ?? "").startsWith("terminal-bench"))
    .map((t) => String(t?.terminalBench?.dockerImage ?? ""))
    .filter(Boolean))];
  if (images.length === 0) return ok("terminal-bench images", "no terminal-bench records");
  const local = new Set(sh("docker", ["images", "--format", "{{.Repository}}:{{.Tag}}"]).out.split("\n"));
  const present = images.filter((i) => local.has(i)).length;
  if (present === images.length) return ok("terminal-bench images", `${present}/${images.length} present locally`);
  return ok("terminal-bench images", `${present}/${images.length} present locally — the rest are fetched on demand (can be slow)`);
}

const checks = [checkDocker(), checkVmMemory(), checkHostBrowser(), checkTau2(), checkBfcl(), checkTerminalBenchCorpus(), checkTerminalBenchImages()];

if (args.has("--json")) {
  process.stdout.write(`${JSON.stringify({ protocol: "omega-corpus-prereqs/v1", checks }, null, 2)}\n`);
} else {
  for (const c of checks) {
    process.stdout.write(`${c.ok ? "ok  " : "MISS"}  ${c.name.padEnd(22)} ${c.detail}\n`);
    if (!c.ok && c.fix) process.stdout.write(`        fix: ${c.fix}\n`);
  }
  const missing = checks.filter((c) => !c.ok).length;
  process.stdout.write(`\n${checks.length - missing}/${checks.length} prerequisites satisfied\n`);
}

process.exit(args.has("--strict") && checks.some((c) => !c.ok) ? 1 : 0);
