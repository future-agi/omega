// Audio and video deliverable engines: the model's plan is normalized, the media port renders it, and every
// failure of that port degrades HONESTLY (script/storyboard still delivered, marked mediaUnavailable, no fake clip).
// The Gemini plan comes from a scripted model; the media bytes come from a port that returns real bytes we can
// check byte for byte through the data URI, the HTML and the export.

import { describe, expect, it } from "vitest";
import { scriptedModel } from "../../testing/scripted-model.js";
import { audioGenerator } from "./audio/generator.js";
import { videoGenerator } from "./video/generator.js";
import type { AudioPort, GeneratedMedia, VideoPort } from "./types.js";

const BYTES = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
const b64 = Buffer.from(BYTES).toString("base64");

function planModel(json: unknown) {
  return scriptedModel({ id: "plan", turns: [typeof json === "string" ? json : JSON.stringify(json)] });
}

describe("audio deliverable", () => {
  const plan = { title: "Launch <b>promo</b>", mode: "speech", script: "Hello & welcome.", direction: "warm, slow", voice: "Charon" };

  it("renders the speech script through the audio port with the voice, embeds the exact bytes, and exports them", async () => {
    const calls: Array<{ prompt: string; opts: unknown }> = [];
    const audio: AudioPort = {
      id: "port",
      async generateAudio(prompt, opts): Promise<GeneratedMedia> {
        calls.push({ prompt, opts });
        return { bytes: BYTES, mime: "audio/mpeg" };
      }
    };
    const { title, spec } = await audioGenerator.generate({ prompt: "a promo" } as never, { gemini: planModel(plan), audio } as never);
    expect(title).toBe("Launch <b>promo</b>");
    expect(calls).toEqual([{ prompt: "Hello & welcome.", opts: { kind: "speech", voice: "Charon" } }]);
    expect(spec.clip).toEqual({ dataUri: `data:audio/mpeg;base64,${b64}`, mime: "audio/mpeg" });
    expect(spec.metadata?.mediaUnavailable).toBeUndefined();
    const html = audioGenerator.render(spec);
    expect(html).toContain(`<audio controls src="data:audio/mpeg;base64,${b64}"`);
    expect(html).toContain("Launch &lt;b&gt;promo&lt;/b&gt;"); // title is escaped, not injected
    expect(html).toContain("Hello &amp; welcome.");
    const mp3 = await audioGenerator.export(spec, "mp3");
    expect([...mp3.bytes]).toEqual([...BYTES]);
    expect(mp3).toMatchObject({ mime: "audio/mpeg", filename: "launch-b-promo-b.mp3" });
    expect((await audioGenerator.export(spec, "html")).mime).toBe("text/html");
    await expect(audioGenerator.export(spec, "wav")).rejects.toMatchObject({ code: "unsupported_format" });
  });

  it("sends the DIRECTION (not the script) to the port for music", async () => {
    let seen = "";
    const audio: AudioPort = { id: "p", async generateAudio(prompt) { seen = prompt; return { bytes: BYTES, mime: "audio/wav" }; } };
    await audioGenerator.generate({ prompt: "x" } as never, { gemini: planModel({ ...plan, mode: "music", direction: "lofi piano" }), audio } as never);
    expect(seen).toBe("lofi piano");
  });

  it("degrades honestly when the port throws or is absent: script delivered, no clip, export refuses", async () => {
    const failing: AudioPort = { id: "p", async generateAudio() { throw new Error("quota"); } };
    for (const deps of [{ audio: failing }, {}]) {
      const { spec } = await audioGenerator.generate({ prompt: "a promo" } as never, { gemini: planModel(plan), ...deps } as never);
      expect(spec.clip).toBeUndefined();
      expect(spec.metadata?.mediaUnavailable).toBe(true);
      expect(spec.script).toBe("Hello & welcome.");
      expect(audioGenerator.render(spec)).toContain("Audio rendering unavailable");
      await expect(audioGenerator.export(spec, "mp3")).rejects.toMatchObject({ code: "unsupported_format" });
    }
  });

  it("repairs a garbage plan from the brief: derived title, speech mode, default direction, no voice", async () => {
    const brief = "x".repeat(80);
    const { title, spec } = await audioGenerator.generate({ prompt: brief } as never, { gemini: planModel("I cannot do JSON"), } as never);
    expect(title).toBe(`${"x".repeat(57)}…`);
    expect(spec).toMatchObject({ mode: "speech", script: "", direction: `Clear, professional speech for: ${brief}` });
    expect(spec.voice).toBeUndefined();
    const fenced = await audioGenerator.generate({ prompt: "b" } as never, { gemini: planModel("```json\n" + JSON.stringify({ title: "T", mode: "jazz" }) + "\n```") } as never);
    expect(fenced.spec.mode).toBe("speech"); // an unknown mode is speech, not a crash
  });
});

