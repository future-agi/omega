// The Google speech provider against a stand-in for Google's endpoints. Nothing leaves the machine.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { throwawayKeyFile } from "../../gaps/gap-work/media/vertex-fake.ts";
import { main } from "./google-speech.ts";

test("Google speech provider: one token, the synthesize and recognize endpoints, the transcript", async () => {
  const urls: string[] = [];
  const previousFetch = globalThis.fetch;
  const previousCreds = process.env.OMEGA_VERTEX_CREDS;
  process.env.OMEGA_VERTEX_CREDS = throwawayKeyFile();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "ya29.test", expires_in: 3600 });
    if (url === "https://speech.googleapis.com/v1/speech:recognize") {
      return Response.json({ results: [{ alternatives: [{ transcript: "is the branch open" }] }] });
    }
    if (url === "https://texttospeech.googleapis.com/v1/text:synthesize") {
      return Response.json({ audioContent: Buffer.from("mp3-bytes").toString("base64") });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    const turn = await main(new Uint8Array([1, 2, 3]));
    assert.equal(turn.transcript, "is the branch open");
    assert.equal(turn.responseText, "You asked: is the branch open");
    assert.equal(new TextDecoder().decode(turn.responseAudio), "mp3-bytes");
    assert.deepEqual(urls, [
      "https://oauth2.googleapis.com/token",
      "https://speech.googleapis.com/v1/speech:recognize",
      "https://texttospeech.googleapis.com/v1/text:synthesize"
    ]);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousCreds === undefined) delete process.env.OMEGA_VERTEX_CREDS;
    else process.env.OMEGA_VERTEX_CREDS = previousCreds;
  }
});

// What the Google pages must say, since the only evidence is fixtures: no live Google call has been made.
const repoFile = (path: string): string => readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8");

const PAGE = "docs/public-docs/integrations/realtime/google-speech.md";
const pageText = (): string => {
  assert.ok(existsSync(new URL(`../../../../${PAGE}`, import.meta.url)), `${PAGE} exists`);
  return repoFile(PAGE);
};

test("the Google speech docs say it was tested against fixtures only, and name the project permission and the speed range", () => {
  const page = pageText();
  assert.match(page, /fixture responses only; no live Google call has been made/);
  assert.match(page, /serviceusage\.services\.use/);
  assert.match(page, /0\.25 to 2\.0/);
  const voice = repoFile("docs/public-docs/integrations/realtime/voice.md");
  const row = voice.split("\n").find((line) => line.startsWith("| Speech-to-text and text-to-speech |")) ?? "";
  assert.match(row, /Google[^|]*fixture/i);
  if (existsSync(new URL("../../../../.changeset/google-speech-provider.md", import.meta.url))) {
    assert.match(repoFile(".changeset/google-speech-provider.md"), /fixture responses only; no live Google call has been made/);
  }
  assert.match(repoFile("packages/core/src/speech-google.ts"), /fixture responses only; no live Google call has been made/);
});

test("google-speech.md is an integration page for vendor google with the required sections in order", () => {
  const lines = pageText().split("\n");
  assert.equal(lines[0], "# Google Cloud speech");
  const meta = lines[1] ?? "";
  assert.match(meta, /^<!-- page: type=integration /);
  assert.match(meta, /\bvendor=google\b/);
  const evidence = /\bevidence=([a-z-]+)/.exec(meta)?.[1];
  assert.ok(evidence !== undefined && ["ci", "ci-replay", "daemon", "fake-live", "unit"].includes(evidence), `evidence class ${String(evidence)}`);
  const h2s = lines.filter((line) => line.startsWith("## ")).map((line) => line.slice(3).trim());
  assert.deepEqual(h2s, ["At a glance", "When to use", "When not to use", "Set up", "Minimal example", "Options", "Limits", "Related"]);
});

test("voice.md links the Google page and holds no Google section", () => {
  const voice = repoFile("docs/public-docs/integrations/realtime/voice.md");
  assert.doesNotMatch(voice, /^## Use Google Cloud speech$/m);
  assert.doesNotMatch(voice, /#use-google-cloud-speech/);
  assert.match(voice, /\]\(google-speech\.md\)/);
});

test("the known issue about OpenAI-compatible-only speech is gone, and nothing links to it", () => {
  const issues = repoFile("docs/public-docs/help/known-issues.md");
  assert.doesNotMatch(issues, /Only OpenAI-compatible speech is built in/);
  assert.doesNotMatch(repoFile("docs/public-docs/integrations/realtime/voice.md"), /#only-openai-compatible-speech-is-built-in/);
  assert.doesNotMatch(repoFile("docs/public-docs/tutorials/voice-agent.md"), /#only-openai-compatible-speech-is-built-in/);
});

test("NON-RED guard: the voice-turn cookbook README does not link the removed known issue", () => {
  assert.doesNotMatch(repoFile("examples/cookbook/66-voice-turn/README.md"), /#only-openai-compatible-speech-is-built-in/);
});

test("by-vendor.md links the Google speech page inside its Vendors section", () => {
  const page = repoFile("docs/public-docs/integrations/by-vendor.md");
  const start = page.indexOf("\n## Vendors");
  assert.ok(start >= 0, "by-vendor.md has a Vendors section");
  const rest = page.slice(start + 1);
  const next = rest.indexOf("\n## ", 1);
  const section = next < 0 ? rest : rest.slice(0, next);
  assert.match(section, /\]\(realtime\/google-speech\.md\)/);
});

test("the voice-agent tutorial does not say the speech provider speaks only OpenAI's audio API", () => {
  assert.doesNotMatch(repoFile("docs/public-docs/tutorials/voice-agent.md"), /speaks only OpenAI's audio API/);
});

test("the options registry lists OmegaGoogleSpeechProviderOptions, so voice.md's fields table is generated", () => {
  assert.match(repoFile("scripts/docs/options-types.json"), /"id": "OmegaGoogleSpeechProviderOptions"/);
});
