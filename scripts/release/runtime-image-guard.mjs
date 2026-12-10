// The runtime image rehearsal's push guard (scripts/release/runtime-image.mjs). It is an allowlist: a command runs only
// when its argv is exactly one of the shapes the rehearsal itself issues. Anything else is refused, whether or not it
// looks like a registry write, so a spelling a denylist never listed (a quoted name list, an upper-case key,
// `docker buildx imagetools create`, `docker manifest push`) has no way through.

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A path the rehearsal passes: not empty, not a flag. */
const PATH_ARG = /^[^-].*$/s;
const DIGEST = /sha256:[0-9a-f]{64}/;

/** True when `argv` has the template's length and each element equals its string, or matches its RegExp. */
function fits(argv, template) {
  return argv.length === template.length && template.every((part, index) => typeof part === "string" ? argv[index] === part : part.test(argv[index]));
}

/**
 * The shapes the rehearsal issues. `policy`: binfmtImage, registryImage, builder, platforms, repository, dryRunTag,
 * tag (a RegExp for the version), indexDigestPlaceholder (what a --plan prints where the archived digest goes).
 */
function shapes(policy) {
  const { binfmtImage, registryImage, builder, platforms, repository, dryRunTag, tag, indexDigestPlaceholder } = policy;
  const whole = (source) => new RegExp(`^${source}$`);
  const build = ["docker", "buildx", "build", "--builder", builder];
  const registryName = /^omega-runtime-registry-([0-9]{4,5})$/;
  const signed = whole(`127\\.0\\.0\\.1:[0-9]{4,5}/omega-serve-runtime@(${DIGEST.source}|${escape(indexDigestPlaceholder)})`);
  const portOf = (text) => /[:-]([0-9]{4,5})(?:[:/]|$)/.exec(text)?.[1];
  return [
    { template: ["docker", "run", "--privileged", "--rm", binfmtImage, "--install", "arm64"] },
    { template: ["docker", "buildx", "rm", builder] },
    { template: ["docker", "buildx", "create", "--name", builder, "--driver", "docker-container", "--driver-opt", "network=host"] },
    // type=oci writes an archive: it pushes nowhere, whatever the --tag names.
    { template: [...build, "--platform", platforms, "--provenance=false", "--tag", whole(`${escape(repository)}:${tag.source.replace(/^\^|\$$/g, "")}`),
      "--output", whole(`type=oci,dest=${PATH_ARG.source.replace(/^\^|\$$/g, "")}`), PATH_ARG] },
    { template: [...build, "--platform", "linux/amd64", "--provenance=false", "--load", "--tag", dryRunTag, PATH_ARG] },
    { template: ["docker", "image", "inspect", dryRunTag] },
    { template: ["docker", "image", "rm", dryRunTag] },
    { template: ["docker", "run", "--detach", "--rm", "--name", registryName, "--publish", /^127\.0\.0\.1:[0-9]{4,5}:5000$/, registryImage],
      extra: (argv) => portOf(argv[5]) === portOf(argv[7]) },
    { template: [...build, "--platform", platforms, "--provenance=false", "--metadata-file", PATH_ARG,
      "--output", whole(`type=image,name=127\\.0\\.0\\.1:[0-9]{4,5}/omega-serve-runtime:${tag.source.replace(/^\^|\$$/g, "")},push=true,registry\\.insecure=true`), PATH_ARG] },
    { template: ["cosign", "generate-key-pair", "--output-key-prefix", PATH_ARG] },
    { template: ["cosign", "sign", "--yes", "--key", PATH_ARG, "--tlog-upload=false", "--allow-http-registry", signed] },
    { template: ["cosign", "attest", "--yes", "--key", PATH_ARG, "--type", "cyclonedx", "--predicate", PATH_ARG, "--tlog-upload=false", "--allow-http-registry", signed] },
    { template: ["cosign", "verify", "--key", PATH_ARG, "--insecure-ignore-tlog=true", "--allow-http-registry", signed] },
    { template: ["cosign", "verify-attestation", "--key", PATH_ARG, "--type", "cyclonedx", "--insecure-ignore-tlog=true", "--allow-http-registry", signed] },
    { template: ["docker", "stop", registryName] }
  ];
}

/**
 * Refuse any command that is not one of this module's own argv shapes, and every registry login. The dry run and the
 * signing proof both pass through it before anything runs.
 */
export function assertAllowlisted(commands, policy) {
  const allowed = shapes(policy);
  for (const raw of commands) {
    if (!Array.isArray(raw) || raw.some((arg) => typeof arg !== "string")) throw new Error("Refusing a command that is not an argv list of strings.");
    const line = raw.join(" ");
    if (raw.includes("login")) throw new Error(`Refusing to log in to a registry: ${line}`);
    const ok = allowed.some((shape) => fits(raw, shape.template) && (shape.extra === undefined || shape.extra(raw)));
    if (!ok) throw new Error(`Refusing a command that would leave this host or is not one of this script's own commands: ${line}`);
  }
}
