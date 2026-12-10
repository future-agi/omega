/**
 * Building and finding the desktop image. The Dockerfile lives at `docker/computer-use/` in the
 * repository; {@link buildComputerUseImage} builds it from a checkout, and {@link computerUseImageExists}
 * tells whether a tag is already present, so a test or an example can say what to do instead of failing.
 */
import { fileURLToPath } from "node:url";

import { spawnCommandRunner, type CommandRunner } from "./command-runner.js";
import { OMEGA_COMPUTER_USE_IMAGE } from "./docker-desktop.js";

/** Returns the `docker/computer-use` directory of the checkout this package was built in. */
export function computerUseImageContext(): string {
  return fileURLToPath(new URL("../../../docker/computer-use/", import.meta.url));
}

/** Options for the image helpers. */
export interface ComputerUseImageOptions {
  /** The tag. @default "omega-computer-use:local" */
  readonly tag?: string;
  /** The container CLI. @default "docker" */
  readonly dockerPath?: string;
  /** Runs each CLI command. @default a `child_process.spawn` runner */
  readonly runner?: CommandRunner;
}

/** Whether the image tag exists locally. `false` also when the CLI or its daemon is unavailable. */
export async function computerUseImageExists(options: ComputerUseImageOptions = {}): Promise<boolean> {
  const runner = options.runner ?? spawnCommandRunner;
  const result = await runner([options.dockerPath ?? "docker", "image", "inspect", "--format", "{{.Id}}", options.tag ?? OMEGA_COMPUTER_USE_IMAGE], { timeoutMs: 20_000 });
  return result.code === 0;
}

/** Builds the desktop image from `contextDir` (default: this checkout's `docker/computer-use`). */
export async function buildComputerUseImage(options: ComputerUseImageOptions & { readonly contextDir?: string } = {}): Promise<void> {
  const runner = options.runner ?? spawnCommandRunner;
  const tag = options.tag ?? OMEGA_COMPUTER_USE_IMAGE;
  const result = await runner([options.dockerPath ?? "docker", "build", "--tag", tag, options.contextDir ?? computerUseImageContext()], { timeoutMs: 900_000 });
  if (result.code !== 0) throw new Error(`docker build of ${tag} failed: ${result.stderr.trim().split("\n").slice(-5).join("\n")}`);
}
