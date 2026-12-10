/**
 * @module docs-mcp/context
 *
 * What every tool call receives as `ctx`: the checkout, where feedback and learning progress go,
 * and `catalog()`, which checks the site on each call and returns its catalog (see catalog.mjs).
 *
 * `catalog()` inspects the site (site.mjs) every time, so a rebuild or a new commit is noticed
 * without restarting the server. A missing or stale site throws the ToolError that names the
 * build command; with `autoBuild` it is built first, one build at a time, and then served. The
 * catalog is cached per build (doc-version plus build time) and replaced after a rebuild.
 */

import path from "node:path";
import { clearCatalogCaches, loadCatalog, ToolError } from "./catalog.mjs";
import { toolManifest } from "./registry.mjs";
import { clearSearchCache } from "./search.mjs";
import { buildSite, inspectSite, REPO_ROOT, siteDir } from "./site.mjs";

/**
 * @param {{ site?: string, autoBuild?: boolean, repoRoot?: string, env?: NodeJS.ProcessEnv,
 *   feedbackFile?: string, progressFile?: string, log?: (text: string) => void }} [options]
 */
export function createContext(options = {}) {
  const env = options.env ?? process.env;
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const dir = siteDir({ site: options.site, env, repoRoot });
  const log = options.log ?? ((text) => process.stderr.write(text));
  let cached = null;
  let building = null;

  async function ensureBuilt(state) {
    if (state.fresh || !options.autoBuild) return state;
    building ??= buildSite({ dir, repoRoot, manifest: toolManifest, log }).finally(() => {
      building = null;
    });
    log(`omega-docs: ${state.problem}\nomega-docs: --auto-build is on, so building it now\n`);
    try {
      await building;
    } catch (error) {
      throw new ToolError(`Building the docs site failed (${error?.message ?? error}). Run \`node scripts/docs/mcp/server.mjs build\` in the Omega checkout to see the builder's output.`);
    }
    return inspectSite(dir, repoRoot);
  }

  return {
    repoRoot,
    siteDir: dir,
    feedbackFile: path.resolve(options.feedbackFile ?? env.OMEGA_DOCS_FEEDBACK ?? path.join(repoRoot, ".omega", "docs-feedback.jsonl")),
    progressFile: path.resolve(options.progressFile ?? env.OMEGA_DOCS_LEARN_PROGRESS ?? path.join(repoRoot, ".omega", "learn-progress.json")),
    /** The site's state, without building. */
    inspect() {
      return inspectSite(dir, repoRoot);
    },
    /** The catalog of a fresh site, or a ToolError naming the build command. */
    async catalog() {
      const state = await ensureBuilt(inspectSite(dir, repoRoot));
      if (!state.fresh) throw new ToolError(state.problem);
      const key = `${state.stamp.docVersion}\0${state.stamp.builtAt}`;
      if (cached?.key !== key) {
        clearCatalogCaches();
        clearSearchCache();
        cached = { key, catalog: await loadCatalog({ dir, stamp: state.stamp }, repoRoot) };
      }
      return cached.catalog;
    }
  };
}
