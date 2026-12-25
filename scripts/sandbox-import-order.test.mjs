import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';

// Each test starts a fresh process and CommonJS graph. TypeScript deliberately preserves
// the source location of require() declarations, unlike native ESM import hoisting.
const child = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require(process.argv[1]);
const root = process.argv[2];
const scenario = process.argv[3];
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'omega-import-order-'));
// The package entries a graph may import besides node: built-ins, matched exactly. Their sources are emitted and walked
// under the same rules as the rest of the graph, and a file in the scratch node_modules points the specifier at the
// emitted entry, so it loads in place like any other module. Both are here because @omega/core declares @omega/memory as
// a dependency. The guards entry: secret-redaction.ts (reached from spend-budget.ts through provider-secret-mask.ts) uses the
// @omega/memory secret scan, which the guards entry exports. The local-only entry, which imports only its rule and its sender: model-stream-stall.ts takes the rule for a
// local model server from it. The package root is not listed: it also exports the SQLite
// event store, which reads import.meta and cannot load as CommonJS.
const workspaceSources = {
  '@omega/memory/guards': 'packages/memory/src/guards/index.ts',
  '@omega/memory/local-only': 'packages/memory/src/local-only.ts',
};
const seen = new Set();
function emit(relative) {
  if (seen.has(relative)) return;
  seen.add(relative);
  const source = fs.readFileSync(path.join(root, relative), 'utf8');
  const { outputText, diagnostics } = ts.transpileModule(source, {
    fileName: relative, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
      esModuleInterop: true, verbatimModuleSyntax: false },
  });
  assert.equal(diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  const destination = path.join(scratch, relative.replace(/\.ts$/, '.js'));
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, outputText);
  const ast = ts.createSourceFile(destination, outputText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require'
      && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
      const spec = node.arguments[0].text;
      if (spec.startsWith('.')) emit(path.normalize(path.join(path.dirname(relative), spec.replace(/\.js$/, '.ts'))));
      else if (Object.hasOwn(workspaceSources, spec)) link(spec, workspaceSources[spec]);
      else assert.ok(spec.startsWith('node:'), 'Unexpected external dependency: ' + spec);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
}
function link(spec, relative) {
  emit(relative);
  const shim = path.join(scratch, 'node_modules', spec + '.js');
  fs.mkdirSync(path.dirname(shim), { recursive: true });
  fs.writeFileSync(shim, 'module.exports = require(' + JSON.stringify(path.join(scratch, relative.replace(/\.ts$/, '.js'))) + ');\n');
}
try {
  const entries = {
    exec: 'packages/core/src/harness-os/sandbox/exec.ts',
    request: 'packages/core/src/sandbox-request.ts',
    docker: 'packages/core/src/harness-os/sandbox-docker/run-args.ts',
    spend: 'packages/core/src/spend-budget.ts',
  };
  const entry = entries[scenario];
  assert.ok(entry, 'unknown scenario');
  emit(entry);
  // The importer is ALWAYS first: do not warm any of its imported modules.
  const loaded = require(path.join(scratch, entry.replace(/\.ts$/, '.js')));
  if (scenario === 'exec' || scenario === 'request') {
    const request = scenario === 'request' ? loaded : require(path.join(scratch, 'packages/core/src/sandbox-request.js'));
    if (scenario === 'exec') assert.equal(typeof loaded.spawnCapped, 'function');
    const copied = request.ownRunCommand({ command: 'echo', args: ['ok'] });
    assert.equal(copied.command, 'echo');
    assert.deepEqual(copied.args, ['ok']);
  } else if (scenario === 'docker') {
    assert.equal(typeof loaded.buildRunArgs, 'function');
  } else {
    const prices = loaded.OMEGA_KNOWN_MODEL_PRICES;
    assert.ok(Object.isFrozen(prices));
    assert.ok(Object.keys(prices).length > 0);
    const { VERTEX_REGION_PLACEHOLDER } = require(path.join(scratch, 'packages/core/src/model-list-prices.js'));
    assert.ok(!Object.keys(prices).some(id => id.endsWith('@' + VERTEX_REGION_PLACEHOLDER)));
  }
  console.log('fresh-graph ' + scenario + '-first CommonJS PASS');
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
`;

for (const scenario of ['exec', 'request', 'docker', 'spend']) {
  test(`${scenario} FIRST loads in a fresh import-in-place module graph`, () => {
    const root = process.cwd();
    const typescript = createRequire(path.join(root, 'package.json')).resolve('typescript');
    const result = spawnSync(process.execPath, ['-e', child, typescript, root, scenario], {
      cwd: root, encoding: 'utf8', timeout: 60_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fresh graph failed\n${result.stdout}\n${result.stderr}`);
    assert.ok(result.stdout.includes(`fresh-graph ${scenario}-first CommonJS PASS`));
  });
}
