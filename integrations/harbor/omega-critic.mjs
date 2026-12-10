import { existsSync } from 'node:fs';

// Harbor installs this adapter beside the harness dist; the source checkout uses the workspace build.
const deployed = new URL('./dist/index.js', import.meta.url);
const harness = await import(existsSync(deployed) ? deployed.href : '../../packages/agent-harness/dist/index.js');
export const { captureCriticSnapshot, criticChanges, criticSandbox, criticProfile, CRITIC_TOOLS, withCriticReview } = harness;
