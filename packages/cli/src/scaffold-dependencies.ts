import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { OMEGA_PUBLISHED_CORE_PACKAGE } from "@omega/core";
import { detectCliOrigin, type CliOrigin } from "./cli-origin.js";

/**
 * The dependency shape a generated project needs so its documented install actually works, and the
 * package its sources import.
 *
 * Which CLI is running decides it (cli-origin.ts), from the CLI's own manifest, never from the user's
 * directories:
 *   - a release npm installed (its manifest carries the release identity) and the self-contained bundle
 *     an installer laid out both write the PUBLISHED core library at the CLI's own version, with npm.
 *     The workspace name `@omega/core` is never written then: on the public npm registry that name
 *     belongs to a third party, and a stale `node_modules/@omega/core` anywhere above the project would
 *     otherwise be linked in or imported.
 *   - a source checkout links its own `packages/core` (`link:` for pnpm, which installs a `file:` directory as a COPY,
 *     a second `@omega/core` Studio refuses; see localPackageSpec). That package's manifest says
 *     `"@omega/memory": "workspace:*"`, a spec only a workspace can resolve, so outside the monorepo the
 *     documented install died with ERR_PNPM_WORKSPACE_PKG_NOT_FOUND (OMEGA-QA-007). The fix is generic:
 *     walk the closure and pin every `workspace:` spec to its own link: path through the override channel;
 *     a copy that resolves outside the checkout is never linked.
 *   - a runtime image omega deploy staged from a checkout (`pnpm deploy`) links the same way, from the copy
 *     of `@omega/core` inside the runtime, and pins every `@omega/*` dependency of the closure to its copy
 *     inside the runtime too, whatever its spec: a deployed manifest may carry a plain version there, which
 *     the registry would otherwise resolve to the third party's package.
 */

export interface ScaffoldDependencyPlan {
  /** The package generated code imports Omega's core library from (`@future-agi/omega-core` for a release). */
  readonly rootPackage: string;
  /** Present only when a remote scaffold must register hosted sandbox providers in its own process. */
  readonly hostedSandboxPackage?: string;
  /** The package manager the generated project's scripts and documented commands use. */
  readonly packageManager: "npm" | "pnpm";
  /** `dependencies` for the generated package.json. */
  readonly dependencies: Readonly<Record<string, string>>;
  /** Workspace-protocol specs pinned to a resolvable path. Empty when nothing needed pinning. */
  readonly overrides: Readonly<Record<string, string>>;
  /** True when the plan links a LOCAL checkout, so the project is not portable to another machine. */
  readonly linksLocalCheckout: boolean;
  /** The realpath of the checkout (or runtime image) a linked plan comes from; absent where the plan links none. */
  readonly checkoutRoot?: string;
  /** Anything the operator should know: an unbuilt package, an unresolvable dependency. */
  readonly warnings: readonly string[];
}

interface PackageJsonLike {
  readonly name?: unknown;
  readonly dependencies?: unknown;
  readonly peerDependencies?: unknown;
}

function readPackageJson(root: string): PackageJsonLike | undefined {
  const file = path.join(root, "package.json");
  if (!existsSync(file)) {
    return undefined;
  }
  try {
    return JSON.parse(readFileSync(file, "utf8")) as PackageJsonLike;
  } catch {
    return undefined;
  }
}

function dependencyEntries(pkg: PackageJsonLike | undefined): Array<[string, string]> {
  const deps = pkg?.dependencies;
  if (typeof deps !== "object" || deps === null) {
    return [];
  }
  return Object.entries(deps as Record<string, unknown>)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string");
}

/**
 * Find a package's installed root by walking up `node_modules` from a starting directory. Used only
 * inside a checkout's own closure; the caller rejects anything that resolves outside the checkout.
 */
