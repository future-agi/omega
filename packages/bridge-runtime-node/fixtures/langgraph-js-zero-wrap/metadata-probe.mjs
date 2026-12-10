// Executed only in cloud against byte-copied installed metadata outside node_modules.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const registry = process.argv[2];
let sdkAbsent = false;
try { createRequire(registry).resolve('@langchain/langgraph/package.json'); }
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; sdkAbsent = true; }
const { loadAdapters } = await import(pathToFileURL(registry).href);
const adapters = await loadAdapters();
process.stdout.write(JSON.stringify({ sdkAbsent, adapters: adapters.map(adapter => ({ id: adapter.ADAPTER_ID, roots: adapter.IMPORT_ROOTS })) }) + '\n');
