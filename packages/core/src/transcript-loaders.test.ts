import { expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The module is imported inside each test so a missing module fails that test by name, not at collection.
const load = () => import("./transcript-loaders.js");

const VIDEO = "dQw4w9WgXcQ";

interface Recorded { url: string; headers: Record<string, string> }

function textResponse(body: string, status = 200, url = ""): {
  status: number; url: string; headers: { get(name: string): string | null }; body: ReadableStream<Uint8Array> | null;
} {
  const bytes = new TextEncoder().encode(body);
  return {
    status, url, headers: { get: () => null },
    body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } })
  };
}

const EN_URL = "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ\\u0026lang=en";
const ENGB_URL = "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ\\u0026lang=en-GB";
const DE_URL = "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ\\u0026lang=de";

function watchPage(tracks: string, details = `{"videoId":"${VIDEO}","title":"Fixture title","lengthSeconds":"212","author":"Fixture author"}`): string {
  const tracksPart = tracks === "" ? "" : `"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":${tracks}}},`;
  return `<html><script>var data = {${tracksPart}"videoDetails":${details},"other":"}]"};</script></html>`;
}

const DEFAULT_TRACKS = `[{"baseUrl":"${EN_URL}","name":{"simpleText":"English (auto-generated)"},"languageCode":"en","kind":"asr"},`
  + `{"baseUrl":"${ENGB_URL}","name":{"runs":[{"text":"English (UK)"}]},"languageCode":"en-GB"},`
  + `{"baseUrl":"${DE_URL}","name":{"simpleText":"Deutsch"},"languageCode":"de"}]`;

const JSON3 = JSON.stringify({
  events: [
    { tStartMs: 0, dDurationMs: 2500, segs: [{ utf8: "Hello" }, { utf8: " world" }] },
    { tStartMs: 2500, aAppend: 1, segs: [{ utf8: "\n" }] },
    { tStartMs: 65_000, dDurationMs: 3000, segs: [{ utf8: "second line" }] },
    { tStartMs: 3_725_000, dDurationMs: 1000, segs: [{ utf8: "late line" }] }
  ]
});

function fixtureFetch(page: string, calls: Recorded[], segments = JSON3) {
  return async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, headers: init.headers });
    if (url.startsWith("https://www.youtube.com/watch")) return textResponse(page);
    return textResponse(segments);
  };
}

it("parses a video id from a bare id and from watch, youtu.be, shorts and embed URLs", async () => {
  const { parseYouTubeVideoId } = await load();
  for (const input of [
    VIDEO,
    `https://www.youtube.com/watch?v=${VIDEO}`,
    `https://youtube.com/watch?v=${VIDEO}&t=30s`,
    `https://m.youtube.com/watch?v=${VIDEO}`,
    `https://music.youtube.com/watch?v=${VIDEO}`,
    `https://youtu.be/${VIDEO}`,
    `https://youtu.be/${VIDEO}?si=abc`,
    `https://www.youtube.com/shorts/${VIDEO}`,
    `https://www.youtube.com/embed/${VIDEO}`,
    `https://www.youtube.com/live/${VIDEO}`
  ]) expect(parseYouTubeVideoId(input)).toBe(VIDEO);
});