export function nodeModulePackageRoot(packageName: string, fromDir: string, maxDepth = 8): string | undefined {
  const parts = packageName.split("/");
  let current = fromDir;
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const candidate = path.join(current, "node_modules", ...parts, "package.json");
    if (existsSync(candidate)) {
      return realpathSync(path.dirname(candidate));
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
  return undefined;
}

function isWorkspaceSpec(spec: string): boolean {
  return spec.startsWith("workspace:");
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * The spec for a package inside the linked checkout or runtime image (RC walk F5). pnpm installs a `file:` directory as a
 * COPY under .pnpm/, a second `@omega/core` that Studio refuses ("Studio refused this project's own Omega core …"), so
 * pnpm gets `link:`. npm symlinks a `file:` directory, which already passes Studio's identity rule, so npm keeps `file:`.
 */
export function localPackageSpec(packageManager: ScaffoldDependencyPlan["packageManager"], dir: string): string {
  return `${packageManager === "pnpm" ? "link" : "file"}:${dir}`;
}

/**
 * Build the dependency plan for a generated project.
 *
 * `override` (OMEGA_INIT_CORE_DEPENDENCY) sets the version spec (or, in a checkout, the whole spec, for
 * a CI pin); it never changes the package name.
 */
export function scaffoldDependencyPlan(input: {
  readonly fromDir: string;
  readonly override?: string | undefined;
  /** Include the hosted provider package and its closure for a remote quickstart. */
  readonly includeHostedSandbox?: boolean;
  /** Test seam: the running CLI's origin. Omitted, it is read from the manifest nearest `fromDir`. */
  readonly origin?: CliOrigin;
}): ScaffoldDependencyPlan {
  const override = input.override?.trim();
  const origin = input.origin ?? detectCliOrigin(input.fromDir);
  if (origin.kind === "release" || origin.kind === "bundle") {
    const published = origin.kind === "release" ? origin.identity.corePackage : OMEGA_PUBLISHED_CORE_PACKAGE;
    if (published === undefined) {
      // Unreachable from scripts/release (validateDistribution requires the core library to ship), and
      // falling back to the workspace name would write a third party's package into the project.
      throw new Error(`${origin.kind === "release" ? `${origin.identity.name} ${origin.identity.version}` : "this omega"} records no published core library (omegaRelease.published.core), so omega init cannot name the dependency a generated project needs.`);
    }
    const version = origin.kind === "release" ? origin.identity.version : origin.version;
    const spec = override !== undefined && override.length > 0 ? override : version;
    // scripts/release/coordinates.mjs publishes every library as <cli-name>-<workspace-short-name>.
    const hostedSandboxPackage = input.includeHostedSandbox
      ? origin.kind === "release"
        ? `${origin.identity.name}-sandbox-hosted-provider`
        : OMEGA_PUBLISHED_CORE_PACKAGE.replace(/-core$/, "-sandbox-hosted-provider")
      : undefined;
    return {
      rootPackage: published,
      ...(hostedSandboxPackage === undefined ? {} : { hostedSandboxPackage }),
      packageManager: "npm",
      dependencies: { [published]: spec, ...(hostedSandboxPackage === undefined ? {} : { [hostedSandboxPackage]: version }) },
      // A core-only override (including a file: pin) must not replace the hosted package or split its registry.
      overrides: hostedSandboxPackage !== undefined && spec !== version ? { [published]: spec } : {},
      linksLocalCheckout: false, warnings: []
    };
  }

  const rootPackage = "@omega/core";
  const base = { rootPackage, packageManager: "pnpm" } as const;
  if (override !== undefined && override.length > 0 && !input.includeHostedSandbox) {
    return { ...base, dependencies: { [rootPackage]: override }, overrides: {}, linksLocalCheckout: false, warnings: [] };
  }

  const { root: checkoutRoot, coreDir: root } = origin;
  const place = origin.kind === "runtime-image" ? "the runtime image" : "the checkout";
  const pinScoped = origin.kind === "runtime-image";
  const warnings: string[] = [];
  const realCheckout = realpathSync(checkoutRoot);
  const coreSpec = override !== undefined && override.length > 0 ? override : localPackageSpec(base.packageManager, root);
  const dependencies: Record<string, string> = { [rootPackage]: coreSpec };
  const overrides: Record<string, string> = {};
  const queue: Array<{ readonly name: string; readonly root: string }> =
    override !== undefined && override.length > 0 ? [] : [{ name: rootPackage, root }];
  const hostedSandboxPackage = input.includeHostedSandbox ? "@omega/sandbox-hosted-provider" : undefined;
  if (hostedSandboxPackage !== undefined) {
    const candidate = origin.kind === "checkout"
      ? path.join(checkoutRoot, "packages", "sandbox-hosted-provider")
      : nodeModulePackageRoot(hostedSandboxPackage, input.fromDir);
    if (candidate === undefined || readPackageJson(candidate)?.name !== hostedSandboxPackage
      || !inside(realCheckout, realpathSync(candidate))) {
      throw new Error(`omega init needs ${hostedSandboxPackage} inside ${place} at ${checkoutRoot} for a remote project. Rebuild ${place}.`);
    }
    const hostedRoot = realpathSync(candidate);
    dependencies[hostedSandboxPackage] = localPackageSpec(base.packageManager, hostedRoot);
    // The app and hosted package must use the same core instance: its remote registry is process-local.
    overrides[rootPackage] = coreSpec;
    queue.push({ name: hostedSandboxPackage, root: hostedRoot });
  }
  for (const linked of queue) {
    if (!existsSync(path.join(linked.root, "dist", "index.js"))) {
      warnings.push(
        `${linked.name} at ${linked.root} has no dist/index.js — run \`pnpm --filter ${linked.name} build\` in the ` +
          `Omega checkout, or the generated project will install but fail to import.`
      );
    }
  }

  // Breadth-first walk of both roots, pinning every workspace: spec inside the checkout.
  const seen = new Set<string>(Object.keys(dependencies));
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const [name, spec] of dependencyEntries(readPackageJson(current.root))) {
      if (!(isWorkspaceSpec(spec) || (pinScoped && name.startsWith("@omega/"))) || seen.has(name)) {
        continue;
      }
      seen.add(name);
      const depRoot = nodeModulePackageRoot(name, current.root);
      if (depRoot === undefined || !inside(realCheckout, depRoot)) {
        if (pinScoped) {
          // A held @omega name left unpinned would resolve from the public registry, where it is a third party's.
          throw new Error(
            `${current.name} in the runtime image at ${checkoutRoot} depends on ${name}@${spec}, but no copy of ${name} is inside it` +
              `${depRoot === undefined ? "" : ` (the copy at ${depRoot} is outside it)`}, so omega init will not write a project that could install it from the public registry. Rebuild the runtime image.`
          );
        }
        warnings.push(
          `${current.name} depends on ${name}@${spec} but no copy of ${name} was found inside ${place} at ${checkoutRoot}` +
            `${depRoot === undefined ? "" : ` (the copy at ${depRoot} is outside it, so it is not linked)`}; the generated project may not install.`
        );
        continue;
      }
      overrides[name] = localPackageSpec(base.packageManager, depRoot);
      queue.push({ name, root: depRoot });
    }
  }

  return {
    ...base,
    ...(hostedSandboxPackage === undefined ? {} : { hostedSandboxPackage }),
    dependencies,
    overrides,
    linksLocalCheckout: true,
    checkoutRoot: realCheckout,
    warnings
  };
}

/**
 * The override blocks to merge into the generated package.json. pnpm, npm and yarn each read a
 * different key, so all three are emitted; a package manager ignores the ones it does not know.
 */
export function scaffoldOverrideFields(plan: ScaffoldDependencyPlan): Record<string, unknown> {
  if (Object.keys(plan.overrides).length === 0) {
    return {};
  }
  const overrides = { ...plan.overrides };
  return {
    pnpm: { overrides },
    overrides,
    resolutions: overrides
  };
}
