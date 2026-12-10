/**
 * @module sandbox-network-fix
 *
 * The one line that says how to make a refused local network setting work, and the kernel setting
 * that refused it, measured on this host.
 *
 * A local sandbox with `network: "none"` or `"egress"` refuses every command where the host has no
 * mechanism for it (`sandbox-network-confinement.ts`). On Linux the mechanism for `"none"` is an
 * unprivileged network namespace, and three kernel settings are known to forbid one. The first that
 * does on this host is named with the value that allows it, so the fix is the exact command, not a
 * guess. The fix never runs anything and never turns the network on by itself: full network is named
 * only as an explicit opt-in.
 */
import { readFileSync } from "node:fs";

/**
 * Why a Docker daemon with user-namespace remapping (`userns-remap`) cannot hold a sandbox here: it maps the
 * container's user to another host user, which cannot write the sandbox's owner-only root.
 * `probeSandboxDocker` gives it as the reason, and {@link sandboxNetworkFix} names it.
 */
export const SANDBOX_DOCKER_USERNS_REMAP_REASON = "this Docker daemon remaps user namespaces, so the container cannot write its owner-only root";

/**
 * Why Omega does not use a rootless Docker daemon (`docker info` lists `name=rootless`) for the sandbox: a precaution
 * until a measurement, not a measured failure. Whether the container's user, under a rootless daemon's user mapping,
 * can write the sandbox's owner-only root has not been measured, so such a daemon is treated like one with
 * `userns-remap`. `probeSandboxDocker` gives it as the reason, and {@link sandboxNetworkFix} names it.
 */
export const SANDBOX_DOCKER_ROOTLESS_REASON = "Omega does not use a rootless Docker daemon for this sandbox, because its user mapping is not yet measured to write the owner-only root";

/** A kernel setting that keeps an unprivileged process from creating a user namespace, read on this host. */
export interface SandboxUserNamespaceRestriction {
  /** The sysctl, such as `kernel.apparmor_restrict_unprivileged_userns`. */
  readonly sysctl: string;
  /** Its value on this host, the one that restricts user namespaces. */
  readonly value: string;
  /** The value that allows them (`sudo sysctl -w <sysctl>=<allow>`). */
  readonly allow: string;
}

interface KnownUserNamespaceSysctl {
  readonly sysctl: string;
  readonly file: string;
  readonly restricting: string;
  readonly allow: string;
}

/**
 * In the order checked: AppArmor's switch (Ubuntu 23.10 and later, `1` by default on 24.04), Debian's
 * older kernel patch, and the per-user namespace limit (`0` on some RHEL-family hosts).
 */
const USER_NAMESPACE_SYSCTLS: readonly KnownUserNamespaceSysctl[] = [
  { sysctl: "kernel.apparmor_restrict_unprivileged_userns", file: "/proc/sys/kernel/apparmor_restrict_unprivileged_userns", restricting: "1", allow: "0" },
  { sysctl: "kernel.unprivileged_userns_clone", file: "/proc/sys/kernel/unprivileged_userns_clone", restricting: "0", allow: "1" },
  { sysctl: "user.max_user_namespaces", file: "/proc/sys/user/max_user_namespaces", restricting: "0", allow: "15000" }
];

