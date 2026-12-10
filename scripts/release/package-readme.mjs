// Keep the reviewed package README; only release coordinates and obsolete availability text change.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { rewriteMentions } from './rewrite-specifiers.mjs';

export async function packageReadme(dist, { workspaceDir, installText, publicRegistry = false }) {
  let original = await readFile(path.join(workspaceDir, 'README.md'), 'utf8');
  // Public tarballs must not carry source-only availability claims under their mapped names.
  // Keep source-checkout build guidance, subpath documentation and package-specific limitations.
  if (publicRegistry === true) {
    original = original.replace('`@omega/core` is not on npm: the package is `"private": true`, and the `@omega/core` name on the public npm registry belongs to another project. Build the repository',
      'Install `@omega/core` from public npm with `npm install @omega/core`; its `@omega/memory` dependency is installed with it. For a source checkout, build the repository');
    original = original.replace('From the repository root, `@omega/core` resolves by name.',
      'After installation, `@omega/core` resolves by name.');
    original = original.replace('The package is not published to npm (`"private": true`). Build the repository at its root with `pnpm install && pnpm build`. From the repository root it resolves by name as `@omega/memory`.',
      'Install `@omega/memory` from public npm with `npm install @omega/memory` and import it by name as `@omega/memory`. For a source checkout, build the repository at its root with `pnpm install && pnpm build`.');
  }
  // The SDK's pre-release installation warning must not be coordinate-rewritten into a warning
  // against our own release names. Its hosted-server boundary and every API section stay intact.
  const source = original.replace('The SDK is not on npm. The package is `"private": true`, and the `@omega/sdk` and `@omega/core` names on the public npm registry belong to third parties: do not `npm install @omega/sdk`. Build the repository (`pnpm install && pnpm build` at the root) and import the built package, as the cookbooks do.',
    'For a packaged SDK, use the package-channel installation instructions below. The hosted-server requirement for managed-agent specs, under "What is in it", still applies.');
  let text = rewriteMentions(dist, source);
  // These are the source-checkout boilerplates used by pre-release packages. Never drop the
  // package-specific sentence that follows (caller-supplied clients, missing SDKs, etc.).
  text = text.replace(/It is open source \(Apache-2\.0\) but not published to npm yet\. Build the repository \(`pnpm install && pnpm build`\) and import the built package\./g,
    'It is open source (Apache-2.0). See the package-channel installation instructions below.');
  text = text.replace(/It is open source \(Apache-2\.0\), private to this workspace \(`"private": true`\) and not published to npm\. Build the repository \(`pnpm install && pnpm build`\); from the repository root it also resolves by name as `[^`]+`\./g,
    'It is open source (Apache-2.0). See the package-channel installation instructions below.');
  text = text.replace(/The package is open source \(Apache-2\.0\) but not published to npm yet\. Build the repository\s*\(`pnpm install && pnpm build`\)\. The examples below call the bin `agent-harness`; until the package\s*is published, run `node dist\/cli\.js` from this package's directory instead\./g,
    'The package is open source (Apache-2.0). The examples below call the installed `agent-harness` command. See the package-channel installation instructions below.');
  // A wrapped version occurs in some package READMEs.
  text = text.replace(/The package is open source \(Apache-2\.0\) but not published to npm yet\. Build the repository\s*\(`pnpm install && pnpm build`\) and import the built package\./g,
    'The package is open source (Apache-2.0). See the package-channel installation instructions below.');
  return `${text.trimEnd()}\n\n## Package channel\n\n${installText.replace(/^# .+\n\n/, '')}`;
}
