/**
 * @module sandbox
 *
 * {@link createHostedSandbox}: a hosted provider seen through the agent-tool `Sandbox` interface, so
 * `runAgent(agent, input, { sandboxFactory })` can give an agent's tools (`context.sandbox`) a
 * Daytona or E2B machine. It is one workspace of a {@link HostedSandboxProvider}; file and command
 * paths resolve inside that workspace exactly as they do for the provider.
 *
 * What it does NOT do: the local sandbox's allow and deny lists, protected paths and shell-line
 * guard are not applied. The isolation here is the vendor's machine; put an approval gate in front
 * of the tools when you need command-level policy.
 */
import type { Sandbox, SandboxCommandResult, SandboxRunCommand, SandboxWorkspace } from "@omega/core";
import { createDaytonaSandboxProvider, type DaytonaOptions } from "./daytona.js";
import { createE2BSandboxProvider, type E2BOptions } from "./e2b.js";
import type { HostedSandboxProvider, HostedSandboxProviderOptions } from "./provider.js";

/** Options for {@link createHostedSandbox}. */
export interface HostedSandboxOptions {
  /** Delete the hosted sandbox when this one is disposed. Default false: the caller owns the provider. */
  readonly closeProvider?: boolean;
  /** Files to seed into the new workspace, as relative path to contents. */
  readonly files?: Readonly<Record<string, string | Uint8Array>>;
  /** Label recorded on the workspace. */
  readonly label?: string;
}

const NO_LIMIT_MS = 60 * 60 * 1000;

class HostedAgentSandbox implements Sandbox {
  readonly mode = "remote" as const;
  private disposed = false;
  private workspaceDestruction: Promise<void> | undefined;

  constructor(
    private readonly provider: HostedSandboxProvider,
    private readonly workspace: SandboxWorkspace,
    private readonly closeProvider: boolean
  ) {}

  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    const caller = command; command = ownRunCommand(command); const timeoutMs = command.timeoutMs === 0 ? NO_LIMIT_MS : command.timeoutMs; // the request as the caller set it
    const result = await this.provider.exec(this.workspace, {
      command: command.command,
      ...(command.args === undefined ? {} : { args: command.args }),
      ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(command.maxOutputBytes === undefined ? {} : { maxOutputBytes: Math.min(command.maxOutputBytes, this.provider.maxOutputBytes) }),
      ...(command.env === undefined ? {} : { env: command.env }),
      ...(command.stdin === undefined ? {} : { stdin: command.stdin }),
      ...(command.signal === undefined ? {} : { signal: command.signal })
    });
    // The hosted exec returns when the command ends: chunk callbacks fire once, with the whole stream.
    if (result.stdout.length > 0 && command.onStdoutChunk !== undefined) await Reflect.apply(command.onStdoutChunk, caller, [result.stdout]);
    if (result.stderr.length > 0 && command.onStderrChunk !== undefined) await Reflect.apply(command.onStderrChunk, caller, [result.stderr]);
    // A stream past the exec's output cap holds only its start; say how much the command really wrote.
    const stdoutTotalBytes = result.truncated ? writtenBytes(result.evidence.metadata?.["stdoutBytes"], result.stdout) : undefined;
    const stderrTotalBytes = result.truncated && ownField(result, "cancelled") !== true
      ? writtenBytes(result.evidence.metadata?.["stderrBytes"], result.stderr)
      : undefined;
    return {
      exitCode: result.timedOut ? 1 : result.exitCode,
      stdout: result.stdout,
      stderr: ownField(result, "cancelled") === true ? "Command cancelled." : result.stderr,
      timedOut: result.timedOut,
      ...(result.truncated ? { truncated: true } : {}),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(ownField(result, "cancelled") === true ? { cancelled: true } : {}),
      ...(stdoutTotalBytes !== undefined ? { stdoutTotalBytes } : {}),
      ...(stderrTotalBytes !== undefined ? { stderrTotalBytes } : {})
    };
  }

  async readFile(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readFileBytes(path));
  }

  async readFileBytes(path: string, maxBytes?: number): Promise<Uint8Array> {
    const bytes = await (await this.provider.files(this.workspace)).read(path);
    return maxBytes === undefined ? bytes : bytes.subarray(0, maxBytes);
  }

  async writeFile(path: string, content: string): Promise<void> {
    await (await this.provider.files(this.workspace)).write(path, new TextEncoder().encode(content));
  }

  async listFiles(path: string): Promise<string[]> {
    return (await this.provider.files(this.workspace)).list(path);
  }

  async deleteFile(path: string): Promise<void> {
    await (await this.provider.files(this.workspace)).remove(path);
  }

  async dispose(): Promise<void> {
    try {
      if (!this.disposed) {
        this.disposed = true;
        this.workspaceDestruction = this.provider.destroyWorkspace(this.workspace);
        await this.workspaceDestruction;
      } else if (this.closeProvider) {
        // Do not delete the machine during an earlier dispose's workspace cleanup; that caller reports its error.
        await this.workspaceDestruction?.catch(() => undefined);
      }
    } finally {
      if (this.closeProvider) await this.provider.close();
    }
  }
}

