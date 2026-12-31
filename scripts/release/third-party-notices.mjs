// Full legal texts for the dependencies actually present in an esbuild output graph.
// SPDX metadata alone is insufficient. Missing license text fails the bundle, never guesses a license.
import { readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

export const NOTICES_FILE = 'THIRD-PARTY-NOTICES';
const LEGAL_FILE = /^(?:licen[cs]e|copying|copyright|notice|third[-_]party[-_]notices?)(?:[._-].*)?$/i;
const LICENSE_FILE = /^(?:licen[cs]e|copying)(?:[._-].*)?$/i;
// TrajectDB's engine is text inside a file of the memory package, which carries the notice for it.
const TRAJECTDB_ENGINE = /^packages\/memory\/(?:dist|src)\/trajectdb\/engine-bytes\.generated\.[jt]s$/;
const inside = (root, file) => file === root || file.startsWith(`${root}${path.sep}`);

/**
 * The dependency store of the workspace that hosts this checkout, as a real path, or undefined. When Omega is
 * vendored inside another pnpm workspace (for example vendor/omega in a host repository), the host installs the
 * dependencies, so a bundle built from the Omega checkout resolves them from the host's node_modules. Only the
 * nearest ancestor that declares a pnpm workspace counts, and only when its node_modules is a real directory
 * named node_modules that does not contain the checkout; a stray node_modules higher up is never admitted.
 */
async function hostStore(root) {
  for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
    let declared = false;
    try { declared = (await stat(path.join(dir, 'pnpm-workspace.yaml'))).isFile(); }
    catch (error) { if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error; }
    if (declared) {
      try {
        const store = await realpath(path.join(dir, 'node_modules'));
        if (path.basename(store) === 'node_modules' && (await stat(store)).isDirectory() && !inside(store, root)) return store;
      } catch (error) { if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error; }
      return undefined;
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

async function ownerOf(file, root) {
  for (let dir = path.dirname(file); inside(root, dir); dir = path.dirname(dir)) {
    try {
      const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
      if (manifest.name && manifest.version) return { dir, manifest };
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (dir === root) break;
  }
  throw new Error(`bundled input has no owning package: ${path.relative(root, file)}`);
}

async function legalFiles(root, dir = root) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && !['node_modules', '.git'].includes(entry.name)) files.push(...await legalFiles(root, full));
    else if (entry.isFile() && LEGAL_FILE.test(entry.name)) {
      const text = await readFile(full, 'utf8');
      if (text.trim()) files.push({ name: path.relative(root, full).split(path.sep).join('/'), text });
    }
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

export async function thirdPartyNotices({ metafile, baseDir, repoRoot }) {
  const root = await realpath(repoRoot);
  let store = null;
  const used = new Set(Object.values(metafile.outputs ?? {}).flatMap((output) =>
    Object.entries(output.inputs ?? {}).filter(([, meta]) => meta.bytesInOutput > 0).map(([input]) => input)));
  const packages = new Map();
  const carried = [];
  for (const input of [...used].sort()) {
    if (input.includes(':') && !path.isAbsolute(input)) continue; // plugin-generated virtual modules
    const file = await realpath(path.resolve(baseDir, input));
    let bound = root;
    if (!inside(root, file)) {
      // Outside the checkout, only the host workspace's installed dependencies are admitted, and the owning
      // package is looked up inside that node_modules, never in the host's own tree.
      if (store === null) store = await hostStore(root);
      if (store === undefined || !inside(store, file)) throw new Error('bundled input is outside the source tree');
      bound = store;
    }
    if (TRAJECTDB_ENGINE.test(path.relative(root, file).split(path.sep).join('/'))) {
      carried.push((await readFile(path.join(root, 'packages/memory', NOTICES_FILE), 'utf8')).trimEnd());
    }
    const owner = await ownerOf(file, bound);
    if (inside(path.join(root, 'packages'), owner.dir) && !owner.dir.includes(`${path.sep}node_modules${path.sep}`)) continue;
    const key = `${owner.manifest.name}@${owner.manifest.version}`;
    const entry = packages.get(owner.dir) ?? { ...owner, key, comments: new Set() };
    if (/\.[cm]?[jt]sx?$/.test(file)) {
      const source = await readFile(file, 'utf8');
      for (const [comment] of source.matchAll(/\/\*[\s\S]*?\*\/|(?:^|\n)(?:[ \t]*\/\/[^\n]*(?:\n|$))+/g)) {
        if (/copyright|@license|@preserve/i.test(comment)) entry.comments.add(comment);
      }
    }
    packages.set(owner.dir, entry);
  }
  const sections = [];
  for (const entry of [...packages.values()].sort((a, b) => a.key.localeCompare(b.key))) {
    if (entry.manifest.name === 'ansi-styles' && entry.manifest.version !== '6.2.3') throw new Error(`Supplemental license for ${entry.key} requires re-pin (expected ansi-styles@6.2.3)`);
    if (entry.manifest.name === 'get-east-asian-width' && entry.manifest.version !== '1.6.0') throw new Error(`Supplemental license for ${entry.key} requires re-pin (expected get-east-asian-width@1.6.0)`);
    const files = await legalFiles(entry.dir);
    // yoga-layout 3.2.1's npm files list omits its repository-root LICENSE. Keep an exact-version,
    // content-pinned upstream copy; never substitute a generic license based on an SPDX label.
    if (entry.key === 'yoga-layout@3.2.1' && entry.manifest.license === 'MIT') {
      const text = await readFile(new URL('./licenses/yoga-layout-3.2.1.LICENSE.txt', import.meta.url), 'utf8');
      if (createHash('sha256').update(text).digest('hex') !== '52412d7bc7ce4157ea628bbaacb8829e0a9cb3c58f57f99176126bc8cf2bfc85') throw new Error('Yoga supplemental license digest mismatch');
      files.push({ name: 'LICENSE.upstream-v3.2.1', text, source: 'https://github.com/facebook/yoga/blob/042f5013152eb81c1552dec945b88f7b95ca350f/LICENSE' });
    }
    // ansi-styles 6.2.3 includes conversion code from color-convert; preserve its upstream notice.
    if (entry.key === 'ansi-styles@6.2.3') {
      const bytes = await readFile(new URL('./licenses/color-convert-3f0e0d4e.LICENSE.txt', import.meta.url));
      if (createHash('sha256').update(bytes).digest('hex') !== '693866fc419c6f61c8570438ec00659d156ec2b4d4a4d04091711f5f11a365d4') throw new Error('Color-convert supplemental license digest mismatch');
      files.push({ name: 'LICENSE.color-convert-3f0e0d4e', text: bytes.toString('utf8'), source: 'https://github.com/Qix-/color-convert/blob/3f0e0d4e92e235796ccb17f6e85c72094a651f49/LICENSE' });
    }
    // The width-data Unicode version is not recorded; retain the pinned license and disclosure.
    if (entry.key === 'get-east-asian-width@1.6.0') {
      const bytes = await readFile(new URL('./licenses/unicode-license-v3.txt', import.meta.url));
      if (createHash('sha256').update(bytes).digest('hex') !== 'e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96') throw new Error('Unicode supplemental license digest mismatch');
      files.push({ name: 'LICENSE.unicode-v3', text: bytes.toString('utf8'), source: 'https://www.unicode.org/license.txt', note: "This package's width data references Unicode Standard Annex #11 and the Unicode Character Database; the package does not record which Unicode version it was generated from, so the current Unicode License is included." });
    }
    // pg-types 2.2.0 and pgpass 1.0.5 (the Postgres run store's pg) ship no LICENSE file: their MIT text is the README's
    // license section of the same published version. Keep exact-version, content-pinned copies of that section.
    if (entry.manifest.name === 'pg-types' && entry.manifest.version !== '2.2.0') throw new Error(`Supplemental license for ${entry.key} requires re-pin (expected pg-types@2.2.0)`);
    if (entry.manifest.name === 'pgpass' && entry.manifest.version !== '1.0.5') throw new Error(`Supplemental license for ${entry.key} requires re-pin (expected pgpass@1.0.5)`);
    if (entry.key === 'pg-types@2.2.0' && entry.manifest.license === 'MIT') {
      const bytes = await readFile(new URL('./licenses/pg-types-2.2.0.LICENSE.txt', import.meta.url));
      if (createHash('sha256').update(bytes).digest('hex') !== '2c8a6e1b7782f0ca241792868af742f1c281c9661f59ec36c9acf40381c86645') throw new Error('pg-types supplemental license digest mismatch');
      files.push({ name: 'LICENSE.readme-v2.2.0', text: bytes.toString('utf8'), source: 'https://unpkg.com/pg-types@2.2.0/README.md (its "license" section)' });
    }
    if (entry.key === 'pgpass@1.0.5' && entry.manifest.license === 'MIT') {
      const bytes = await readFile(new URL('./licenses/pgpass-1.0.5.LICENSE.txt', import.meta.url));
      if (createHash('sha256').update(bytes).digest('hex') !== '492e56ee92e47d39ca91d60ef75f55b1104678fab8f09838206b61b43136e211') throw new Error('pgpass supplemental license digest mismatch');
      files.push({ name: 'LICENSE.readme-v1.0.5', text: bytes.toString('utf8'), source: 'https://unpkg.com/pgpass@1.0.5/README.md (its "License" section)' });
    }
    // A short SPDX label in a file is not the permission text either.
    if (!files.some((file) => LICENSE_FILE.test(path.basename(file.name)) && file.text.trim().length > 80)) {
      throw new Error(`missing full license text for ${entry.key}`);
    }
    sections.push([
      `===== ${entry.key} =====`,
      `License metadata: ${typeof entry.manifest.license === 'string' ? entry.manifest.license : JSON.stringify(entry.manifest.license ?? 'unspecified')}`,
      ...files.map((file) => `\n--- ${file.name} ---\n${file.source ? `Source: ${file.source}\n${file.note ? `${file.note}\n` : ''}\n` : ''}${file.text}`),
      ...[...entry.comments].sort().map((text) => `\n--- Bundled source attribution ---\n${text}`),
    ].join('\n'));
  }
  return `Third-party notices\n\nThe following software is included in this artifact. License and attribution texts\nare reproduced from the installed packages used by the bundle.\n\n${[...sections, ...carried].join('\n\n')}\n`;
}

export async function writeThirdPartyNotices(options, output) {
  await writeFile(output, await thirdPartyNotices(options));
}

/** Refuse staging a bundle whose legal artifact was omitted or emptied. */
export async function requireThirdPartyNotices(file) {
  if (!(await stat(file)).isFile() || (await readFile(file, 'utf8')).trim().length < 80) throw new Error(`missing third-party notices: ${file}`);
}