it("refuses a non-YouTube URL or a malformed id with invalid_input", async () => {
  const { parseYouTubeVideoId, TranscriptLoaderError } = await load();
  for (const input of [
    "", "short", "dQw4w9WgXc!", `${VIDEO}x`, `https://example.com/watch?v=${VIDEO}`, `https://evil-youtube.com/watch?v=${VIDEO}`,
    `https://www.youtube.com.evil.test/watch?v=${VIDEO}`, `https://www.youtube.com/watch?v=bad`, `https://www.youtube.com/user/${VIDEO}`,
    `https://youtu.be/${VIDEO}/extra`, `ftp://youtu.be/${VIDEO}`, `https://www.youtube.com/watch?v=${VIDEO}${"a".repeat(2100)}`, 42
  ]) {
    let caught: unknown;
    try { parseYouTubeVideoId(input as string); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(TranscriptLoaderError);
    expect((caught as { code: string }).code).toBe("invalid_input");
    expect((caught as { kind: string }).kind).toBe("youtube");
    expect((caught as Error).message).not.toContain("evil");
  }
});

it("loads the preferred language and puts video info in metadata", async () => {
  const { loadYouTubeTranscript } = await load();
  const calls: Recorded[] = [];
  const docs = await loadYouTubeTranscript(`https://youtu.be/${VIDEO}`, { fetch: fixtureFetch(watchPage(DEFAULT_TRACKS), calls) });
  expect(docs).toHaveLength(1);
  expect(docs[0]!.metadata).toEqual({
    source: `https://www.youtube.com/watch?v=${VIDEO}`, videoId: VIDEO, language: "en-GB", languageName: "English (UK)", generated: false,
    title: "Fixture title", author: "Fixture author", lengthSeconds: 212
  });
  expect(calls[0]!.url).toBe(`https://www.youtube.com/watch?v=${VIDEO}`);
  const trackUrl = new URL(calls[1]!.url);
  expect(trackUrl.searchParams.get("fmt")).toBe("json3");
  expect(trackUrl.searchParams.get("lang")).toBe("en-GB");
  const plain = await loadYouTubeTranscript(VIDEO, { fetch: fixtureFetch(watchPage(DEFAULT_TRACKS), []), includeVideoInfo: false });
  expect(Object.keys(plain[0]!.metadata).sort()).toEqual(["generated", "language", "languageName", "source", "videoId"]);
});

it("prefers a manual track over a generated one and falls back to any language when allowed", async () => {
  const { loadYouTubeTranscript } = await load();
  const both = `[{"baseUrl":"${EN_URL}","name":{"simpleText":"English (auto-generated)"},"languageCode":"en","kind":"asr"},`
    + `{"baseUrl":"${ENGB_URL}","name":{"simpleText":"English"},"languageCode":"en-GB"}]`;
  const manual = await loadYouTubeTranscript(VIDEO, { fetch: fixtureFetch(watchPage(both), []) });
  expect(manual[0]!.metadata).toMatchObject({ language: "en-GB", generated: false });
  const generated = await loadYouTubeTranscript(VIDEO, { fetch: fixtureFetch(watchPage(both), []), preferManual: false });
  expect(generated[0]!.metadata).toMatchObject({ language: "en", generated: true });
  const onlyGenerated = await loadYouTubeTranscript(VIDEO, { fetch: fixtureFetch(watchPage(both), []), allowGenerated: false });
  expect(onlyGenerated[0]!.metadata).toMatchObject({ language: "en-GB" });
  const german = `[{"baseUrl":"${DE_URL}","name":{"simpleText":"Deutsch"},"languageCode":"de"}]`;
  const fallback = await loadYouTubeTranscript(VIDEO, { fetch: fixtureFetch(watchPage(german), []) });
  expect(fallback[0]!.metadata).toMatchObject({ language: "de", languageName: "Deutsch" });
});

it("fails with language_unavailable listing the available codes when fallback is false", async () => {
  const { loadYouTubeTranscript } = await load();
  const german = `[{"baseUrl":"${DE_URL}","name":{"simpleText":"Deutsch"},"languageCode":"de"},`
    + `{"baseUrl":"${EN_URL.replace("en", "fr")}","name":{"simpleText":"Francais"},"languageCode":"fr"}]`;
  let caught: unknown;
  try { await loadYouTubeTranscript(VIDEO, { fetch: fixtureFetch(watchPage(german), []), fallbackToAnyLanguage: false }); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ code: "language_unavailable", kind: "youtube", availableLanguages: ["de", "fr"] });
});

