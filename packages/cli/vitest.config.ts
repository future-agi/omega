import { configDefaults, defineConfig } from "vitest/config";
import { BaseSequencer, type Vitest } from "vitest/node";
import { withQuarantine } from "../../scripts/lib/test-quarantine.mjs";
import { withWorkspaceDist } from "../../scripts/lib/vitest-workspace-deps.mjs";

// Ink TUI and hub files that starve each other's input/render turns and runtime polling when they share the host with
// other workers. The package's own `test` script has always run them one at a time after the rest; the "serial" project
// below gives a plain `vitest run` the same order, so a full run neither hangs on them nor needs the script.
const SERIAL = [
  "src/chat/tui/App.test.tsx",
  "src/chat/tui/live-controller.test.ts",
  "src/chat/tui/live-controller-turns.test.ts",
  "src/chat/tui/live-controller-audit.test.ts",
  "src/chat/tui/live-controller-task-trees.test.ts",
  "src/chat/tui/live-controller-shutdown.test.ts",
  "src/chat/tui/live-controller-tools.test.ts",
  "src/chat/tui/components/ApiKeyOverlay.test.tsx",
  "src/chat/tui/components/ModelPicker.test.tsx",
  "src/chat/tui/components/CommandPalette.test.tsx",
  "src/hub/hub-check.test.ts"
];
// Files that take minutes each. CI gives them shards of their own (scripts/workspace-tests.mjs): behind other files, one of
// them could double its shard's time.
const LONG = [
  "src/chat/chat-model-retry.test.ts",
  "src/chat/approval-sanitize-r3-paint.test.tsx",
  "src/chat/unnamed-model.pty.test.ts",
  "src/chat/tui/App.trust-card-window.test.tsx",
  "src/chat/approval-sanitize-overlay.test.tsx",
  "src/chat/tui/fast-boot-crash-event.test.ts",
  "src/chat/approval-sanitize-r4-renderer.test.tsx",
  "src/startup-module-graph.process.test.ts",
  "src/chat/tui/components/ApprovalOverlay.test.tsx",
  "src/gateway/gateway-stop.process.test.ts"
];
// The longest, up to ten minutes each. OMEGA_TEST_CASES=<index>/<count> runs one part of each one's tests, and CI's shards
// are such parts; without it every test runs.
const CASES = [
  "src/chat/tui/components/TrustPrompt.test.tsx",
  "src/chat/tui/terminal-appearance.pty.test.ts",
  "src/consent-terminal.pty.test.ts",
  "src/chat/tui/components/approval-small-window.test.tsx"
];
// One test of it reads the help page of every family and takes most of its 600 s limit, so nothing runs beside it in CI.
const HELP = ["src/help-family-filter.test.ts"];
// The files that start Playwright's Chromium, which CI installs only for the shard that runs them.
const BROWSER = ["src/chat/browser-profile-clear.e2e.test.ts"];

// With --shard, vitest shards each project on its own and stops with an error when one has fewer files than there are
// shards, after the "cli" files have passed and before any SERIAL file has run. This lets a shard have no SERIAL file, so
// the shards together run every file once. vitest makes the sequencer only after it has found at least one file, so a
// filter that matches nothing still fails in every shard.
const sharded = process.argv.some((arg) => /^--shard(?:=|$)/.test(arg));
class ShardSequencer extends BaseSequencer {
  constructor(vitest: Vitest) {
    super(vitest);
    vitest.config.passWithNoTests = true;
  }
}

// Workspace dist loads with Node's loader except in the files that reach into it (scripts/lib/vitest-workspace-deps.mjs).
// memory-and-prompt-budget measures the process's RSS growth over 200 turns against a fixed budget, and Node's loader
// changes what that number counts, so it keeps Vitest's loader too.
const INLINE = ["src/chat/tui/memory-and-prompt-budget.test.ts"];

export default withWorkspaceDist(import.meta.url, withQuarantine(import.meta.url, defineConfig({
  test: {
    // Credentials in the shell must never opt a contributor run into live spending.
    // The separately selected vitest.live.config.ts keeps the live suite discoverable.
    exclude: [...configDefaults.exclude, "**/*.live.test.ts"],
    // Half the host's cores. The process-heavy files that starve under fan-out run in the serial project instead; a
    // fixed 2 workers made a full run of about 1500 files take about two hours.
    maxWorkers: "50%",
    ...(sharded ? { sequence: { sequencer: ShardSequencer } } : {}),
    minWorkers: 1,
    pool: "forks",
    // Keyless: core's setup removes the Future AGI variables before any test file loads, so no runtime
    // a test builds traces to the real platform with a developer's own keys.
    // The home-write guard (core's vitest.home-guard.ts) fails a test that writes Omega's state under the HOME it
    // started with.
    // The cli's own setup answers `omega init`'s pnpm probe with the pinned version, in-process only; a child process
    // asks the pnpm on its PATH, so WDB-008 puts a stub pnpm first there.
    setupFiles: ["../core/vitest.setup.ts", "../core/vitest.home-guard.ts", "./vitest.setup.ts"],
    // Each file is in one project. The package's scripts pick their files by project: vitest applies --exclude to no project.
    projects: [
      { extends: true, test: { name: "cli", exclude: [...configDefaults.exclude, "**/*.live.test.ts", "**/bin/**/*.test.mjs", ...SERIAL, ...LONG, ...CASES, ...HELP, ...BROWSER] } },
      { extends: true, test: { name: "cli-long", include: LONG } },
      { extends: true, test: { name: "cli-cases", include: CASES, setupFiles: process.env.OMEGA_TEST_CASES ? ["../../scripts/lib/vitest-test-cases-setup.mjs"] : [] } },
      { extends: true, test: { name: "cli-help", include: HELP } },
      { extends: true, test: { name: "cli-browser", include: BROWSER } },
      // Runs after the "cli" project, in one fork, one file at a time.
      { extends: true, test: { name: "cli-serial", include: SERIAL, poolOptions: { forks: { singleFork: true } }, sequence: { groupOrder: 1 } } }
    ]
  }
})), { inline: INLINE });
