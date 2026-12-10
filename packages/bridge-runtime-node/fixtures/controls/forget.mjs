// Appended to the synthetic adapter by installation(), not a product adapter.
export function forget(agent, threadId, dataDir) {
  const planPath = join(process.cwd(), 'forget-plan.json');
  const plan = existsSync(planPath) ? JSON.parse(readFileSync(planPath, 'utf8')) : {};
  appendFileSync(join(process.cwd(), 'forget-calls.jsonl'), JSON.stringify({ name: agent.name, threadId, dataDir, existed: existsSync(dataDir) }) + '\n', { mode: 0o600 });
  if (plan.mode === 'throw') throw new Error('fixture-private-detail');
  if (plan.mode === 'nonthenable') return undefined;
  return (async () => {
    await gate(plan.release);
    if (plan.mode === 'reject' || plan.failName === agent.name) throw new Error('fixture-private-detail');
    if (plan.mode === 'nonvoid') return 7;
    if (plan.mutate === 'symlink') symlinkSync(plan.outside, join(dataDir, 'after-hook'));
    if (plan.mutate === 'dangling') symlinkSync(join(dataDir, 'missing'), join(dataDir, 'after-hook'));
    if (plan.mutate === 'permissions') chmodSync(dataDir, 0o755);
    if (plan.mutate === 'file-permissions') chmodSync(join(dataDir, 'state'), 0o644);
    if (plan.mutate === 'create') {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      mark(join(dataDir, 'created'), 'hook-state');
    }
  })();
}
