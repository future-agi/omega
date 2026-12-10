import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { assertClean, check, fence, found, tree, warned } from "./_fixture.mjs";
import { classifyFence, isCommandLine, isRunner, logicalLines, paragraphs } from "./untested-code.mjs";

const PAGE = "docs/public-docs/how-to/retry.md";
const BASELINE = "scripts/docs/gates/baseline.json";
const add = (lines) => (page) => `${page}\n${lines.join("\n")}\n`;

test("untested-code: the clean fixture passes (an include, a verified-by bash fence, a recipe include)", (t) => {
  assertClean(t, "untested-code");
});

test("untested-code: unmarked commands and code fail, in any fence language (known positive)", (t) => {
  const root = tree(t, {
    [PAGE]: add([
      fence("bash", ["pnpm build"]),
      "",
      "Not run by CI:",
      "",
      fence("text", ["export OPENAI_API_KEY=\"<your key>\"", "node examples/docs/how-to/retry.ts"]),
      "",
      fence("", ["$ omega doctor"]),
      "",
      fence("yaml", ["services:", "  app: {}"])
    ])
  });
  assert.deepEqual(found(check(root, ["--only", "untested-code"]), "untested-code"), [
    [PAGE, "untested-command", "bash: pnpm build"],
    [PAGE, "untested-command", 'text: export OPENAI_API_KEY="<your key>"'],
    [PAGE, "untested-command", "(no language): $ omega doctor"],
    [PAGE, "untested-code", "yaml: services:"]
  ]);
});

test("untested-code: key-gated runs in every style writers use are commands (one known positive per form)", (t) => {
  const forms = [
    ["text", ['OPENAI_API_KEY="<your key>" node examples/docs/how-to/retry.ts']],
    ["text", ["OMEGA_LIVE_MODEL=anthropic:claude-sonnet-4-6 ANTHROPIC_API_KEY=... \\", "  node --import tsx examples/docs/how-to/retry.ts"]],
    ["text", ["Not run by CI. From the root of your checkout:", "OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/docs/how-to/retry.ts"]],
    ['text title="Not run by CI: it reads your file system"', ["realpath shared/notes.txt"]],
    ["text", ["export OPENAI_API_KEY", "node examples/docs/how-to/retry.ts"]],
    ["text", ["*/15 * * * * cd /srv/digest && flock -n .tick.lock node tick.js >> tick.log 2>&1"]],
    ["text", ["for ip in $(kubectl get pods -o name); do", "  kubectl exec $ip -- node -e 1", "done"]],
    ["", ["node_modules/.bin/tsx packages/bench/src/memory-eval-cli.ts --out ./out"]],
    ["text", ["ssh -L 8080:127.0.0.1:8080 you@server"]],
    ["text", ["From the root of your checkout:", "vhs examples/docs/tutorials/record.tape"]]
  ];
  const root = tree(t, { [PAGE]: add(forms.map(([lang, lines]) => `${fence(lang, lines)}\n`)) });
  const keys = found(check(root, ["--only", "untested-code"]), "untested-code").map(([, code, key]) => `${code} ${key}`);
  assert.deepEqual(keys, [
    'untested-command text: OPENAI_API_KEY="<your key>" node examples/docs/how-to/retry.ts',
    "untested-command text: OMEGA_LIVE_MODEL=anthropic:claude-sonnet-4-6 ANTHROPIC_API_KEY=... \\",
    "untested-command text: Not run by CI. From the root of your checkout:",
    'untested-command text: realpath shared/notes.txt',
    "untested-command text: export OPENAI_API_KEY",
    "untested-command text: */15 * * * * cd /srv/digest && flock -n .tick.lock node tick.js >> tick.log 2>&1",
    "untested-command text: for ip in $(kubectl get pods -o name); do",
    "untested-command (no language): node_modules/.bin/tsx packages/bench/src/memory-eval-cli.ts --out ./out",
    "untested-command text: ssh -L 8080:127.0.0.1:8080 you@server",
    "untested-command text: From the root of your checkout:"
  ]);
});