describe("video deliverable", () => {
  const plan = {
    title: "Ocean", logline: "A day at sea", script: "Narration",
    shots: [
      { description: "Wide", prompt: "Wide shot of waves", durationSeconds: 4 },
      { description: "Skipped: no prompt", prompt: "  " },
      { prompt: "Close on foam" },
      ...Array.from({ length: 8 }, (_, i) => ({ prompt: `extra ${i}` }))
    ]
  };

  it("keeps only shots that have a prompt (max 6, renumbered), renders the FIRST shot, and exports the exact clip bytes", async () => {
    const calls: Array<{ prompt: string; opts: unknown }> = [];
    const video: VideoPort = {
      id: "v",
      async generateVideo(prompt, opts): Promise<GeneratedMedia> { calls.push({ prompt, opts }); return { bytes: BYTES, mime: "video/mp4" }; }
    };
    const { spec } = await videoGenerator.generate({ prompt: "ocean" } as never, { gemini: planModel(plan), video } as never);
    expect(spec.shots.map((s) => [s.n, s.prompt])).toEqual([[1, "Wide shot of waves"], [2, "Close on foam"], [3, "extra 0"], [4, "extra 1"], [5, "extra 2"], [6, "extra 3"]]);
    expect(spec.shots[1]?.description).toBe("Shot 2");
    expect(calls).toEqual([{ prompt: "Wide shot of waves", opts: { durationSeconds: 4 } }]);
    expect(spec.clip?.dataUri).toBe(`data:video/mp4;base64,${b64}`);
    const html = videoGenerator.render(spec);
    expect(html).toContain("<video controls");
    expect(html).toContain("Shot 1 · 4s");
    expect([...(await videoGenerator.export(spec, "mp4")).bytes]).toEqual([...BYTES]);
    await expect(videoGenerator.export(spec, "gif")).rejects.toMatchObject({ code: "unsupported_format" });
  });

  it("degrades honestly when Veo fails or is absent, and invents a establishing shot for an empty plan", async () => {
    const failing: VideoPort = { id: "v", async generateVideo() { throw new Error("operation timed out"); } };
    for (const deps of [{ video: failing }, {}]) {
      const { spec } = await videoGenerator.generate({ prompt: "ocean" } as never, { gemini: planModel(plan), ...deps } as never);
      expect(spec.clip).toBeUndefined();
      expect(spec.metadata?.mediaUnavailable).toBe(true);
      expect(spec.shots.length).toBe(6);
      expect(videoGenerator.render(spec)).toContain("Video rendering unavailable");
      await expect(videoGenerator.export(spec, "mp4")).rejects.toMatchObject({ code: "unsupported_format" });
    }
    const calls: string[] = [];
    const video: VideoPort = { id: "v", async generateVideo(p) { calls.push(p); return { bytes: BYTES, mime: "video/mp4" }; } };
    const empty = await videoGenerator.generate({ prompt: "a quiet harbor" } as never, { gemini: planModel("{}"), video } as never);
    expect(empty.spec.shots).toEqual([{ n: 1, description: "Establishing shot", prompt: "Cinematic establishing shot for: a quiet harbor" }]);
    expect(calls).toEqual(["Cinematic establishing shot for: a quiet harbor"]);
    expect(empty.title).toBe("a quiet harbor");
  });
});
