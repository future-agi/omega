import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  checkServeSpeechProviderConformance,
  createServeSpeechProvider,
  loadServeEnvFromArgs
} from "./serve-speech-provider.js";

export interface SpeechProviderCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
}

export async function speechProviderCommand(
  args: readonly string[],
  io: SpeechProviderCommandIo = { stdout: process.stdout }
): Promise<number> {
  const command = args[0];
  if (!command || command === "help" || command === "--help") {
    printSpeechProviderHelp(io);
    return 0;
  }

  if (command !== "check" && command !== "conformance") {
    throw new Error(`Unknown speech-provider command: ${command}`);
  }

  const commandArgs = args.slice(1);
  const env = await loadServeEnvFromArgs(commandArgs, io.env ?? process.env);
  const setup = createServeSpeechProvider(commandArgs, env, {
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {})
  });
  if (setup === undefined) {
    throw new Error("Speech provider config required. Use --speech-provider audio-compatible with --speech-base-url or OMEGA_SPEECH_BASE_URL.");
  }

  const sampleAudioPath = valueAfter(commandArgs, "--sample-audio") ?? valueAfter(commandArgs, "--sample-audio-file");
  const sampleAudioMimeType = valueAfter(commandArgs, "--sample-audio-mime-type") ?? valueAfter(commandArgs, "--mime-type");
  const smokeText = valueAfter(commandArgs, "--smoke-text");
  const report = await checkServeSpeechProviderConformance(setup, {
    requireCredential: hasFlag(commandArgs, "--require-credential"),
    liveSmoke: hasFlag(commandArgs, "--live-smoke"),
    ...(smokeText !== undefined ? { smokeText } : {}),
    ...(sampleAudioPath !== undefined ? { sampleAudio: await readFile(sampleAudioPath) } : {}),
    ...(sampleAudioMimeType !== undefined ? { sampleAudioMimeType } : {}),
    forbiddenSubstrings: forbiddenSubstrings(commandArgs, env, setup.credentialRef)
  });

  const outPath = valueAfter(commandArgs, "--out");
  if (outPath !== undefined) {
    await writeJsonFile(outPath, report);
  }

  if (hasFlag(commandArgs, "--json")) {
    writeJson(io.stdout ?? process.stdout, {
      action: "speech-provider.check",
      status: report.status,
      ready: report.ready,
      providerId: report.providerId,
      kind: report.kind,
      ...(outPath !== undefined ? { out: outPath } : {}),
      report
    });
  } else {
    const stdout = io.stdout ?? process.stdout;
    stdout.write(`Speech provider conformance: ${report.status}\n`);
    stdout.write(`Provider: ${report.providerId}\n`);
    stdout.write(`Ready: ${report.ready ? "yes" : "no"}\n`);
    if (outPath !== undefined) {
      stdout.write(`Report: ${outPath}\n`);
    }
    const failed = report.gates.filter((gate) => gate.status === "failed");
    const warnings = report.gates.filter((gate) => gate.status === "warning");
    if (failed.length > 0) {
      stdout.write(`Failed gates: ${failed.map((gate) => gate.id).join(", ")}\n`);
    }
    if (warnings.length > 0) {
      stdout.write(`Warning gates: ${warnings.map((gate) => gate.id).join(", ")}\n`);
    }
  }

  return hasFlag(commandArgs, "--check") && !report.ready ? 1 : 0;
}

function forbiddenSubstrings(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  credentialRef: string
): string[] {
  const values = new Set<string>();
  const credentialValue = env[credentialRef];
  if (credentialValue !== undefined && credentialValue.length > 0) {
    values.add(credentialValue);
  }
  for (const envName of valuesAfter(args, "--forbidden-substring-env")) {
    const value = env[envName];
    if (value !== undefined && value.length > 0) {
      values.add(value);
    }
  }
  for (const value of valuesAfter(args, "--forbidden-substring")) {
    if (value.length > 0) {
      values.add(value);
    }
  }
  return [...values];
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function writeJson(stdout: Pick<NodeJS.WriteStream, "write">, value: unknown): void {
  stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printSpeechProviderHelp(io: SpeechProviderCommandIo): void {
  (io.stdout ?? process.stdout).write(`omega speech-provider

Commands:
  omega speech-provider check --speech-provider audio-compatible --speech-base-url url [--live-smoke] [--sample-audio audio.wav] [--out .omega/speech-provider-conformance.json] [--check] [--json]

Options:
  --env-file <path>       Load speech provider env vars without printing secret values.
  --speech-provider audio-compatible
  --speech-provider-id <id>
  --speech-base-url <url>
  --speech-api-key-env <name>
  --speech-transcribe-model <name>
  --speech-model <name>
  --speech-voice <name>
  --speech-min-chunk-bytes <n>
  --speech-utterance auto|on|off
  --speech-pcm-sample-rate <hz>
  --speech-pcm-channels <n>
  --speech-min-silence-ms <ms>
  --speech-max-utterance-ms <ms>
  --require-credential    Fail conformance when the credential env ref is missing.
  --live-smoke            Run live streaming synthesis, and transcription when --sample-audio is present.
  --sample-audio <path>   Audio file for live transcription smoke.
  --forbidden-substring-env <name>
                          Repeatable extra env var whose value must not appear in output.
`);
}
