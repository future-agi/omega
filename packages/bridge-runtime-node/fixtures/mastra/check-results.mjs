import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Stock rig's Vitest parser does not understand node:test. Check our own records.
const root = process.argv[2];
const records = {};
for (const arm of ['base', 'fix']) {
  records[arm] = JSON.parse(await readFile(join(root, `mastra-${arm}`, 'RESULT.json'), 'utf8'));
  assert.equal(records[arm].arm, arm);
  assert.equal(records[arm].offlineDenials, 0);
  assert.equal(records[arm].observed.length, 17);
  assert.equal(new Set(records[arm].observed.map(item => item.name)).size, 17);
}
assert.equal(records.base.status, 'EXPECTED_RED');
assert.deepEqual(records.base.counts, { PASS: 14, FAIL: 3, SKIP: 0 });
assert.deepEqual(records.base.observed.filter(item => item.status === 'FAIL').map(item => item.name).sort(), [
  'mastra consumer closure aborts native work before another model call',
  'mastra consumer closure detaches reader and cancels the provider',
  'mastra finite deadline aborts native work before another model call',
].sort());
assert.ok(records.base.childCases.every(item => item.status === 'PASSED'));
assert.equal(records.fix.status, 'PASSED');
assert.deepEqual(records.fix.counts, { PASS: 17, FAIL: 0, SKIP: 0 });
assert.ok(records.fix.childCases.every(item => item.status === 'PASSED'));
assert.deepEqual(records.base.observed.map(item => item.name).sort(), records.fix.observed.map(item => item.name).sort());
const result = { schema: 'mastra-node-pair/1', status: 'TEST_CASES_VERIFIED_LOG_REVIEW_PENDING',
  red: records.base.counts, candidate: records.fix.counts,
  classification: 'Send raw artifact paths/counts to security classifier before reading contents; do not infer acceptance from stock rig exit status',
  scope: records.fix.scope };
await writeFile(join(root, 'MASTRA-PAIR.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ status: result.status, red: result.red, candidate: result.candidate }));