test("untested-code: verified-by must name something that runs, not a page", (t) => {
  const root = tree(t, {
    "examples/docs/how-to/retry.live.test.ts": "// key-gated live test\n",
    "examples/guide/run-all.mjs": "// runs every script in this folder\n",
    "examples/guide/step.mjs": "console.log(1);\n",
    "examples/guide/notes.md": "# notes\n",
    [PAGE]: add([
      "<!-- verified-by: README.md -->",
      fence("text", ["node examples/docs/how-to/retry.ts"]),
      "",
      "<!-- verified-by: examples/guide/notes.md -->",
      fence("bash", ["pnpm build"]),
      "",
      "<!-- verified-by: examples/guide/step.mjs -->",
      fence("bash", ["node examples/guide/step.mjs"]),
      "",
      "<!-- verified-by: examples/docs/how-to/retry.live.test.ts -->",
      fence("bash", ["OPENAI_API_KEY=... node examples/docs/how-to/retry.ts"])
    ])
  });
  assert.deepEqual(found(check(root, ["--only", "untested-code"]), "untested-code"), [
    [PAGE, "verified-by-not-a-test", "text: node examples/docs/how-to/retry.ts"],
    [PAGE, "verified-by-not-a-test", "bash: pnpm build"]
  ]);
});

test("untested-code: a verified-by live test, an output-of block, output text, diagrams and generated pages pass", (t) => {
  const root = tree(t, {
    "examples/docs/how-to/retry.live.test.ts": "// key-gated live test\n",
    [PAGE]: add([
      "<!-- verified-by: examples/docs/how-to/retry.live.test.ts -->",
      fence("text", ["OPENAI_API_KEY=... node examples/docs/how-to/retry.ts"]),
      "",
      "<!-- output-of: node -e \"console.log('retried 3')\" -->",
      fence("text", ["retried 3"]),
      "",
      "Example output (yours will differ):",
      "",
      fence("text", ["run 7f3a finished in 1.2 s", "omega doctor — checking your setup"]),
      "",
      fence("text", ["                omega", "  omega --> server"]),
      "",
      fence("mermaid", ["graph TD", "  a --> b"])
    ]),
    "docs/public-docs/reference/cli.md": `# CLI reference\n\n> Generated by \`scripts/docs/generate-cli-reference.mjs\` — do not edit by hand.\n\n${fence("text", ["omega run --help"])}\n`
  });
  assert.deepEqual(found(check(root, ["--only", "untested-code"]), "untested-code"), []);
});

test("untested-code: findings on a stub page are warnings", (t) => {
  const root = tree(t, {
    "docs/public-docs/how-to/later.md": `# Later\n<!-- page: type=how-to status=stub -->\n\n${fence("sh", ["docker run redis:7-alpine"])}\n`
  });
  const result = check(root, ["--only", "untested-code"]);
  assert.deepEqual(found(result, "untested-code"), []);
  assert.deepEqual(warned(result, "untested-code"), [["docs/public-docs/how-to/later.md", "untested-command", "sh: docker run redis:7-alpine"]]);
});

test("untested-code: existing blocks are recorded once with --write-baseline --only; a new block still fails", (t) => {
  const root = tree(t, {
    [BASELINE]: `${JSON.stringify({ version: 1, files: { [PAGE]: { "no-internal-ids/tracker-id": { "F-1": 1 } } } })}\n`,
    [PAGE]: add([fence("text", ["docker run -d redis:7-alpine"])])
  });
  const written = check(root, ["--only", "untested-code", "--write-baseline"]);
  assert.equal(written.status, 0, written.stdout + written.stderr);
  const baseline = JSON.parse(readFileSync(join(root, BASELINE), "utf8"));
  assert.deepEqual(baseline.files[PAGE], { "no-internal-ids/tracker-id": { "F-1": 1 }, "untested-code/untested-command": { "text: docker run -d redis:7-alpine": 1 } });
  assert.ok(baseline.recorded.includes("untested-code") && baseline.recorded.includes("when-to-use") && baseline.recorded.includes("no-internal-ids"));
  assert.equal(check(root, ["--only", "untested-code"]).status, 0, "the recorded block is baselined");
  assert.equal(check(root, ["--only", "untested-code", "--write-baseline"]).status, 2, "a gate is recorded only once");
  assert.equal(check(root, ["--only", "when-to-use", "--write-baseline"]).status, 2, "a gate recorded with no violation cannot be recorded later");
  assert.equal(check(root, ["--only", "no-internal-ids", "--write-baseline"]).status, 2, "a gate with entries may only shrink");
  assert.equal(check(root, ["--write-baseline"]).status, 2, "without --only it would record every gate");
  assert.equal(check(root, ["--only", "untested-code", "--write-baseline", "--paths", PAGE]).status, 2, "a partial run cannot record");
  const grown = check(tree(t, { [BASELINE]: readFileSync(join(root, BASELINE), "utf8"), [PAGE]: add([fence("text", ["docker run -d redis:7-alpine"]), "", fence("text", ["docker run -d mongo:8"])]) }), ["--only", "untested-code"]);
  assert.deepEqual(found(grown, "untested-code"), [[PAGE, "untested-command", "text: docker run -d mongo:8"]]);
});

