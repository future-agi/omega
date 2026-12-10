import { describe, expect, it } from "vitest";
import {
  codeWorkerProofReleaseGateCommand,
  codeWorkerProofSourceCommandArgs,
  codeWorkerProofSpeechProviderConfigRequested,
  codeWorkerProofSpeechProviderReplayArgs,
  codeWorkerPrototypeReleaseGateCommand,
  codeWorkerReleaseServerApiKeyEnvFromArgs,
  codeWorkerReleaseServerCommandArgs,
  codeWorkerReleaseServerUrlFromArgs
} from "./code-worker-proof-replay-commands.js";

describe("code-worker proof replay command helpers", () => {
  it("parses release server flags without carrying trailing slashes", () => {
    expect(codeWorkerReleaseServerUrlFromArgs(["--release-server", "http://127.0.0.1:8787///"])).toBe("http://127.0.0.1:8787");
    expect(codeWorkerReleaseServerUrlFromArgs(["--release-control-plane", "http://omega.local/"])).toBe("http://omega.local");
    expect(codeWorkerReleaseServerApiKeyEnvFromArgs(["--release-api-key-env", "OMEGA_RELEASE_KEY"])).toBe("OMEGA_RELEASE_KEY");
  });

  it("builds delegated-work release gates from evidence files, local stores, or hosted records", () => {
    expect(codeWorkerProofReleaseGateCommand({
      recordId: "proof-record",
      storePath: "stores/delegated work.json",
      releaseEvidencePath: "evidence/proof evidence.json",
      releaseServerUrl: "http://release.local",
      releaseServerApiKeyEnv: "OMEGA_RELEASE_KEY"
    })).toBe("omega release create --spec omega.agent.json --release-server http://release.local --release-server-api-key-env OMEGA_RELEASE_KEY --delegated-work-release-evidence \"evidence/proof evidence.json\" --require-delegated-work-ready --json");

    expect(codeWorkerProofReleaseGateCommand({
      recordId: "proof-record",
      storePath: "stores/delegated work.json"
    })).toBe("omega release create --spec omega.agent.json --delegated-work-record-id proof-record --delegated-work-store \"stores/delegated work.json\" --require-delegated-work-ready --json");

    expect(codeWorkerProofReleaseGateCommand({
      recordId: "proof-record",
      storePath: "ignored.json",
      serverUrl: "http://omega.local"
    })).toBe("omega release create --spec omega.agent.json --delegated-work-record-id proof-record --delegated-work-server http://omega.local --require-delegated-work-ready --json");
  });

  it("preserves speech provider replay handles without literal secrets", () => {
    expect(codeWorkerProofSpeechProviderConfigRequested(["--speech-provider", "audio-compatible"])).toBe(true);
    expect(codeWorkerProofSpeechProviderConfigRequested(["--speech-api-key-env", "OMEGA_SPEECH_KEY"])).toBe(false);
    expect(codeWorkerProofSpeechProviderReplayArgs([
      "--env-file",
      ".env.local",
      "--speech-provider",
      "audio-compatible",
      "--speech-base-url",
      "http://speech local",
      "--speech-api-key-env",
      "OMEGA_SPEECH_KEY"
    ])).toBe(" --env-file .env.local --speech-provider audio-compatible --speech-base-url \"http://speech local\" --speech-api-key-env OMEGA_SPEECH_KEY");
  });

  it("preserves speech utterance replay flags", () => {
    expect(codeWorkerProofSpeechProviderReplayArgs([
      "--speech-utterance", "on", "--speech-pcm-sample-rate", "16000", "--speech-min-silence-ms", "300"
    ])).toBe(" --speech-utterance on --speech-pcm-sample-rate 16000 --speech-min-silence-ms 300");
  });

  it("builds local and hosted proof source args with deduped proof tags", () => {
    expect(codeWorkerProofSourceCommandArgs({
      storePath: "stores/delegated work.json",
      mailboxStorePath: "stores/mailbox.json",
      sessionId: "session one",
      proofRecordId: "proof-record",
      proofSource: "omega cli",
      proofTags: ["code-worker", "code-worker", "prototype"]
    })).toBe(" --store \"stores/delegated work.json\" --mailbox-store stores/mailbox.json --mailbox-session-id \"session one\" --proof-record-id proof-record --proof-source \"omega cli\" --proof-tag code-worker --proof-tag prototype");

    expect(codeWorkerProofSourceCommandArgs({
      storePath: "ignored.json",
      mailboxStorePath: "ignored-mailbox.json",
      sessionId: "session one",
      proofServerUrl: "http://omega.local",
      proofServerApiKeyEnv: "OMEGA_SERVER_KEY"
    })).toBe(" --server http://omega.local --server-api-key-env OMEGA_SERVER_KEY --mailbox-session-id \"session one\"");
  });

  it("builds prototype release gates and release server arg suffixes", () => {
    expect(codeWorkerReleaseServerCommandArgs({
      releaseServerUrl: "http://release.local",
      releaseServerApiKeyEnv: "OMEGA_RELEASE_KEY"
    })).toBe(" --release-server http://release.local --release-server-api-key-env OMEGA_RELEASE_KEY");
    expect(codeWorkerPrototypeReleaseGateCommand({
      prototypeReadinessPath: "out/readiness.json"
    })).toBe("omega release create --spec omega.agent.json --prototype-readiness out/readiness.json --require-prototype-ready --json");
    expect(codeWorkerPrototypeReleaseGateCommand({
      prototypeReadinessPath: "out/readiness.json",
      requireNoUiPrototypeReady: true,
      releaseServerUrl: "http://release.local"
    })).toBe("omega release create --spec omega.agent.json --release-server http://release.local --prototype-readiness out/readiness.json --require-no-ui-prototype-ready --json");
  });
});