it("timestamps true prefixes each line and timestamps false gives plain text", async () => {
  const { loadYouTubeTranscript } = await load();
  const withStamps = await loadYouTubeTranscript(VIDEO, { fetch: fixtureFetch(watchPage(DEFAULT_TRACKS), []) });
  expect(withStamps[0]!.pageContent).toBe("[0:00] Hello world\n[1:05] second line\n[1:02:05] late line");
  const plain = await loadYouTubeTranscript(VIDEO, { fetch: fixtureFetch(watchPage(DEFAULT_TRACKS), []), timestamps: false });
  expect(plain[0]!.pageContent).toBe("Hello world second line late line");
});

it("chunkSeconds splits into documents with start times and a t= source URL", async () => {
  const { loadYouTubeTranscript } = await load();
  const docs = await loadYouTubeTranscript(VIDEO, { fetch: fixtureFetch(watchPage(DEFAULT_TRACKS), []), chunkSeconds: 60 });
  expect(docs.map((doc) => doc.pageContent)).toEqual(["[0:00] Hello world", "[1:05] second line", "[1:02:05] late line"]);
  expect(docs.map((doc) => doc.metadata.startSeconds)).toEqual([0, 65, 3725]);
  expect(docs.map((doc) => doc.metadata.endSeconds)).toEqual([2.5, 68, 3726]);
  expect(docs.map((doc) => doc.metadata.startTimestamp)).toEqual(["0:00", "1:05", "1:02:05"]);
  expect(docs.map((doc) => doc.metadata.source)).toEqual([
    `https://www.youtube.com/watch?v=${VIDEO}&t=0s`, `https://www.youtube.com/watch?v=${VIDEO}&t=65s`, `https://www.youtube.com/watch?v=${VIDEO}&t=3725s`
  ]);
  expect(docs[1]!.metadata).toMatchObject({ videoId: VIDEO, language: "en-GB", title: "Fixture title" });
  const wide = await loadYouTubeTranscript(VIDEO, { fetch: fixtureFetch(watchPage(DEFAULT_TRACKS), []), chunkSeconds: 3600 });
  expect(wide).toHaveLength(2);
});

it("the watch-page source reads caption tracks and json3 segments through the injected fetch", async () => {
  const { youtubeWatchPageSource } = await load();
  const calls: Recorded[] = [];
  const source = youtubeWatchPageSource({ fetch: fixtureFetch(watchPage(DEFAULT_TRACKS), calls), userAgent: "fixture-agent" });
  const listing = await source.listTracks(VIDEO, {});
  expect(listing).toEqual({
    tracks: [
      { languageCode: "en", name: "English (auto-generated)", generated: true, url: "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en" },
      { languageCode: "en-GB", name: "English (UK)", generated: false, url: "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en-GB" },
      { languageCode: "de", name: "Deutsch", generated: false, url: "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=de" }
    ],
    title: "Fixture title", author: "Fixture author", lengthSeconds: 212
  });
  expect(calls[0]!.headers["user-agent"]).toBe("fixture-agent");
  const segments = await source.fetchSegments(listing.tracks[0]!, {});
  expect(segments).toEqual([
    { text: "Hello world", start: 0, duration: 2.5 },
    { text: "second line", start: 65, duration: 3 },
    { text: "late line", start: 3725, duration: 1 }
  ]);
  expect(calls).toHaveLength(2);
  expect(new URL(calls[1]!.url).searchParams.get("fmt")).toBe("json3");
});

it("refuses a caption track URL that is not https on a YouTube host without fetching it", async () => {
  const { youtubeWatchPageSource, TranscriptLoaderError } = await load();
  for (const url of [
    "http://www.youtube.com/api/timedtext?v=x", "https://example.com/api/timedtext?v=x", "https://notyoutube.com/api/timedtext",
    "https://youtube.com.evil.test/api/timedtext", "not a url", "https://user:pass@evil.test/x"
  ]) {
    const calls: Recorded[] = [];
    const source = youtubeWatchPageSource({ fetch: fixtureFetch("", calls) });
    let caught: unknown;
    try { await source.fetchSegments({ languageCode: "en", name: "English", generated: false, url }, {}); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(TranscriptLoaderError);
    expect(caught).toMatchObject({ code: "invalid_response", kind: "youtube" });
    expect(calls).toHaveLength(0);
  }
});

it("an over-cap watch page fails with too_large before parsing", async () => {
  const { loadYouTubeTranscript } = await load();
  const page = watchPage(DEFAULT_TRACKS) + "x".repeat(5000);
  let caught: unknown;
  try { await loadYouTubeTranscript(VIDEO, { fetch: fixtureFetch(page, []), maxBytes: 1000 }); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ code: "too_large", kind: "youtube" });
});

