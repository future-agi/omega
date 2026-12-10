// Exercise an npm-style symlink, not `node <real entry>`. BASELINE_SOURCE reads the exact B2 CLI source.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { REPO_ROOT } from '../coordinates.mjs';
for (const name of ['code-worker-adapter', 'model-provider-adapter', 'realtime-adapter', 'robotics-adapter', 'workflow-runtime-adapter']) {
  test(`${name}: linked bin executes help, while an imported CLI stays inert`, async () => {
    const file = `packages/${name}/src/cli.ts`;
    const source = process.env.BASELINE_SOURCE ? execFileSync('git', ['show', `${process.env.BASELINE_SOURCE}:${file}`], { cwd: REPO_ROOT, encoding: 'utf8' }) : await readFile(path.join(REPO_ROOT, file), 'utf8');
    const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } }).outputText;
    const target = path.join(REPO_ROOT, 'packages', name, 'dist', `linked-bin-proof-${process.pid}.js`);
    const dir = await mkdtemp(path.join(tmpdir(), 'omega-bin-link-'));
    try {
      await writeFile(target, compiled); await chmod(target, 0o755);
      const link = path.join(dir, 'kit'); await symlink(target, link);
      const help = execFileSync(link, ['--help'], { encoding: 'utf8', timeout: 20_000 });
      assert.match(help, /Usage:/);
      const inert = execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(target)}); console.log('imported');`], { encoding: 'utf8', timeout: 20_000 });
      assert.equal(inert.trim(), 'imported');
    } finally { await rm(target, { force: true }); await rm(dir, { recursive: true, force: true }); }
  });
}
