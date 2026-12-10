// Compare complete gate identities on the VM; export hashes/counts, not quoted source or credential-like prose.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
const [raw, output] = process.argv.slice(2);
const digest = (value) => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const summaries = {};
for (const gate of ['citations', 'budgets']) {
  const rows = {};
  for (const side of ['base', 'head']) {
    const data = JSON.parse(await readFile(path.join(raw, `${side}-${gate}.json`), 'utf8'));
    rows[side] = (data.violations ?? []).map((v) => ({
      file: v.file, check: v.check, code: v.code, line: v.line,
      identity: digest(JSON.stringify([v.file, v.check, v.code, v.key, v.message])),
    }));
  }
  const unmatched = [...rows.base];
  const headOnly = [];
  for (const row of rows.head) {
    const index = unmatched.findIndex((other) => other.identity === row.identity);
    if (index < 0) headOnly.push(row); else unmatched.splice(index, 1);
  }
  summaries[gate] = { baseline: rows.base.length, candidate: rows.head.length, headOnly, baselineOnly: unmatched, exactIdentityMatch: headOnly.length === 0 && unmatched.length === 0 };
}
await writeFile(output, JSON.stringify(summaries, null, 2));
console.log(JSON.stringify(summaries));
