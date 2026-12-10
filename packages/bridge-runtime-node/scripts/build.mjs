import { stripTypeScriptTypes } from 'node:module';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'src'), output = path.join(root, 'dist'), staging = path.join(root, `.dist-node-${process.pid}`);
const excluded = new Set(['test', 'tests', '__tests__', 'fixtures', '__fixtures__', 'docs', 'node_modules']);
const extensions = { '.ts': '.js', '.mts': '.mjs', '.cts': '.cjs' };
const present = async file => { try { return await lstat(file); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; } };
if ((await realpath(root)) !== root || !(await lstat(source)).isDirectory() || (await lstat(source)).isSymbolicLink()) throw new Error('Unsafe build source');
const old = await present(output);
if (old && (!old.isDirectory() || old.isSymbolicLink())) throw new Error('Unsafe build destination');
await mkdir(staging);
const written = new Set();
async function copy(directory, relative = '') {
  for (const item of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (item.name.startsWith('.') || excluded.has(item.name) || /(?:\.d\.(?:ts|mts|cts)$|\.(?:test|spec)\.)/.test(item.name)) continue;
    if (item.isSymbolicLink()) throw new Error('Build source symlinks are not supported');
    const from = path.join(directory, item.name), name = path.join(relative, item.name);
    if (item.isDirectory()) { await copy(from, name); continue; }
    if (!item.isFile() || !/\.(?:mjs|cjs|js|ts|mts|cts)$/.test(item.name)) continue;
    const extension = path.extname(name), targetName = extensions[extension] ? name.slice(0, -extension.length) + extensions[extension] : name;
    if (written.has(targetName)) throw new Error('Build output paths collide');
    written.add(targetName);
    const bytes = await readFile(from), text = bytes.toString('utf8');
    // Explicit TypeScript specifiers would otherwise point at files omitted from the installed package.
    if (/(['"])(\.\.?\/[^'"\r\n]+\.(?:ts|mts|cts))\1/.test(text)) throw new Error('Use JavaScript extensions in relative imports');
    const emitted = extensions[extension] ? stripTypeScriptTypes(text, { mode: 'strip' }) : bytes;
    const target = path.join(staging, targetName);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, emitted);
  }
}
try {
  await copy(source);
  await rm(output, { recursive: true, force: true });
  await rename(staging, output);
} finally { await rm(staging, { recursive: true, force: true }); }
