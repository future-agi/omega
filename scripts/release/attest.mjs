// An unsigned SLSA v1 provenance statement (in-toto Statement v1) for each packed tarball.
//
// It records what was built (the tarball's SHA-512), from which source commit, with which coordinates,
// by which builder. It is NOT signed: signing (npm --provenance with a Sigstore identity in CI, or an
// equivalent for the private channel) belongs to the launch gate. The statement is the reviewable
// pre-image of what that gate will sign, so a reviewer can check the subject digests match the
// tarballs before anything is published.

import { npmPurl } from "./sbom.mjs";

export const BUILD_TYPE = "https://github.com/future-agi/omega/blob/main/scripts/release/build-release.mjs@v1";

/** Who built it: the CI workflow when running in GitHub Actions, else an explicitly local builder. */
export function builderId(env = process.env) {
  if (env.GITHUB_ACTIONS === "true" && env.GITHUB_REPOSITORY && env.GITHUB_WORKFLOW_REF) {
    return `https://github.com/${env.GITHUB_WORKFLOW_REF}`;
  }
  return "urn:omega:builder:local-unattested";
}

/**
 * @param {{ packages: Array<{ published: string, workspace: string, sha512: string }>, version: string,
 *   names: object, sourceCommit: string, sourceTree?: "clean" | "dirty" | "asserted" | "unknown",
 *   sourceRepository: string, node: string, npm: string, startedOn: string, finishedOn: string,
 *   invocationId: string, publishConfigRegistry?: string }} build
 * A `dirty` tree's bytes did not come from the commit, so the statement then carries no commit digest.
 */
export function provenanceStatement(build, env = process.env) {
  return {
    _type: "https://in-toto.io/Statement/v1",
    subject: build.packages.map((entry) => ({ name: npmPurl(entry.published, build.version), digest: { sha512: entry.sha512 } })),
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildDefinition: {
        buildType: BUILD_TYPE,
        externalParameters: { names: build.names, version: build.version, publishConfigRegistry: build.publishConfigRegistry, packages: build.packages.map((entry) => ({ workspace: entry.workspace, published: entry.published })) },
        internalParameters: { node: build.node, npm: build.npm, sourceTree: build.sourceTree ?? "unknown" },
        resolvedDependencies: [
          {
            uri: `git+${build.sourceRepository}@${build.sourceCommit}`,
            ...(/^[0-9a-f]{40}$/.test(build.sourceCommit) && build.sourceTree !== "dirty" ? { digest: { gitCommit: build.sourceCommit } } : {})
          }
        ]
      },
      runDetails: {
        builder: { id: builderId(env) },
        metadata: { invocationId: build.invocationId, startedOn: build.startedOn, finishedOn: build.finishedOn }
      }
    }
  };
}
