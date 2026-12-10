import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOmegaAgent } from '__HARNESS_PUBLIC_EXPORT__';
import { functionModel } from '@omega/core/testing';
import { omegaAgentEntry } from '@omega/studio-adapter-omega-agents';
const root = path.dirname(fileURLToPath(import.meta.url));
const proof = path.join(root, '.omega', 'adapter-proof');
mkdirSync(proof, { recursive: true });
writeFileSync(path.join(proof, 'worker.pid'), String(process.pid));
const call = (id, name, args) => ({ id, name, arguments: args });

function entry(id, guarded) {
  return omegaAgentEntry({ id, name: guarded ? 'Guarded helper' : 'Observed helper', create: async () => {
    const provider = functionModel({ id: guarded ? 'guarded-scripted' : 'observed-scripted', stream: true, respond(request) {
      if (request.messages.some((m) => m.role === 'system' && JSON.stringify(m.content).includes('SPECIALIST_FIXTURE'))) return 'Child checked the evidence.';
      const lastUser = request.messages.findLastIndex((m) => m.role === 'user');
      const tools = request.messages.slice(lastUser + 1).filter((m) => m.role === 'tool');
      if (tools.length > 0) return `Reply to ${request.messages[lastUser].content}. Evidence checked.`;
      return { toolCalls: guarded ? [call('count-once', 'workspace_edit', { path: 'out/counter.txt', oldText: 'counter:', newText: 'counter:1' })]
        : [call('plan', 'omega_todo', { action: 'add', title: 'Check evidence' }), call('child', 'omega_delegate', { agent: 'reader', task: 'Check the evidence.' })] };
    } });
    const handle = await createOmegaAgent({ workspaceRoot: root, provider, durableApprovals: guarded,
      ...(!guarded ? { delegation: { subagents: [{ name: 'reader', description: 'Evidence reader', instructions: 'SPECIALIST_FIXTURE', tools: [] }] } } : {}) });
    return { ...handle, async *stream(input) {
      for await (const event of handle.stream(input)) {
        appendFileSync(path.join(proof, `${id}-raw.jsonl`), JSON.stringify(event) + '\n');
        yield event;
      }
    } };
  } });
}
export const helper = entry('helper', false);
export const guarded = entry('guarded', true);