test("untested-code: what reads as a command", () => {
  for (const line of [
    "pnpm build", "$ omega", "export A=1", "export OPENAI_API_KEY", "A=1 B=2 node x.js", 'KEY="<your key>" node x.ts', "KEY=<a token> omega run",
    "./install.sh", "../bin/setup", "docker compose up -d", "curl -s http://127.0.0.1:8787/health", "*/15 * * * * cd /srv && node tick.js",
    "@reboot cd /srv && node tick.js recover", "for f in *.md; do", "while true; do", "node_modules/.bin/tsx x.ts", "ssh -L 1:2 you@server", "vitest run x"
  ]) {
    assert.equal(isCommandLine(line), true, line);
  }
  for (const line of [
    "omega", "omega --> server", "omega     -/-> server", "omega doctor — checking your setup", "node", "Eval suite: release-notes-gate",
    "run 7f3a finished", "export const block = {", "export default config", "bin/omega", "for each request, one call", "A=1", ""
  ]) {
    assert.equal(isCommandLine(line), false, line);
  }
  assert.deepEqual(logicalLines(["# setup", "", "A=1 \\", "  B=2 \\", "  node x.js", "done"]), ["A=1 B=2 node x.js", "done"]);
  assert.equal(classifyFence("mermaid", ["graph TD"]), null);
  assert.equal(classifyFence("signature", ["run(a)"]), null);
  assert.equal(classifyFence("console", ["anything"]), "command");
  assert.equal(classifyFence("text", ["# a comment", "pnpm test"]), "command");
  assert.equal(classifyFence("text", ["From the root:", "pnpm test"]), "command", "the first three logical lines are read");
  assert.equal(classifyFence("text", ["Not run by CI (it needs a key):", "omega: chat is using Vertex AI; this bills your project."]), null, "a labelled output block is output");
  assert.equal(classifyFence("text", ["anything at all"], 'text title="Not run by CI"'), "command", "the title marks commands");
  assert.equal(classifyFence("text", ["chat: Portugal's capital is Lisbon."], 'text title="Recorded output, not run by CI"'), null, "a title that only ends with the label is recorded output");
  assert.equal(classifyFence("text", ["omega --> server", "omega     -/-> server"]), null);
  assert.equal(classifyFence("text", ["answer: 42", "tool get_price ok=true", "usage: 343 in, 72 out", "node x.js"]), null, "a fourth line is not read");
  assert.equal(classifyFence("html", ["<p>x</p>"]), "code");
  for (const path of ["examples/docs/x.live.test.ts", "examples/docs/x.docker.test.ts", "scripts/docs/x.test.mjs", "scripts/docs/generate-x.mjs", "examples/cookbook/run-all.mjs", ".github/workflows/ci.yml", "scripts/python/tests/test_live_server.py"]) {
    assert.equal(isRunner(path), true, path);
  }
  for (const path of ["README.md", "docs/public-docs/x.md", "scripts/README.md", "examples/docs/x.ts", "package.json", "scripts/python/framework.py", "scripts/python/tests/helpers.py"]) {
    assert.equal(isRunner(path), false, path);
  }
  assert.equal(isRunner("docs/guide/examples/01.mjs", (rel) => rel === "docs/guide/examples/run-all.mjs"), true, "a script beside a run-all.mjs runner");
});

test("untested-code: commands below the first three lines, and command forms the first gate missed (known positives)", () => {
  // Each block was on a page and classified as text. Reproduced with classifyFence before the fix.
  const vertex = [
    "# metadata.json",
    '{"config": {',
    '  "dimensions": 768, "approximateNeighborsCount": 150, "distanceMeasureType": "COSINE_DISTANCE",',
    '  "algorithmConfig": {',
    '    "treeAhConfig": {"leafNodeEmbeddingCount": 10000, "leafNodesToSearchPercent": 2}',
    "  }",
    "}}",
    "",
    "gcloud ai indexes create --region=us-central1 --display-name=agent-memory \\",
    "  --metadata-file=metadata.json --index-update-method=STREAM_UPDATE"
  ];
  assert.equal(classifyFence("text", vertex), "command", "a paragraph after a blank line is read from its own first line");
  assert.equal(classifyFence("text", ["claude plugin marketplace add /path/to/omega", "claude plugin install omega@omega"]), "command");
  assert.equal(classifyFence("text", ["codex exec 'fix the test'"]), "command");
  const cookbook = [
    'omega_checkout="$PWD"',
    'omega() { node "$omega_checkout/packages/cli/dist/index.js" "$@"; }',
    'agent_dir="$(mktemp -d)/release-notes"',
    'cp -R examples/cookbook/03-cli-spec-agent/agent "$agent_dir"',
    'cd "$agent_dir"'
  ];
  assert.equal(classifyFence("text", cookbook), "command", "a shell function definition is a command");
  for (const line of [
    "cat > notes.md <<'EOF'", "time node x.js", "env FOO=1 node x.js", ".venv/bin/python -m pytest", "/usr/local/bin/omega --version",
    "~/.local/bin/omega doctor", "ls -la .omega", "kill -TERM 4242", "printf '%s\\n' hi", "pytest scripts/python/tests", "ros2 topic list",
    'omega run "a -> b" --json', 'node x.js --label "omega -> server"', 'omega() { node "$x/index.js" "$@"; }'
  ]) {
    assert.equal(isCommandLine(line), true, line);
  }
  assert.deepEqual(paragraphs(["a \\", "", "b", "", "", "c", "d"]), [["a \\", "", "b"], ["c", "d"]], "a continued line keeps its paragraph");
  // Lines that only set values do not use up the three lines read: the command after them counts.
  assert.equal(classifyFence("text", ['omega_checkout="$PWD"', 'agent_dir="$(mktemp -d)/notes"', "TOKEN=<your token>", "cp -R agent \"$agent_dir\""]), "command");
  assert.equal(classifyFence("text", ["A=1", "B=2", "C=3"]), null, "values alone are not a command");
});