/** The bytes a command wrote to a stream, when the exec reported more than it kept. */
function writtenBytes(reported: unknown, kept: string): number | undefined {
  return typeof reported === "number" && reported > Buffer.byteLength(kept, "utf8") ? reported : undefined;
}

/** Open one workspace on `provider` and return it as an agent-tool {@link Sandbox}. */
export async function createHostedSandbox(provider: HostedSandboxProvider, options: HostedSandboxOptions = {}): Promise<Sandbox> {
  const workspace = await provider.createWorkspace({
    ...(ownField(options, "files") === undefined ? {} : { files: ownField(options, "files")! }),
    ...(ownField(options, "label") === undefined ? {} : { label: ownField(options, "label")! })
  });
  return new HostedAgentSandbox(provider, workspace, ownField(options, "closeProvider") === true);
}

/** A Daytona machine as an agent-tool `Sandbox`. `dispose()` deletes the machine. */
export async function createDaytonaSandbox(
  options: DaytonaOptions & Omit<HostedSandboxProviderOptions, "backend"> & Omit<HostedSandboxOptions, "closeProvider"> = {}
): Promise<Sandbox> {
  const provider = createDaytonaSandboxProvider(options);
  try {
    return await createHostedSandbox(provider, { ...ownOptionCopy(options, HOSTED_SANDBOX_BUILDER_FIELDS), closeProvider: true });
  } catch (error) {
    await provider.close().catch(() => undefined);
    throw error;
  }
}

/** An E2B machine as an agent-tool `Sandbox`. `dispose()` deletes the machine. */
export async function createE2BSandbox(
  options: E2BOptions & Omit<HostedSandboxProviderOptions, "backend"> & Omit<HostedSandboxOptions, "closeProvider"> = {}
): Promise<Sandbox> {
  const provider = createE2BSandboxProvider(options);
  try {
    return await createHostedSandbox(provider, { ...ownOptionCopy(options, HOSTED_SANDBOX_BUILDER_FIELDS), closeProvider: true });
  } catch (error) {
    await provider.close().catch(() => undefined);
    throw error;
  }
}
// PPOLL-SANDBOX-b: the request and the options as the caller set them (own-request.ts, own-fields.ts).
import { ownField } from "./own-fields.js";
import { ownOptionCopy, ownRunCommand, type EveryField } from "./own-request.js";
/**
 * The fields of {@link HostedSandboxOptions} `createDaytonaSandbox` and `createE2BSandbox` take from their options (they set
 * `closeProvider` themselves), copied as the caller set them: own, class or base object (PPOLL-SANDBOX-b).
 */
const HOSTED_SANDBOX_BUILDER_FIELDS = ["files", "label"] as const satisfies readonly (keyof HostedSandboxOptions)[];
const sandboxBuilderFieldsComplete: EveryField<Omit<HostedSandboxOptions, "closeProvider">, typeof HOSTED_SANDBOX_BUILDER_FIELDS> = true;
void sandboxBuilderFieldsComplete;
