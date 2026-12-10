import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const KIT = path.dirname(fileURLToPath(import.meta.url));

const FROZEN_SHA256 = {
  'preregistration.json': 'a5370b05c9041bdf03339b760c3c64ee3495cf5339a6c21950e932016140518a',
  'fixtures.json': '9f2408285cdc7076aec9ab6255f4c8a52a3666b655aed26448cae0bbdcd3ede3',
  'oracle.json': '45bf7c95ef2c59de911f12e0afe882d463f76227962822342283ef159830aa07',
  'results-schema.json': '59ea81f9a7a17fb54ab7e6f70f0014dd27ed527e16c54538d769e4fc13e5a7c2',
  'statistics.py': 'a5b7b5c81faf89f33fd26933474bf338723c0aa589c251647a1810321393e8b1',
  'analyze.py': '53b1a0b9483171846aed7c088bcea2b6873561a00be9df09162d70fba91ab508',
  'analyze-recovery.py': '0d9f81ed6aa375c341665cde004b55ddc89e5be6c29a1b1d4d728f9982f99e70',
  'analyze-overhead.py': '1dbeb5b74347bf28056fe09d7ca1d90ee9e1f7acacbf70cc4ab6f3fcdaa07f84',
  'analyze-promotion.py': '60f6ec894b4c45b9f08c02baf581ae7e5f395b322ddd89a570397c5a9aeec889',
  'restart-worker.mjs': '59db787e3fb69efc791c5ad858e482f6f5b9abd02819f68c9e3a4264010430b4',
  'recovery-oracle.mjs': 'd86f4ea749a67d3b6d89a3a7900f9108e79b3953e7794d488ea5f04d480201d2',
  'recovery-links.mjs': 'd2b43e0be4dcb54e920b2f4234b5bb4959a3ecfa8b3a51069b7557dc23e774d9',
};

const EXPECTED_SHARD_SHA256 = {
  S1: 'a8e2c9987e9774c0237ef54e710443a14faaa1ea1d2b0316b5a804eb0b177090',
  S2: '515645932f566963777dab4af170b512a53724b73d2af263ddf18cee88943f60',
  S3: 'd42ba26b30405c351486d0d55a71ae09f2e8b11fcb7ab9028880bd6b43a63624',
};

function sha256File(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

test('all 12 frozen preregistration/reducer/worker files remain byte-identical to kit007', () => {
  for (const [name, expected] of Object.entries(FROZEN_SHA256)) {
    const actual = sha256File(path.join(KIT, name));
    assert.equal(actual, expected, `frozen file drifted: ${name}`);
  }
});

test('arch03-shards module partitions all 50 blocks (800 rows) into S1/S2/S3 matching ARCH03-SHARD-PLAN digests', async () => {
  const mod = await import('./arch03-shards.mjs');
  const fixtures = JSON.parse(fs.readFileSync(path.join(KIT, 'fixtures.json'), 'utf8')).restart;
  const full = mod.buildFullRestartSchedule(fixtures);
  assert.equal(full.length, 800);

  const seen = new Set();
  const reconstructed = [];
  for (const shardId of ['S1', 'S2', 'S3']) {
    const sel = mod.selectRestartShard(fixtures, shardId);
    assert.equal(sel.shardId, shardId);
    const idHash = createHash('sha256')
      .update(sel.schedule.map((r) => r.id).join('\n') + '\n')
      .digest('hex');
    assert.equal(idHash, EXPECTED_SHARD_SHA256[shardId], `schedule digest mismatch for ${shardId}`);
    for (const row of sel.schedule) {
      assert.ok(!seen.has(row.id), `duplicate row id across shards: ${row.id}`);
      seen.add(row.id);
      reconstructed.push(row);
    }
  }

  assert.equal(reconstructed.length, 800);
  assert.deepEqual(reconstructed, full, 'union of S1+S2+S3 must preserve exact global order and arm positions');
});

test('arch03-shards rejects missing, unknown, duplicate, or out-of-range shard selectors', async () => {
  const mod = await import('./arch03-shards.mjs');
  const fixtures = JSON.parse(fs.readFileSync(path.join(KIT, 'fixtures.json'), 'utf8')).restart;
  for (const bad of [undefined, '', 'S0', 'S4', 'ALL', 'S1,S2', 's1']) {
    assert.throws(() => mod.selectRestartShard(fixtures, bad), /ARCH03_SHARD_REQUIRED|ARCH03_SHARD_INVALID/);
  }
});

test('stock-paths allows ARCH-03-S1/S2/S3 roots while still rejecting unsharded ARCH-03 and unknown jobs', async () => {
  const paths = await import('./stock-paths.mjs');
  for (const job of ['ARCH-SMOKE', 'ARCH-01', 'ARCH-02', 'ARCH-03-S1', 'ARCH-03-S2', 'ARCH-03-S3']) {
    const p = `${paths.BENCH_OUT}/attempt-008/${job}/arch-03`;
    assert.equal(paths.outputPath(p), path.resolve(p));
  }
  assert.throws(
    () => paths.outputPath(`${paths.BENCH_OUT}/attempt-008/ARCH-03/arch-03`),
    /OUTPUT_NOT_IN_COLLECTED_LANE_ROOT/,
  );
  assert.throws(
    () => paths.outputPath(`${paths.BENCH_OUT}/attempt-008/ARCH-03-S4/arch-03`),
    /OUTPUT_NOT_IN_COLLECTED_LANE_ROOT/,
  );
});

test('stock-provenance declares exact ARCH-03 shard timeouts (S1=6096, S2=6096, S3=5808) and refuses unsharded ARCH-03', async () => {
  const prov = await import('./stock-provenance.mjs');
  assert.equal(prov.TIMEOUTS['ARCH-03-S1'], 6096);
  assert.equal(prov.TIMEOUTS['ARCH-03-S2'], 6096);
  assert.equal(prov.TIMEOUTS['ARCH-03-S3'], 5808);
  assert.equal(Object.hasOwn(prov.TIMEOUTS, 'ARCH-03'), false);
});
