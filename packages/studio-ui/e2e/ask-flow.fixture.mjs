// The ask-flow walk's app (ask-flow.e2e.test.ts copies it into a temp project as ask.mjs): two agents on one createOmega
// app, Trip Planner and Travel Desk, both answered by one scripted function model (deterministic, keyless, no network).
//
//   Trip Planner, on one request:
//     1. asks Travel Desk a quick question            -> Travel Desk takes QUICK_ANSWER_MS: answered (asked run 1)
//     2. asks Travel Desk a slow question             -> Travel Desk takes SLOW_ANSWER_MS, longer than askAgents.timeoutMs:
//                                                        the call returns timed_out, the ask stays open (asked run 2)
//     3. calls ask_agent_result for ask 2             -> collects the slow answer
//     4. replies with both answers
//
// Each model turn waits TURN_MS to stand in for model latency, so a page sees the run going. The fixture writes a
// marker file under <project>/.omega/ask-walk/ at each point the walk waits for (no timing guesswork in the test).
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agent, createOmega, InMemoryTraceSink, ASK_AGENT_TOOL_NAME, ASK_AGENT_RESULT_TOOL_NAME } from '@omega/core';
import { functionModel } from '@omega/core/testing';

const root = path.dirname(fileURLToPath(import.meta.url));
const marks = path.join(root, '.omega', 'ask-walk');
const mark = (name) => { mkdirSync(marks, { recursive: true }); writeFileSync(path.join(marks, name), String(Date.now())); };

export const TURN_MS = 1500;
export const QUICK_ANSWER_MS = 1500;
export const SLOW_ANSWER_MS = 8000;
export const ASK_TIMEOUT_MS = 3000;
export const QUICK_QUESTION = 'Which seat does Rowan Vale take on the Porto to Lisbon train?';
export const SLOW_QUESTION = "Find Rowan Vale's past Lisbon hotel stays.";
export const QUICK_ANSWER = 'An aisle seat on the 7:40 train from Porto to Lisbon.';
export const SLOW_ANSWER = 'Rowan Vale stayed 3 nights at Hotel Aurora, Tuesday 12 to Friday 15 May 2026.';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const textOf = (content) => typeof content === 'string' ? content : JSON.stringify(content);
const call = (id, name, args) => ({ content: '', toolCalls: [{ id, name, arguments: args }] });
const parse = (text) => { try { return JSON.parse(text); } catch { return {}; } };

/** The tool results after the last user message: this request's own calls only. */
function turns(request) {
  const lastUser = request.messages.findLastIndex((m) => m.role === 'user');
  return request.messages.slice(lastUser + 1).filter((m) => m.role === 'tool').map((m) => parse(textOf(m.content)));
}

const model = functionModel({
  id: 'ask-walk-scripted',
  respond: async (request) => {
    const said = request.messages.filter((m) => m.role === 'user').map((m) => textOf(m.content)).join('\n');
    if (request.agent.id === 'travel-desk') {
      if (said.includes(SLOW_QUESTION)) { mark('slow-ask-received'); await sleep(SLOW_ANSWER_MS); mark('slow-ask-answered'); return SLOW_ANSWER; }
      if (said.includes(QUICK_QUESTION)) { mark('quick-ask-received'); await sleep(QUICK_ANSWER_MS); mark('quick-ask-answered'); return QUICK_ANSWER; }
      await sleep(QUICK_ANSWER_MS);
      return 'Travel Desk here: ask me about seats, trains and hotels.';
    }
    if (request.agent.id !== 'trip-planner') return 'ok';
    await sleep(TURN_MS);
    const done = turns(request);
    switch (done.length) {
      case 0: mark('quick-ask-sent'); return call('ask-quick', ASK_AGENT_TOOL_NAME, { agent: 'travel-desk', request: QUICK_QUESTION });
      case 1: mark('slow-ask-sent'); return call('ask-slow', ASK_AGENT_TOOL_NAME, { agent: 'travel-desk', request: SLOW_QUESTION });
      case 2: {
        mark('collect-sent');
        return call('collect-slow', ASK_AGENT_RESULT_TOOL_NAME, { askId: String(done[1]?.askId ?? ''), timeoutMs: 20000 });
      }
      default: {
        mark('replied');
        const answers = done.map((d) => d.answer).filter((a) => typeof a === 'string');
        return ['Here is what Travel Desk told me (scripted reply, not model output):', ...answers.map((a) => `- ${a}`)].join('\n');
      }
    }
  }
});

export const tripPlanner = agent({ id: 'trip-planner', name: 'Trip Planner', description: 'Plans trips; asks Travel Desk for what it knows.',
  instructions: 'Plan trips. Ask Travel Desk for seats, trains and hotels.', model: model.id, memory: false });
export const travelDesk = agent({ id: 'travel-desk', name: 'Travel Desk', description: "Knows each traveller's seats, trains and past hotels.",
  instructions: 'Answer from your notes.', model: model.id, memory: false });
export const app = createOmega({ providers: [model], agents: [tripPlanner, travelDesk], trace: new InMemoryTraceSink(),
  askAgents: { timeoutMs: ASK_TIMEOUT_MS, maxPerRun: 4 } });
