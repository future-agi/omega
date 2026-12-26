import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadFailure, readable, runFailure, tellFailure } from './load-failure.mjs';
import { ownEnvironment } from './project-environment.mjs';
import { discover, forgetThread, jsonValue, LangGraphSelectionError, loadAdapters, selectLangGraph, threadState, UnsafeThreadPath, validateFrame } from './registry.mjs';

const protocol = 'omega-bridge/1', port = Number(process.env.OMEGA_BRIDGE_PORT), token = process.env.OMEGA_BRIDGE_TOKEN;
if (process.env.OMEGA_BRIDGE_PROTOCOL !== protocol || !token || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid bridge controls');
mkdirSync(process.env.OMEGA_BRIDGE_DATA, { recursive: true, mode: 0o700 });
const dataRoot = realpathSync(process.env.OMEGA_BRIDGE_DATA), projectRoot = realpathSync(process.cwd());
const hash = value => createHash('sha256').update(value).digest(), authorization = hash('Bearer ' + token);
for (const name of Object.keys(process.env)) if (/^(FI_|OMEGA_|PYTHON|NODE_)/i.test(name)) delete process.env[name];
// The host says what this process may write of a failed run (tellFailure); a command that a person wrote has no such word.
const errors = /^--errors=(whole|short)$/.exec(process.argv.at(-1) ?? '')?.[1];
if (errors !== undefined) process.argv.pop();
const errorOutput = process.stderr.write.bind(process.stderr);
const target = process.argv[2], langgraph = target === '--langgraph', explicit = target !== undefined && !langgraph;
const fallback = { id: explicit ? 'agent' : 'discovery-error', label: explicit ? 'Agent' : 'Adapter discovery failed', framework: null, state: 'replay', streams: [], interrupts: false, requiredEnv: [] };
const typescriptErrors = {
  typescript_invalid: { code: 'module_failed', message: 'A TypeScript module of the graph does not compile.', hint: 'Fix the syntax error it reports when you run tsc --noEmit, then restart.' },
  typescript_unavailable: { code: 'module_failed', message: 'This Omega installation cannot compile the TypeScript graph: the esbuild package is missing.', hint: 'Build to .js/.mjs and point langgraph.json at the built file, or reinstall Omega.' }
};
let catalog;
try {
  if (langgraph) {
    const [id, module, exported] = process.argv.slice(3);
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) throw new Error('Invalid graph id');
    fallback.id = id;
    fallback.label = 'LangGraph selection';
    if (process.argv.length !== 6) throw new Error('Invalid graph selection');
    catalog = await selectLangGraph(projectRoot, id, module, exported);
  } else if (explicit) {
    const split = target.lastIndexOf(':'), file = path.resolve(projectRoot, target.slice(0, split));
    const relative = path.relative(projectRoot, file);
    if (split <= 0 || !relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || realpathSync(file) !== file) throw new Error('Invalid target');
    const module = await import(pathToFileURL(file).href), agent = module[target.slice(split + 1)];
    if (typeof agent !== 'function') throw new Error('Invalid callable');
    catalog = new Map([['agent', { entry: fallback, adapter: null, agent }]]);
  } else catalog = await discover(projectRoot, await loadAdapters());
} catch (error) {
  const code = langgraph ? error instanceof LangGraphSelectionError && ['export_not_found', 'kind_mismatch'].includes(error.message) ? error.message : 'module_failed'
    : explicit ? 'module_failed' : 'discovery_failed';
  const typescript = langgraph && error instanceof LangGraphSelectionError ? typescriptErrors[error.message] : undefined;
  const failed = langgraph || explicit ? undefined : loadFailure(error, projectRoot);
  if (failed?.name !== undefined) Object.assign(fallback, { requiredEnv: [failed.name], ownEnv: ownEnvironment() });
  fallback.loadError = failed?.loadError ?? typescript ?? { code, message: langgraph ? 'LangGraph selection failed' : explicit ? 'Callable import failed' : 'Adapter discovery failed', hint: null };
  catalog = new Map([[fallback.id, { entry: fallback, adapter: null, agent: null }]]);
}
const active = new Map(), forgetting = new Set();
function cancel(record) {
  if (record.intent || record.phase !== 'active') return;
  record.intent = true;
  record.controller.abort(new DOMException('Run cancelled', 'AbortError'));
}
const fields = ['runId', 'entryId', 'threadId', 'input', 'previous', 'history', 'resume', 'traceparent', 'contentLane'];
function valid(body) {
  return body !== null && typeof body === 'object' && !Array.isArray(body) && fields.every(key => Object.hasOwn(body, key))
    && typeof body.runId === 'string' && body.runId.length > 0 && body.runId.isWellFormed() && catalog.has(body.entryId)
    && (body.threadId === null || typeof body.threadId === 'string' && body.threadId.isWellFormed())
    && typeof body.traceparent === 'string' && typeof body.contentLane === 'boolean'
    && (body.resume === null || catalog.get(body.entryId).entry.interrupts)
    && Array.isArray(body.history) && body.history.every(turn => turn !== null && typeof turn === 'object' && ['user', 'assistant'].includes(turn.role) && Object.hasOwn(turn, 'content'));
}
async function execute(body, response, record) {
  const selected = catalog.get(body.entryId), closed = new AbortController();
  record.close = () => {
    cancel(record);
    closed.abort();
  };
  response.once('close', record.close);
  response.once('error', record.close);
  if (response.destroyed) record.close();
  const control = Object.freeze({ signal: record.controller.signal });
  const failure = (code = explicit ? 'callable_failed' : 'adapter_failed') => ({ kind: 'error', payload: { message: 'Agent execution failed', code } });
  const emit = async ({ kind, payload }, finishing = false) => {
    if (response.destroyed) throw new Error('Connection closed');
    const signal = finishing ? closed.signal : AbortSignal.any([closed.signal, control.signal]);
    if (!response.write(`event: ${kind}\ndata: ${JSON.stringify(payload)}\n\n`)) await once(response, 'drain', { signal });
  };
  /** The end of a run that failed, with its place in the project; the frame is runFailure's. */
  const told = frame => {
    const { message, log } = tellFailure(frame, { root: projectRoot, entry: body.entryId, errors, contentLane: body.contentLane });
    if (log !== undefined) try { errorOutput(log); } catch { /* a closed output changes no run */ }
    return { kind: 'error', payload: { message, code: frame.code } };
  };
  let stream, terminal, done = false;
  try {
    if (record.intent) throw control.signal.reason;
    if (selected.entry.loadError) terminal = failure(selected.entry.loadError.code);
    else if (explicit) {
      const output = jsonValue(await selected.agent(body, control));
      if (!record.intent) terminal = { kind: 'final', payload: { output: JSON.parse(JSON.stringify(output)) } };
    }
    else {
      stream = selected.adapter.run(selected.agent, body.input, threadState(body, dataRoot), control);
      if (stream && typeof stream.then === 'function') { Promise.resolve(stream).catch(() => {}); throw new Error('Invalid stream'); }
      if (!stream || typeof stream[Symbol.asyncIterator] !== 'function' || typeof stream.next !== 'function') throw new Error('Invalid stream');
      for (;;) {
        if (record.intent) break;
        const step = await stream.next();
        done = Boolean(step.done);
        if (done) break;
        const frame = validateFrame(step.value);
        if (['final', 'interrupt', 'error'].includes(frame.kind) && (!record.intent || frame.kind === 'error')) {
          terminal = JSON.parse(JSON.stringify(frame.kind === 'error' && !record.intent ? told(step.value) : frame));
          break;
        }
        if (record.intent) break;
        if (frame.kind !== 'message' || body.contentLane) await emit(frame);
      }
      if (!terminal && !record.intent) throw new Error('Missing terminal');
    }
  } catch (error) {
    const reason = control.signal.reason;
    if (!record.intent) terminal = readable(() => told(runFailure(error, explicit ? 'callable_failed' : 'adapter_failed'))) ?? failure();
    else if (!(error === reason || error?.name === 'AbortError' && error.cause === reason)) terminal = failure();
  }
  finally {
    record.phase = 'closing';
    try {
      if (stream && !done && typeof stream.return !== 'function') throw new Error('Missing iterator cleanup');
      if (stream && typeof stream.return === 'function') {
        const result = await stream.return();
        if (!result || result.done !== true) throw new Error('Incomplete iterator cleanup');
      }
    } catch { terminal = failure(); }
  }
  terminal ??= record.intent ? { kind: 'cancelled', payload: {} } : failure();
  if (!response.destroyed) { await emit(terminal, true); response.end(); }
}
const server = createServer(async (request, response) => {
  response.on('error', () => {});
  const reply = (status, body) => { request.resume(); response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
  let record;
  try {
    if (!timingSafeEqual(hash(request.headers.authorization ?? ''), authorization)) return reply(401, { error: 'Unauthorized' });
    const route = Object.hasOwn(request, 'url') ? request.url : undefined, method = request.method;
    if (method === 'GET' && route === '/omega-bridge/v1/health') return reply(200, { ready: true });
    if (method === 'GET' && route === '/omega-bridge/v1/describe') return reply(200, { protocol, agent: { language: 'node', version: process.versions.node }, entries: [...catalog.values()].map(item => item.entry) });
    const cancelling = method === 'POST' && /^\/omega-bridge\/v1\/runs\/([^/]+)\/cancel$/.exec(route);
    const deleting = method === 'DELETE' && /^\/omega-bridge\/v1\/threads\/([^/]*)$/.exec(route);
    if (cancelling || deleting) {
      let id;
      try { id = decodeURIComponent((cancelling || deleting)[1]); }
      catch { return reply(400, { error: 'Invalid control identifier' }); }
      if (cancelling) {
        const current = active.get(id);
        if (!current) return reply(404, { error: 'run_not_active' });
        if (!current.intent && current.phase !== 'active') return reply(409, { error: 'run_finishing' });
        cancel(current);
        return reply(202, { status: 'requested' });
      }
      if (forgetting.has(id) || [...active.values()].some(item => item.threadId === id)) return reply(409, { error: 'thread_busy' });
      if ([...catalog.values()].some(item => item.entry.loadError)) return reply(503, { error: 'adapter_unavailable' });
      forgetting.add(id);
      try {
        for (const selected of catalog.values()) await forgetThread(selected, id, dataRoot);
        return reply(200, { status: 'forgotten' });
      } catch (error) {
        return error instanceof UnsafeThreadPath
          ? reply(409, { error: 'unsafe_thread_path' })
          : reply(500, { error: 'thread_forget_failed' });
      } finally { forgetting.delete(id); }
    }
    if (method !== 'POST' || route !== '/omega-bridge/v1/runs') return reply(404, { error: 'Not found' });
    let body;
    try {
      if (Number(request.headers['content-length'] ?? 0) > 1048576) throw new Error('Request too large');
      const chunks = []; let bytes = 0;
      for await (const chunk of request) { bytes += chunk.length; if (bytes > 1048576) throw new Error('Request too large'); chunks.push(chunk); }
      body = jsonValue(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
      if (!valid(body)) throw new Error('Invalid request');
    } catch { return reply(400, { error: 'Invalid run request' }); }
    if (active.has(body.runId)) return reply(409, { error: 'run_active' });
    if (forgetting.has(body.threadId)) return reply(409, { error: 'thread_busy' });
    // Selected LangGraph graphs load and commit a single snapshot per thread.
    if (langgraph && body.threadId !== null && [...active.values()].some(run => run.threadId === body.threadId)) {
      return reply(409, { error: 'thread_busy', message: 'A run is active on this thread. Retry after it ends or use a different thread.' });
    }
    record = { runId: body.runId, entryId: body.entryId, threadId: body.threadId, controller: new AbortController(), intent: false, phase: 'active' };
    active.set(body.runId, record);
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    response.flushHeaders();
    await execute(body, response, record);
  } catch {
    if (!response.headersSent) reply(500, { error: 'Bridge request failed' });
    else response.destroy();
  } finally {
    if (record?.close) response.off('close', record.close);
    if (record?.close) response.off('error', record.close);
    if (record && active.get(record.runId) === record) active.delete(record.runId);
  }
});
server.listen(port, '127.0.0.1');