function readProcSys(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * The first known sysctl whose value on this host restricts unprivileged user namespaces, or
 * `undefined` when none does (or the files are absent, as off Linux). `readSysctl` is a test seam.
 */
export function measureUserNamespaceRestriction(
  readSysctl: (file: string) => string | undefined = readProcSys
): SandboxUserNamespaceRestriction | undefined {
  for (const known of USER_NAMESPACE_SYSCTLS) {
    const value = readSysctl(known.file)?.trim();
    if (value === known.restricting) return { sysctl: known.sysctl, value, allow: known.allow };
  }
  return undefined;
}

/** What {@link sandboxNetworkFix} composes the line from. */
export interface SandboxNetworkFixInput {
  /** The refused setting. */
  readonly requested: "none" | "egress";
  /** The host platform. */
  readonly platform: NodeJS.Platform;
  /** The measured kernel setting, when one restricts user namespaces. */
  readonly restriction?: SandboxUserNamespaceRestriction;
  /** True when no `unshare` executable was found. */
  readonly missingUnshare?: boolean;
  /** For `egress` on Linux: true when no `ip` executable (iproute2) was found. */
  readonly missingIp?: boolean;
  readonly missingSetpriv?: boolean;
  /** Whether Docker answered on this host; unset when it was not asked. */
  readonly dockerUsable?: boolean;
  /**
   * With `dockerUsable: false`, whether a `docker` executable is on `PATH` (its daemon did not answer). The fix
   * then says to start Docker instead of installing it. Unset means not known, which reads as not installed.
   */
  readonly dockerInstalled?: boolean;
  /**
   * With `dockerUsable: false`, whether Docker answered but its daemon remaps user namespaces (`userns-remap`), so a
   * container cannot write its owner-only root. The fix then says to turn that off, with the reason; it comes
   * before `dockerInstalled`.
   */
  readonly dockerRemapsUserNamespaces?: boolean;
  /**
   * With `dockerUsable: false`, whether Docker answered but its daemon runs rootless, which Omega does not use for the
   * sandbox until it is measured ({@link SANDBOX_DOCKER_ROOTLESS_REASON}). The fix then says to switch to a rootful
   * daemon, with the reason; it comes after `dockerRemapsUserNamespaces` and before `dockerInstalled`.
   */
  readonly dockerRootless?: boolean;
  /** How the reader switches to Docker. Defaults to `use a docker sandbox with network: "none"`. */
  readonly dockerSwitch?: string;
  /** How the reader opts in to full network. Defaults to `opt in to full network with network: "full"`. */
  readonly fullOptIn?: string;
}

/** One way to make a refused local network setting work, as {@link sandboxNetworkFixParts} lists it. */
export interface SandboxNetworkFixOption {
  /** The option as the one line writes it: lower-case first, no trailing period. */
  readonly text: string;
  /**
   * What taking it gives up, in parentheses, where it lowers a protection beyond this project: turning off the Docker
   * daemon's `userns-remap`, switching a rootless daemon to rootful, the host-wide sysctl, and the opt-in to full
   * network. Absent for the others.
   */
  readonly risk?: string;
  /**
   * The separator the one line puts before this option, where it is a bare comma rather than `", or "`: after an
   * install step that comes first, and between the no-network and remote options of an `"egress"` line with no sysctl.
   * Unused on the first option.
   */
  readonly separator?: ", ";
}

/** The parts {@link sandboxNetworkFix} joins into its one line. */
export interface SandboxNetworkFixParts {
  /** The options, in the line's order. */
  readonly options: readonly SandboxNetworkFixOption[];
  /** A closing clause that is not an option, written after `"; "`: for `"egress"`, where a local sandbox holds it. */
  readonly trailer?: string;
}

const DOCKER_DAEMON_RISK = "(changes the Docker daemon for every container on this host)";
const DOCKER_ROOTFUL_RISK = "(changes the Docker daemon for every container and gives up rootless isolation)";
const HOST_SYSCTL_RISK = "(lowers a kernel protection for the whole machine)";
const FULL_NETWORK_RISK = "(no network isolation: the agent's shell commands can reach any host)";
const EGRESS_TRAILER = 'a local sandbox holds "egress" on macOS, and on Linux where unprivileged user namespaces are allowed';
const NO_NETWORK_OPTION = 'use network: "none" or a docker sandbox with network: "none" for no network';

/**
 * The options {@link sandboxNetworkFix} names, in its order, each with what it gives up where it lowers a protection
 * beyond this project, so a surface can list them one per line. {@link sandboxNetworkFix} is these joined: each option
 * after the first behind its `separator` (`", or "` unless it says `", "`), then `"; "` and the trailer, if any.
 */
export function sandboxNetworkFixParts(input: SandboxNetworkFixInput): SandboxNetworkFixParts {
  const dockerSwitch = input.dockerSwitch ?? 'use a docker sandbox with network: "none"';
  const dockerFirst = input.dockerRemapsUserNamespaces === true
    ? `turn off the Docker daemon's userns-remap (${SANDBOX_DOCKER_USERNS_REMAP_REASON})`
    : input.dockerRootless === true
      ? `switch to a rootful Docker daemon (${SANDBOX_DOCKER_ROOTLESS_REASON})`
      : input.dockerInstalled === true
        ? "start Docker (docker version did not answer)"
        : "install Docker";
  const dockerText = input.dockerUsable === true
    ? `${dockerSwitch} (Docker answers on this host)`
    : input.dockerUsable === false
      ? `${dockerFirst} and ${dockerSwitch}`
      : `${dockerSwitch} (install Docker if it is missing)`;
  // Labelled only where the option changes the daemon: the userns-remap switch (every container), and the
  // rootless-to-rootful switch, which also gives up rootless isolation (fi-sandbox). Start and install: no label.
  const remapSwitch = input.dockerUsable === false && input.dockerRemapsUserNamespaces === true;
  const rootfulSwitch = input.dockerUsable === false && input.dockerRemapsUserNamespaces !== true && input.dockerRootless === true;
  const fullOptIn: SandboxNetworkFixOption = { text: input.fullOptIn ?? 'opt in to full network with network: "full"', risk: FULL_NETWORK_RISK };
  const hostWideSysctl: SandboxNetworkFixOption | undefined = input.platform === "linux" && input.restriction !== undefined
    ? { text: `allow unprivileged user namespaces host-wide with sudo sysctl -w ${input.restriction.sysctl}=${input.restriction.allow}`, risk: HOST_SYSCTL_RISK }
    : undefined;
  if (input.requested === "egress") {
    if (hostWideSysctl !== undefined) {
      return {
        options: [{ text: "use a remote sandbox with an egressAllowlist" }, hostWideSysctl, { text: NO_NETWORK_OPTION }, fullOptIn],
        trailer: EGRESS_TRAILER
      };
    }
    const linuxFirst = input.platform !== "linux"
      ? undefined
      : input.missingUnshare === true
        ? "install util-linux, which provides unshare"
        : input.missingIp === true ? "install iproute2, which provides ip" : input.missingSetpriv === true ? "install util-linux, which provides setpriv" : undefined;
    const noNetwork: SandboxNetworkFixOption = linuxFirst !== undefined ? { text: NO_NETWORK_OPTION, separator: ", " } : { text: NO_NETWORK_OPTION };
    return {
      options: [
        ...(linuxFirst !== undefined ? [{ text: linuxFirst }] : []),
        noNetwork,
        { text: "a remote sandbox with an egressAllowlist", separator: ", " },
        fullOptIn
      ],
      trailer: EGRESS_TRAILER
    };
  }
  const docker: SandboxNetworkFixOption = {
    text: dockerText,
    ...(remapSwitch ? { risk: DOCKER_DAEMON_RISK } : rootfulSwitch ? { risk: DOCKER_ROOTFUL_RISK } : {})
  };
  if (hostWideSysctl !== undefined) return { options: [docker, hostWideSysctl, fullOptIn] };
  if (input.platform === "linux" && input.missingUnshare === true) {
    return { options: [{ text: "install util-linux, which provides unshare" }, { ...docker, separator: ", " }, fullOptIn] };
  }
  return { options: [docker, fullOptIn] };
}

/**
 * One line, without a trailing period: the alternatives that make a refused setting work on this host.
 * For `"none"`: Docker (with what to do first where it was asked and cannot hold it: install it, start it, turn off
 * its `userns-remap`, or switch to a rootful daemon from a rootless one), then on Linux the measured sysctl as the
 * host-wide alternative (installing `unshare` comes first where it is missing), and the explicit opt-in to `"full"`.
 * For `"egress"`, which a local sandbox holds on macOS and on Linux with unprivileged user namespaces: a remote sandbox
 * with an allowlist, then on Linux the measured sysctl host-wide (installing `unshare` or `ip` first), `"none"`, or the opt-in.
 * It is {@link sandboxNetworkFixParts} joined, without the risks.
 */
export function sandboxNetworkFix(input: SandboxNetworkFixInput): string {
  const parts = sandboxNetworkFixParts(input);
  const line = parts.options.map((option, index) => (index === 0 ? option.text : `${option.separator ?? ", or "}${option.text}`)).join("");
  return parts.trailer === undefined ? line : `${line}; ${parts.trailer}`;
}
