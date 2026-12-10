import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { speechProviderCommand } from "./speech-provider-command.js";

describe("speech-provider CLI command", () => {
  it("writes a redacted conformance report with live synthesis and transcription smoke", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-speech-provider-check-"));
    const sampleAudio = path.join(tmp, "sample.wav");
    const out = path.join(tmp, "speech-provider-conformance.json");
    const secret = "secret-command-speech-key";
    const calls: string[] = [];
    let stdout = "";

    try {
      await writeFile(sampleAudio, new Uint8Array([9, 8, 7]));
      const code = await speechProviderCommand([
        "check",
        "--speech-provider",
        "audio-compatible",
        "--speech-provider-id",
        "command-speech",
        "--speech-base-url",
        "https://speech.command.test/v1",
        "--speech-api-key-env",
        "COMMAND_SPEECH_KEY",
        "--live-smoke",
        "--sample-audio",
        sampleAudio,
        "--out",
        out,
        "--check",
        "--json"
      ], {
        env: { COMMAND_SPEECH_KEY: secret },
        stdout: {
          write(chunk: string) {
            stdout += chunk;
            return true;
          }
        },
        fetch: (async (url: string | URL | Request) => {
          calls.push(String(url));
          if (String(url).endsWith("/audio/speech")) {
            return new Response(new Uint8Array([1, 2, 3, 4]), {
              headers: { "content-type": "audio/wav" }
            });
          }
          return Response.json({ text: "transcribed command" });
        }) as typeof fetch
      });

      const output = JSON.parse(stdout) as {
        readonly status: string;
        readonly ready: boolean;
        readonly report: { readonly providerId: string; readonly liveSmoke: { readonly synthesisAudioBytes: number } };
      };
      const report = JSON.parse(await readFile(out, "utf8")) as {
        readonly protocol: string;
        readonly providerId: string;
        readonly status: string;
        readonly ready: boolean;
        readonly gates: Array<{ readonly id: string; readonly status: string }>;
      };

      expect(code).toBe(0);
      expect(output).toMatchObject({
        status: "passed",
        ready: true,
        report: {
          providerId: "command-speech",
          liveSmoke: {
            synthesisAudioBytes: 4
          }
        }
      });
      expect(report).toMatchObject({
        protocol: "omega-serve-speech-provider-conformance/v0",
        providerId: "command-speech",
        status: "passed",
        ready: true
      });
      expect(report.gates.map((gate) => [gate.id, gate.status])).toContainEqual(["no_secret_output", "passed"]);
      expect(calls).toEqual([
        "https://speech.command.test/v1/audio/speech",
        "https://speech.command.test/v1/audio/transcriptions"
      ]);
      expect(stdout).not.toContain(secret);
      expect(JSON.stringify(report)).not.toContain(secret);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails --check when required credential is missing", async () => {
    let stdout = "";
    const code = await speechProviderCommand([
      "check",
      "--speech-provider",
      "audio-compatible",
      "--speech-base-url",
      "https://speech.command.test/v1",
      "--require-credential",
      "--check",
      "--json"
    ], {
      env: {},
      stdout: {
        write(chunk: string) {
          stdout += chunk;
          return true;
        }
      },
      fetch: (async () => Response.json({ text: "not-called" })) as typeof fetch
    });

    const output = JSON.parse(stdout) as { readonly status: string; readonly ready: boolean };
    expect(code).toBe(1);
    expect(output).toMatchObject({
      status: "failed",
      ready: false
    });
  });
});
