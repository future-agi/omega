// Configured integration: deliberately not a runnable top-level quickstart.
// Adding this export and declaring omega.agents are separate project changes.
import type { Options } from '@anthropic-ai/claude-agent-sdk';
export const options: Options = {
  model: 'claude-opus-5-5', tools: [], systemPrompt: 'TS_CONFIGURED_SYSTEM_ONLY',
  permissionMode: 'dontAsk', settingSources: [], strictMcpConfig: true,
  includePartialMessages: false,
};
