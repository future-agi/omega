import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const smokeSource = readFileSync(path.join(here, 'bundle-install-smoke.mjs'), 'utf8');

function extractPtyAdapter() {
  const match = smokeSource.match(/const ptyAdapter = String\.raw`([\s\S]*?)`;/);
  expect(match, 'bundle-install-smoke.mjs must define the python3 PTY adapter').toBeTruthy();
  return match[1];
}

it('smoke PTY adapter gives the child terminal a nonzero window size', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'omega-pty-winsize-'));
  try {
    const probe = path.join(dir, 'probe.mjs');
    writeFileSync(
      probe,
      "process.stdout.write(`SIZE ${process.stdout.rows}x${process.stdout.columns}\\n`);\n",
    );
    const result = spawnSync('python3', ['-c', extractPtyAdapter(), process.execPath, probe, dir], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 40_000,
    });
    expect(result.status, result.stderr).toBe(0);
    const { output } = JSON.parse(result.stdout);
    const size = /SIZE (\d+)x(\d+)/.exec(output);
    expect(size, `probe did not report a size: ${JSON.stringify(output)}`).toBeTruthy();
    expect(Number(size[1]) > 0 && Number(size[2]) > 0, `PTY window size is ${size[1]}x${size[2]}`).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
