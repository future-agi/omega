import { ToolLoopAgent } from 'ai';
import { weatherAgent } from '../project/weather-agent.ts';

export const zAlias = weatherAgent;
export const aAgent = weatherAgent;
export const bDistinct = new ToolLoopAgent({ model: 'anthropic/claude-sonnet-5.5', tools: weatherAgent.tools });
export const duck = { version: 'agent-v1', constructor: { name: 'ToolLoopAgent' }, stream() { throw new Error('Not native'); } };
export const _private = new ToolLoopAgent({ model: 'anthropic/claude-sonnet-5.5' });
export const callable = () => 'Not an agent';
