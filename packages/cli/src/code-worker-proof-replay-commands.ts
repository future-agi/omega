export function codeWorkerReleaseServerUrlFromArgs(args: readonly string[]): string | undefined {
  const serverUrl = valueAfter(args, "--release-server") ??
    valueAfter(args, "--release-api-server") ??
    valueAfter(args, "--release-control-plane");
  return serverUrl !== undefined ? serverUrl.replace(/\/+$/, "") : undefined;
}

export function codeWorkerReleaseServerApiKeyEnvFromArgs(args: readonly string[]): string | undefined {
  return valueAfter(args, "--release-server-api-key-env") ??
    valueAfter(args, "--release-api-key-env");
}

export function codeWorkerProofReleaseGateCommand(input: {
  readonly recordId: string;
  readonly storePath: string;
  readonly releaseEvidencePath?: string;
  readonly serverUrl?: string;
  readonly releaseServerUrl?: string;
  readonly releaseServerApiKeyEnv?: string;
}): string {
  const releaseServerArgs = codeWorkerReleaseServerCommandArgs(input);
  if (input.releaseEvidencePath !== undefined) {
    return `omega release create --spec omega.agent.json${releaseServerArgs} --delegated-work-release-evidence ${shellQuote(input.releaseEvidencePath)} --require-delegated-work-ready --json`;
  }
  const source = input.serverUrl !== undefined
    ? `--delegated-work-server ${shellQuote(input.serverUrl)}`
    : `--delegated-work-store ${shellQuote(input.storePath)}`;
  return `omega release create --spec omega.agent.json${releaseServerArgs} --delegated-work-record-id ${shellQuote(input.recordId)} ${source} --require-delegated-work-ready --json`;
}

export function codeWorkerProofSpeechProviderReplayArgs(args: readonly string[]): string {
  const flags = [
    "--env-file",
    "--speech-provider",
    "--speech-provider-id",
    "--speech-base-url",
    "--speech-api-key-env",
    "--speech-transcribe-model",
    "--speech-model",
    "--speech-voice",
    "--speech-min-chunk-bytes",
    "--speech-utterance",
    "--speech-pcm-sample-rate",
    "--speech-pcm-channels",
    "--speech-min-silence-ms",
    "--speech-max-utterance-ms"
  ];
  const parts = flags.flatMap((flag) => {
    const value = valueAfter(args, flag);
    return value !== undefined ? [flag, shellQuote(value)] : [];
  });
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

export function codeWorkerProofSpeechProviderConfigRequested(args: readonly string[]): boolean {
  return hasAnyValueFlag(args, [
    "--speech-provider",
    "--speech-base-url",
    "--speech-provider-id",
    "--speech-transcribe-model",
    "--speech-model",
    "--speech-voice"
  ]);
}

export function codeWorkerProofSourceCommandArgs(input: {
  readonly storePath: string;
  readonly mailboxStorePath: string;
  readonly sessionId: string;
  readonly proofServerUrl?: string;
  readonly proofServerApiKeyEnv?: string;
  readonly proofRecordId?: string;
  readonly proofSource?: string;
  readonly proofTags?: readonly string[];
}): string {
  return prefixedCommandArgs([
    ...(input.proofServerUrl !== undefined
      ? [
          `--server ${shellQuote(input.proofServerUrl)}`,
          ...(input.proofServerApiKeyEnv !== undefined ? [`--server-api-key-env ${shellQuote(input.proofServerApiKeyEnv)}`] : [])
        ]
      : [
          `--store ${shellQuote(input.storePath)}`,
          `--mailbox-store ${shellQuote(input.mailboxStorePath)}`
        ]),
    `--mailbox-session-id ${shellQuote(input.sessionId)}`,
    ...(input.proofRecordId !== undefined ? [`--proof-record-id ${shellQuote(input.proofRecordId)}`] : []),
    ...(input.proofSource !== undefined ? [`--proof-source ${shellQuote(input.proofSource)}`] : []),
    ...uniqueText(input.proofTags ?? []).map((tag) => `--proof-tag ${shellQuote(tag)}`)
  ].join(" "));
}

export function codeWorkerPrototypeReleaseGateCommand(input: {
  readonly prototypeReadinessPath: string;
  readonly requireNoUiPrototypeReady?: boolean;
  readonly releaseServerUrl?: string;
  readonly releaseServerApiKeyEnv?: string;
}): string {
  const requiredArg = input.requireNoUiPrototypeReady === true
    ? " --require-no-ui-prototype-ready"
    : " --require-prototype-ready";
  return `omega release create --spec omega.agent.json${codeWorkerReleaseServerCommandArgs(input)} --prototype-readiness ${shellQuote(input.prototypeReadinessPath)}${requiredArg} --json`;
}

export function codeWorkerReleaseServerCommandArgs(input: {
  readonly releaseServerUrl?: string;
  readonly releaseServerApiKeyEnv?: string;
}): string {
  return prefixedCommandArgs([
    ...(input.releaseServerUrl !== undefined ? [`--release-server ${shellQuote(input.releaseServerUrl)}`] : []),
    ...(input.releaseServerApiKeyEnv !== undefined ? [`--release-server-api-key-env ${shellQuote(input.releaseServerApiKeyEnv)}`] : [])
  ].join(" "));
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function hasAnyValueFlag(args: readonly string[], flags: readonly string[]): boolean {
  return flags.some((flag) => valueAfter(args, flag) !== undefined);
}

function prefixedCommandArgs(args: string): string {
  return args.length > 0 ? ` ${args}` : "";
}

function shellQuote(value: string): string {
  return value.includes(" ") ? `"${value.replace(/"/g, "\\\"")}"` : value;
}

function uniqueText(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}
