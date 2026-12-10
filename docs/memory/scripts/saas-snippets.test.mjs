import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const cases = JSON.parse(readFileSync(new URL('./saas-snippets-cases.json', import.meta.url)));
function snippet(file, name) {
  const markdown = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const matches = [...markdown.matchAll(/```ts\n([\s\S]*?)```/g)].filter(m => new RegExp(`import\\s*\\{\\s*${name}\\s*\\}`).test(m[1]));
  assert.equal(matches.length, 1, 'Every guard test must bind exactly one delivered tutorial fence');
  return matches[0][1];
}
function configured(required) {
  return Object.fromEntries([...required, 'AWS_SESSION_TOKEN'].map(name => [name, name === 'VERTEX_MEMORY_VECTOR_DIMENSIONS' ? '3' : `synthetic-${name}`]));
}
async function execute(code, name, env) {
  const calls = [], network = [];
  const open = async options => { calls.push(JSON.parse(JSON.stringify(options))); return {}; };
  const source = code.replace(/import\s*\{[^}]+\}\s*from\s*['"][^'"]+['"];?/g, '');
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  let error;
  try {
    await vm.runInNewContext(`(async () => { ${js} })()`, {
      process: { env }, [name]: name.startsWith('open') ? open : { open },
      fetch: (...args) => { network.push(args); throw new Error('No external operation is allowed in this fixture'); },
    }, { timeout: 1000 });
  } catch (caught) { error = caught; }
  return { calls, network, error };
}
function at(object, path) { return path.split('.').reduce((value, key) => value?.[key], object); }
for (const [file, name, required, mapping] of cases) {
  test(`${file} ${name}: absent, partial and blank configuration cannot open a remote store`, async () => {
    const code = snippet(file, name);
    for (const omitted of [undefined, ...required]) {
      for (const replacement of [undefined, '  ']) {
        const env = omitted === undefined ? {} : configured(required);
        if (omitted !== undefined) env[omitted] = replacement;
        const result = await execute(code, name, env);
        assert.match(String(result.error?.message), /credentials are required/i, `Missing ${omitted ?? 'all configuration'} must be explicit`);
        assert.equal(result.calls.length, 0, 'Missing configuration reached the remote opener');
        assert.equal(result.network.length, 0, 'Missing configuration initiated a request');
      }
    }
  });
  test(`${file} ${name}: complete configuration reaches the actual tutorial option fields`, async () => {
    const env = configured(required), result = await execute(snippet(file, name), name, env);
    assert.equal(result.error, undefined);
    assert.equal(result.calls.length, 1, 'A configured tutorial must not silently skip the service operation');
    assert.equal(result.network.length, 0, 'The fixture must only capture the opener boundary');
    for (const [path, variable] of Object.entries(mapping)) {
      assert.equal(at(result.calls[0], path), path === 'vectorDimensions' ? 3 : env[variable], `Wrong configured option: ${path}`);
    }
    if (required.includes('AWS_ACCESS_KEY_ID')) {
      const credentialPath = Object.keys(mapping).find(path => path.endsWith('accessKeyId')).replace(/accessKeyId$/, 'sessionToken');
      assert.equal(at(result.calls[0], credentialPath), env.AWS_SESSION_TOKEN);
      delete env.AWS_SESSION_TOKEN;
      const withoutSession = await execute(snippet(file, name), name, env);
      assert.equal(withoutSession.error, undefined);
      assert.equal(at(withoutSession.calls[0], credentialPath), undefined);
    }
  });
}
test('Vertex dimensions refuse invalid configured values before opening', async () => {
  const [, name, required] = cases.find(([, name]) => name === 'VertexVectorSearchMemoryStore');
  for (const value of ['0', '-1', '1.5', 'Infinity', 'not-a-number']) {
    const env = { ...configured(required), VERTEX_MEMORY_VECTOR_DIMENSIONS: value };
    const result = await execute(snippet('16-backends.md', name), name, env);
    assert.match(String(result.error?.message), /positive safe integer/);
    assert.equal(result.calls.length, 0);
  }
});