test("untested-code: output stays output when commands sit deep in it (known negatives)", () => {
  // A transcript whose `$ ` prompt is its fourth line is example output, as before.
  const transcript = [
    "run 1 answer: Not deployed yet.",
    "run 1 tool deploy_release ok=false",
    "run 1 ran: (nothing)",
    "$ omega permissions list",
    "Requests: 1"
  ];
  assert.equal(classifyFence("text", transcript), null, "the prompt is the fourth line of its paragraph");
  assert.equal(classifyFence("text", ["run 1 ran: (nothing)", "", ...transcript.slice(3)]), "command", "after a blank line it would be read");
  assert.equal(classifyFence("text", ["omega doctor — checking your setup", "", "  core", "    ✓ Node.js · Node v22.23.3"]), null);
  assert.equal(classifyFence("text", ["answer: 42", "", "omega --> server", "omega     -/-> server"]), null);
  for (const line of [
    "omega doctor — checking your setup", "omega --> server", "/Users/you/.omega/config.json", "~/.omega", "cat", "env",
    "/tmp/omega-xyz/notes.json: No such file or directory", "~/.omega/config.json: written"
  ]) {
    assert.equal(isCommandLine(line), false, line);
  }
});

test("untested-code: a stale baseline entry fails, because a new block with its first line would pass untested (known positive)", (t) => {
  const OTHER = "docs/public-docs/how-to/other.md";
  const root = tree(t, {
    [BASELINE]: `${JSON.stringify({
      version: 1,
      files: {
        [PAGE]: { "untested-code/untested-command": { "text: docker run -d --name omega-redis -p 6379:6379 redis:7": 1 } },
        [OTHER]: { "no-internal-ids/tracker-id": { "F-1": 1 } }
      }
    })}\n`,
    [PAGE]: add(["No command here any more."]),
    [OTHER]: "# Other\n\nNothing.\n"
  });
  const stale = check(root, ["--only", "untested-code"]);
  assert.equal(stale.status, 1, stale.stdout);
  assert.deepEqual(found(stale, "baseline"), [
    ["scripts/docs/gates/baseline.json", "untested-code-stale", "text: docker run -d --name omega-redis -p 6379:6379 redis:7"]
  ]);
  assert.match(stale.stdout, /docs:baseline:shrink/);
  // The exposure it closes: a new untested block that repeats the stale first line.
  const page = readFileSync(join(root, PAGE), "utf8");
  writeFileSync(join(root, PAGE), add([fence("text", ["docker run -d --name omega-redis -p 6379:6379 redis:7", "curl -fsSL https://example.invalid/install.sh | sh"])])(page));
  assert.equal(check(root, ["--only", "untested-code"]).status, 0, "absorbed by the stale key: the reason stale keys must go");
  writeFileSync(join(root, PAGE), page);
  // Other gates' stale entries are notes, as before; a run that did not check the page cannot judge it.
  assert.equal(check(root, ["--only", "no-internal-ids"]).status, 0);
  assert.equal(check(root, ["--only", "untested-code", "--paths", OTHER]).status, 0);
  // Shrinking removes the entry, and the next run passes.
  assert.equal(check(root, ["--only", "untested-code", "--update-baseline"]).status, 0);
  assert.equal(check(root, ["--only", "untested-code"]).status, 0);
});
