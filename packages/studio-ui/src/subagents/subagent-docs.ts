// Where the Subagents panel points for help: the subagents page of the public docs, on the repository the docs site
// links into (docs/public-docs/site/build.mjs: REPO_URL at the `dev` ref). One module, so the links change in one place.

/** The public docs page about subagents. */
export const SUBAGENT_DOCS_URL = "https://github.com/future-agi/omega/blob/main/docs/public-docs/orchestration/subagents.md";
/** Its options section: `maxConcurrent` and `maxDepth`, the limits a refusal names. */
export const SUBAGENT_DOCS_OPTIONS_URL = `${SUBAGENT_DOCS_URL}#options`;
/** Its Omega Studio section: how a run's subagents reach the panel (the app's trace sink). */
export const SUBAGENT_DOCS_STUDIO_URL = `${SUBAGENT_DOCS_URL}#subagents-in-omega-studio`;
