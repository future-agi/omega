// Narrow hook contract controls supplement, never replace, the real-provider browser suite.
// Import only pre-existing product exports so RED cannot fail on a candidate-only helper import.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionHost } from '../presets/actions.test-helpers.js';
import { useActionScope, useCompletionScope, useDisplayOwner } from './read-lifetime.js';

vi.mock('react', async (original) => (await import('../presets/actions.test-helpers.js')).hookReact(await original<typeof import('react')>()));
vi.mock('../connection/ConnectionProvider.js', () => ({ useConnection: () => context }));
type Project = { name: string; source: string; entries: number; loadErrors: number; found?: readonly string[] };
function freshConnection() {
  return { api: {}, epoch: 1, gate: { kind: 'ready' }, info: { project: {
    name: 'Fixture', source: 'manifest', entries: 1, loadErrors: 0, found: []
  } } as { project: Project } | undefined };
}
let context: { connection: ReturnType<typeof freshConnection>; epoch: number; gate: { kind: string } };
let entity: string, generation: number, enabled: boolean;
let latest: { owner: number; action: ReturnType<typeof useActionScope>; completion: ReturnType<typeof useCompletionScope> };
let host: ActionHost | undefined;
function Witness() {
  const owner = useDisplayOwner(entity);
  const action = useActionScope(enabled, generation);
  const completion = useCompletionScope(entity);
  latest = { owner, action, completion };
  return null;
}
function mount() { host = new ActionHost(() => <Witness />); return host; }
function render() { host!.render(); }
beforeEach(() => {
  const connection = freshConnection();
  context = { connection, epoch: connection.epoch, gate: connection.gate };
  entity = 'one'; generation = 1; enabled = true;
});
afterEach(() => host?.unmount());

describe('project ownership evidence is connection/API scoped, not mutable metadata', () => {
  it.each(['entries', 'loadErrors', 'found'] as const)('metadata %s preserves display and both current scopes before and after commit', (field) => {
    mount(); const before = latest;
    const project = context.connection.info!.project;
    context.connection.info = { project: field === 'found' ? { ...project, found: ['langgraph.json'] } : { ...project, [field]: 2 } };
    expect(before.action.current(), 'unchanged current-read authority').toBe(true);
    expect(before.completion.current(), 'posted result remains owned').toBe(true);
    render();
    expect(latest.owner === before.owner && latest.action === before.action && latest.completion === before.completion, 'no metadata-driven owner or lease replacement').toBe(true);
  });

  it.each(['name', 'source'] as const)('observed %s retarget retires current callbacks even before rerender and cannot resurrect on A-B-A', (field) => {
    mount(); const before = latest;
    const original = context.connection.info!.project;
    context.connection.info = { project: { ...original, [field]: field === 'name' ? 'Other' : 'workflow' } };
    expect(before.action.current(), 'old action refuses retarget immediately').toBe(false);
    expect(before.completion.current(), 'old completion refuses retarget immediately').toBe(false);
    render(); const other = latest;
    context.connection.info = { project: original }; render();
    expect(latest.owner !== before.owner && latest.owner !== other.owner, 'observed return gets a fresh display incarnation').toBe(true);
    expect(before.action.current() || before.completion.current(), 'matching public spelling does not revive a retired scope').toBe(false);
    expect(latest.action.current() && latest.completion.current(), 'fresh owner remains usable').toBe(true);
  });

  it.each(['api', 'connection', 'entity'] as const)('%s changes cannot retain display ownership just because project spelling matches', (boundary) => {
    mount(); const before = latest;
    if (boundary === 'api') context.connection.api = {};
    else if (boundary === 'connection') { const connection = freshConnection(); context = { connection, epoch: connection.epoch, gate: connection.gate }; }
    else entity = 'two';
    render();
    expect(latest.owner !== before.owner, 'actual owner changes replace display identity').toBe(true);
    expect(before.completion.current(), 'old outcome is retired').toBe(false);
    expect(latest.action.current() && latest.completion.current(), 'new owner is not disabled').toBe(true);
  });

  it('read incarnation and permission changes preserve display and completion, not old admission', () => {
    mount(); const before = latest;
    enabled = false; generation += 1; render();
    expect(latest.owner === before.owner && before.completion.current(), 'pending read does not abandon a dispatched outcome').toBe(true);
    expect(before.action.current() || latest.action.current(), 'unread cannot authorize another write').toBe(false);
    enabled = true; render();
    expect(before.action.current(), 'a later ready read cannot revive an old callback').toBe(false);
    expect(latest.action.current(), 'fresh read restores admission').toBe(true);
  });

  it('missing info is display retention only; gate and epoch still revoke both old leases', () => {
    mount(); const before = latest;
    const info = context.connection.info;
    context.connection.info = undefined; context.connection.gate = { kind: 'unreachable' }; context.gate = context.connection.gate;
    expect(before.action.current() || before.completion.current(), 'away has no authority').toBe(false);
    render(); expect(latest.owner === before.owner, 'same API retains display owner while away').toBe(true);
    context.connection.info = info; context.connection.epoch += 1; context.epoch = context.connection.epoch;
    context.connection.gate = { kind: 'ready' }; context.gate = context.connection.gate; render();
    expect(latest.owner === before.owner, 'read epoch is not a new display').toBe(true);
    expect(before.action.current() || before.completion.current(), 'recovery cannot revive old callbacks').toBe(false);
    expect(latest.action.current() && latest.completion.current(), 'new epoch admits fresh work').toBe(true);
  });

  it('API replacement with no info clears old ownership rather than inheriting its last project evidence', () => {
    mount(); const before = latest;
    context.connection.info = undefined; context.connection.api = {}; render();
    expect(latest.owner !== before.owner, 'missing metadata never bridges API owners').toBe(true);
    expect(before.action.current() || before.completion.current(), 'old API callbacks stay revoked').toBe(false);
  });

  it('unmount always retires the captured action and completion', () => {
    mount(); const before = latest; host!.unmount();
    expect(before.action.current() || before.completion.current(), 'unmounted scope is not reusable').toBe(false);
  });
});