it("a video with no caption tracks fails with no_transcript", async () => {
  const { loadYouTubeTranscript } = await load();
  for (const page of [watchPage(""), watchPage("[]")]) {
    let caught: unknown;
    try { await loadYouTubeTranscript(VIDEO, { fetch: fixtureFetch(page, []) }); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: "no_transcript", kind: "youtube" });
  }
  let missing: unknown;
  try { await loadYouTubeTranscript(VIDEO, { fetch: fixtureFetch("<html>gone</html>", []) }); } catch (error) { missing = error; }
  expect(missing).toMatchObject({ code: "not_found", kind: "youtube" });
  let status: unknown;
  try { await loadYouTubeTranscript(VIDEO, { fetch: async () => textResponse("denied", 429) }); } catch (error) { status = error; }
  expect(status).toMatchObject({ code: "fetch_failed", status: 429 });
});

const WAV = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);

function speechStub(result: { text: string; raw?: unknown }, seen: Record<string, unknown>[] = []) {
  return {
    id: "stub-speech", supports: ["audio", "text"] as const,
    async transcribe(input: Record<string, unknown>) { seen.push(input); return result; },
    async synthesize() { throw new Error("not used"); }
  };
}

it("audio loader sends the bytes, model and language to the speech provider and returns one document", async () => {
  const { loadAudioTranscript } = await load();
  const seen: Record<string, unknown>[] = [];
  const docs = await loadAudioTranscript(WAV, {
    speech: speechStub({ text: "  spoken words \n" }, seen), model: "fixture-model", language: "en", prompt: "names", filename: "talk.mp3"
  });
  expect(docs).toEqual([{ pageContent: "spoken words", metadata: { speechProviderId: "stub-speech", model: "fixture-model", language: "en", hasTimestamps: false } }]);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ filename: "talk.mp3", mimeType: "audio/mpeg", model: "fixture-model", language: "en", prompt: "names" });
  expect(Array.from(seen[0]!.audio as Uint8Array)).toEqual(Array.from(WAV));
  const dir = await mkdtemp(join(tmpdir(), "transcript-loader-"));
  try {
    const path = join(dir, "clip.m4a");
    await writeFile(path, WAV);
    const fromPath = await loadAudioTranscript(path, { speech: speechStub({ text: "from a file" }, seen) });
    expect(fromPath[0]!.metadata).toMatchObject({ source: path, speechProviderId: "stub-speech" });
    expect(seen[1]).toMatchObject({ filename: "clip.m4a", mimeType: "audio/mp4" });
    expect(seen[1]).not.toHaveProperty("model");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("audio loader keeps segment timestamps when the provider's raw result has them", async () => {
  const { loadAudioTranscript } = await load();
  const raw = { segments: [{ start: 0, end: 4, text: " first " }, { start: 4, end: 70, text: "second" }, { start: 70, end: 75, text: "third" }] };
  const docs = await loadAudioTranscript(WAV, { speech: speechStub({ text: "first second third", raw }), source: "fixture-recording" });
  expect(docs).toHaveLength(1);
  expect(docs[0]!.pageContent).toBe("[0:00] first\n[0:04] second\n[1:10] third");
  expect(docs[0]!.metadata).toMatchObject({ source: "fixture-recording", hasTimestamps: true });
  const chunks = await loadAudioTranscript(WAV, { speech: speechStub({ text: "x", raw }), chunkSeconds: 60 });
  expect(chunks.map((doc) => doc.pageContent)).toEqual(["[0:00] first\n[0:04] second", "[1:10] third"]);
  expect(chunks.map((doc) => doc.metadata.startSeconds)).toEqual([0, 70]);
  const plain = await loadAudioTranscript(WAV, { speech: speechStub({ text: "x", raw }), timestamps: false });
  expect(plain[0]!.pageContent).toBe("first second third");
});

it("audio loader refuses a file over maxBytes before reading it", async () => {
  const { loadAudioTranscript } = await load();
  const dir = await mkdtemp(join(tmpdir(), "transcript-loader-"));
  try {
    const path = join(dir, "big.wav");
    await writeFile(path, new Uint8Array(4096));
    const seen: Record<string, unknown>[] = [];
    let caught: unknown;
    try { await loadAudioTranscript(path, { speech: speechStub({ text: "x" }, seen), maxBytes: 1024 }); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: "too_large", kind: "audio" });
    expect((caught as Error).message).not.toContain(dir);
    expect(seen).toHaveLength(0);
    let bytes: unknown;
    try { await loadAudioTranscript(new Uint8Array(4096), { speech: speechStub({ text: "x" }, seen), maxBytes: 1024 }); } catch (error) { bytes = error; }
    expect(bytes).toMatchObject({ code: "too_large", kind: "audio" });
    let missing: unknown;
    try { await loadAudioTranscript(join(dir, "absent.wav"), { speech: speechStub({ text: "x" }, seen) }); } catch (error) { missing = error; }
    expect(missing).toMatchObject({ code: "not_found", kind: "audio" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("a failing speech provider gives transcription_failed with no provider message or cause", async () => {
  const { loadAudioTranscript, TranscriptLoaderError } = await load();
  const speech = { ...speechStub({ text: "" }), async transcribe() { throw new Error("provider said: secret body fixture-secret"); } };
  let caught: unknown;
  try { await loadAudioTranscript(WAV, { speech }); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(TranscriptLoaderError);
  expect(caught).toMatchObject({ code: "transcription_failed", kind: "audio" });
  expect((caught as Error).message).not.toContain("secret");
  expect((caught as Error).cause).toBeUndefined();
  let empty: unknown;
  try { await loadAudioTranscript(WAV, { speech: speechStub({ text: "   " }) }); } catch (error) { empty = error; }
  expect(empty).toMatchObject({ code: "no_transcript", kind: "audio" });
});

it("an out-of-range option throws invalid_option, inherited options are ignored and an aborted signal stops before any call", async () => {
  const { loadYouTubeTranscript, loadAudioTranscript } = await load();
  const calls: Recorded[] = [];
  const fetch = fixtureFetch(watchPage(DEFAULT_TRACKS), calls);
  for (const options of [{ chunkSeconds: -1 }, { languages: [] }, { languages: ["e"] }, { maxSegments: 0 }, { timeoutMs: 0 }]) {
    let caught: unknown;
    try { await loadYouTubeTranscript(VIDEO, { fetch, ...options } as never); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: "invalid_option", kind: "youtube" });
  }
  let audio: unknown;
  try { await loadAudioTranscript(WAV, { speech: speechStub({ text: "x" }), language: "english" }); } catch (error) { audio = error; }
  expect(audio).toMatchObject({ code: "invalid_option", kind: "audio" });
  let noSpeech: unknown;
  try { await loadAudioTranscript(WAV, {} as never); } catch (error) { noSpeech = error; }
  expect(noSpeech).toMatchObject({ code: "invalid_option", kind: "audio" });
  const inherited = Object.create({ timestamps: false, languages: ["de"], chunkSeconds: 1 }) as Record<string, unknown>;
  inherited.fetch = fetch;
  const docs = await loadYouTubeTranscript(VIDEO, inherited as never);
  expect(docs).toHaveLength(1);
  expect(docs[0]!.pageContent.startsWith("[0:00]")).toBe(true);
  expect(docs[0]!.metadata.language).toBe("en-GB");
  const before = calls.length;
  const controller = new AbortController();
  controller.abort();
  let aborted: unknown;
  try { await loadYouTubeTranscript(VIDEO, { fetch, signal: controller.signal }); } catch (error) { aborted = error; }
  expect(aborted).toMatchObject({ code: "aborted", kind: "youtube" });
  const seen: Record<string, unknown>[] = [];
  let abortedAudio: unknown;
  try { await loadAudioTranscript(WAV, { speech: speechStub({ text: "x" }, seen), signal: controller.signal }); } catch (error) { abortedAudio = error; }
  expect(abortedAudio).toMatchObject({ code: "aborted", kind: "audio" });
  expect(calls.length).toBe(before);
  expect(seen).toHaveLength(0);
});

it("a boolean option that is not true or false throws a TypeError naming the loader and option, not the value", async () => {
  const { loadYouTubeTranscript, loadAudioTranscript } = await load();
  const calls: Recorded[] = [];
  const fetch = fixtureFetch(watchPage(DEFAULT_TRACKS), calls);
  for (const key of ["preferManual", "allowGenerated", "fallbackToAnyLanguage", "timestamps", "includeVideoInfo"]) {
    for (const value of ["yes-secret", 1, null]) {
      let caught: unknown;
      try { await loadYouTubeTranscript(VIDEO, { fetch, [key]: value } as never); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error).message).toBe(`loadYouTubeTranscript: ${key} must be true or false.`);
    }
  }
  expect(calls).toHaveLength(0);
  const seen: Record<string, unknown>[] = [];
  let audio: unknown;
  try { await loadAudioTranscript(WAV, { speech: speechStub({ text: "x" }, seen), timestamps: "yes-secret" } as never); } catch (error) { audio = error; }
  expect(audio).toBeInstanceOf(TypeError);
  expect((audio as Error).message).toBe("loadAudioTranscript: timestamps must be true or false.");
  expect(seen).toHaveLength(0);
  const docs = await loadYouTubeTranscript(VIDEO, { fetch, timestamps: undefined, preferManual: false } as never);
  expect(docs[0]!.pageContent.startsWith("[0:00]")).toBe(true);
  expect(docs[0]!.metadata).toMatchObject({ language: "en", generated: true });
});

it("a class-instance speech provider and YouTube source are accepted with their methods on the prototype", async () => {
  const { loadYouTubeTranscript, loadAudioTranscript } = await load();
  class ClassSource {
    async listTracks() {
      return { tracks: [{ languageCode: "en", name: "English", generated: false, url: "https://www.youtube.com/api/timedtext?v=x" }], title: "Class title" };
    }
    async fetchSegments() { return [{ text: "from a class", start: 0, duration: 1 }]; }
  }
  const docs = await loadYouTubeTranscript(VIDEO, { source: new ClassSource() });
  expect(docs).toEqual([{
    pageContent: "[0:00] from a class",
    metadata: { source: `https://www.youtube.com/watch?v=${VIDEO}`, videoId: VIDEO, language: "en", languageName: "English", generated: false, title: "Class title" }
  }]);
  class ClassSpeech {
    readonly id = "class-speech";
    readonly supports = ["audio", "text"] as const;
    async transcribe() { return { text: "class words" }; }
    async synthesize(): Promise<never> { throw new Error("not used"); }
  }
  const audio = await loadAudioTranscript(WAV, { speech: new ClassSpeech() as never });
  expect(audio).toEqual([{ pageContent: "class words", metadata: { speechProviderId: "class-speech", hasTimestamps: false } }]);
  let missing: unknown;
  try { await loadAudioTranscript(WAV, { speech: { id: "no-method", supports: ["audio"] } as never }); } catch (error) { missing = error; }
  expect(missing).toMatchObject({ code: "invalid_option", kind: "audio" });
});
