// The digest of the code a managed local revision runs. A managed server records the work it queues under this digest
// (OMEGA_DEPLOY_REVISION_DIGEST, read by serve/revision-staging.ts), and a later revision with the same digest may adopt that work
// once its owner is gone. The digest names what the revision runs, never how it is configured: settings, secrets, ports, limits and
// the revision number do not enter it, so two revisions of the same code share it and a change to the code, to the image the code is
// built on or to how it is built changes it. It is a content hash, not a secret.
import { createHash } from "node:crypto";

export const REVISION_DIGEST_ENV = "OMEGA_DEPLOY_REVISION_DIGEST";

/** What a revision's code is made of. A Docker image's own ID is not used: it embeds the revision number and build-time file times. */
export interface RevisionCodeIdentity {
  /** The project's bundled files (`ProjectBundle.contentSha256`). */
  readonly contentSha256: string;
  /** The runtime image the project is served by (its Docker image ID, else its tag). */
  readonly runtimeId: string;
  /** The key of the dependency image the project was built on, when it installs anything. */
  readonly dependencyKey?: string | undefined;
  /** The project's build command, run in the image. */
  readonly buildCommand?: readonly string[] | undefined;
  /** The pinned customer image a project is built on instead of the runtime. */
  readonly customerImage?: string | undefined;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** `sha256:<64 lowercase hex>` over a fixed encoding of the identity: equal identities give equal digests. */
export function revisionCodeDigest(identity: RevisionCodeIdentity): string {
  // Each part is one JSON string or null, joined with a separator no encoded string contains unescaped: no two identities share an encoding.
  const text = (value: string | undefined): string => (value === undefined ? "null" : JSON.stringify(value));
  const command = identity.buildCommand === undefined ? "null" : `[${identity.buildCommand.map((argument) => JSON.stringify(argument)).join(",")}]`;
  const material = ["omega.revision-code.v1", text(identity.contentSha256), text(identity.runtimeId), text(identity.dependencyKey), command, text(identity.customerImage)].join("\n");
  return `sha256:${createHash("sha256").update(material).digest("hex")}`;
}

/** The digest a revision's record holds: undefined for a revision recorded before it, or one whose field is not a digest. */
export function recordedRevisionDigest(revision: object): string | undefined {
  const value: unknown = Object.hasOwn(revision, "codeDigest") ? Reflect.get(revision, "codeDigest") : undefined;
  return typeof value === "string" && DIGEST.test(value) ? value : undefined;
}
