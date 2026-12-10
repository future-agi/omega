// The only stand-in is the provider HTTP boundary. No SDK/graph/tool monkeypatches.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

export const calculations = [
  { prompt: 'Please add 7 and 5.', name: 'add', input: { a: 7, b: 5 }, result: '12' },
  { prompt: 'Please multiply 6 and 7.', name: 'multiply', input: { a: 6, b: 7 }, result: '42' },
  { prompt: 'Please divide 20 by 4.', name: 'divide', input: { a: 20, b: 4 }, result: '5' },
];
export const recallPrompt = 'What was the previous result?';
export const rejectionPrompt = 'Please reject this request.';
export const noRecall = 'No previous result is present.';
export const text = content => typeof content === 'string' ? content :
  (Array.isArray(content) ? content.filter(block => block.type === 'text').map(block => block.text).join('') : '');
export const answer = calculation => `${calculation.name} result: ${calculation.result}`;

// This function sees ONLY this HTTP request. Audit and gate state never inform answers.
function decide(body) {
  assert.equal(body.model, 'claude-sonnet-4-6');
  assert.deepEqual(body.tools.map(tool => tool.name).sort(), ['add', 'divide', 'multiply']);
  for (const tool of body.tools) {
    assert.equal(tool.input_schema.type, 'object');
    assert.equal(tool.input_schema.properties.a.type, 'number');
    assert.equal(tool.input_schema.properties.b.type, 'number');
  }
  const last = body.messages.at(-1);
  assert.equal(last.role, 'user');
  const result = Array.isArray(last.content) && last.content.find(block => block.type === 'tool_result');
  if (result) {
    const uses = body.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
      .filter(block => block.type === 'tool_use' && block.id === result.tool_use_id);
    assert.equal(uses.length, 1);
    const use = uses[0];
    const calculation = calculations.find(item => item.name === use.name);
    assert.ok(calculation);
    assert.deepEqual(use.input, calculation.input);
    // Validate, but NEVER calculate or fabricate the tool's observation.
    const observed = text(result.content);
    assert.equal(observed, calculation.result);
    assert.notEqual(result.is_error, true);
    return { content: [{ type: 'text', text: `${use.name} result: ${observed}` }], stop: 'end_turn' };
  }
  const prompt = text(last.content);
  if (prompt === rejectionPrompt) return { reject: true };
  if (prompt === recallPrompt) {
    const prior = body.messages.slice(0, -1);
    const assistant = prior.at(-1);
    const user = prior.at(-2);
    const completed = user?.role === 'user' && assistant?.role === 'assistant' &&
      calculations.some(item => text(user.content) === item.prompt && text(assistant.content) === answer(item));
    return { content: [{ type: 'text', text: completed ? `Previous result: ${text(assistant.content)}` : noRecall }], stop: 'end_turn' };
  }
  const calculation = calculations.find(item => item.prompt === prompt);
  assert.ok(calculation, 'Unexpected model request');
  return {
    content: [{ type: 'tool_use', id: 'toolu_' + randomUUID().replaceAll('-', ''), name: calculation.name, input: calculation.input }],
    stop: 'tool_use',
  };
}

export async function openModel({ gated = false } = {}) {
  const audit = [], failures = [];
  const gate = { waiting: false, released: false, timedOut: false };
  let release, gateTimer;
  const emit = (response, event) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  const server = createServer(async (request, response) => {
    response.on('error', () => {});
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/messages');
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        assert.ok(size <= 1048576);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      // Headers, including the synthetic token, are never saved or emitted.
      audit.push(structuredClone(body));
      const selected = decide(body);
      if (selected.reject) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'fixture-provider-detail-must-not-escape' } }));
        return;
      }
      const message = {
        id: 'msg_' + randomUUID().replaceAll('-', ''), type: 'message', role: 'assistant',
        model: body.model, content: selected.content, stop_reason: selected.stop,
        stop_sequence: null, usage: { input_tokens: 20, output_tokens: 8 },
      };
      if (!body.stream) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(message));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      emit(response, { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 0 } } });
      const block = selected.content[0];
      if (block.type === 'tool_use') {
        emit(response, { type: 'content_block_start', index: 0, content_block: { ...block, input: {} } });
        emit(response, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
      } else {
        emit(response, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        const split = Math.max(1, Math.floor(block.text.length / 2));
        if (gated) gate.waiting = true;
        emit(response, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: block.text.slice(0, split) } });
        if (gated) {
          await new Promise((resolve, reject) => {
            release = resolve;
            gateTimer = setTimeout(() => { gate.timedOut = true; reject(new Error('Gate timeout')); }, 6000);
          });
          gate.waiting = false;
        }
        emit(response, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: block.text.slice(split) } });
      }
      emit(response, { type: 'content_block_stop', index: 0 });
      emit(response, { type: 'message_delta', delta: { stop_reason: selected.stop, stop_sequence: null }, usage: { output_tokens: 8 } });
      emit(response, { type: 'message_stop' });
      response.end();
    } catch {
      failures.push('model_boundary_failed');
      if (response.headersSent) response.destroy();
      else { response.writeHead(400, { 'content-type': 'application/json' }); response.end('{"type":"error","error":{"type":"invalid_request_error","message":"Fixture request rejected"}}'); }
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`, audit, failures, gate,
    releaseText() {
      assert.ok(gate.waiting && !gate.released && release, 'Text must reach the consumer before provider completion');
      gate.released = true;
      clearTimeout(gateTimer);
      release();
    },
    async close() {
      clearTimeout(gateTimer);
      release?.();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
