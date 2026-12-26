import { describe, expect, it } from "vitest";
import { createPasteMarkers } from "./paste-markers.js";

const ESC = "\x1b";
const NAME = `${ESC}[>0;276;0c`;
const ON = `${ESC}[?2004;1$y`;
const XTERM = { TERM: "xterm-256color" };

describe("does this terminal mark pastes?", () => {
  it("is unknown until the terminal says yes, and only what comes after the answer counts", () => {
    const markers = createPasteMarkers(XTERM, "linux");
    expect(markers.request()).toBe(`${ESC}[>c${ESC}[?2004$p`);
    expect(markers.read(NAME)).toBeUndefined();
    expect(markers.read("typed before the answer")).toBe("typed before the answer");
    expect(markers.known()).toBe(false);
    expect(markers.read(ON)).toBeUndefined();
    expect(markers.known()).toBe(true);
  });

  it.each([
    ["unknown mode", "0"],
    ["off", "2"],
    ["always off", "4"],
  ])("stays unknown when the terminal answers %s", (_name, value) => {
    const markers = createPasteMarkers(XTERM, "linux");
    markers.request();
    markers.read(NAME);
    expect(markers.read(`${ESC}[?2004;${value}$y`)).toBeUndefined();
    expect(markers.known()).toBe(false);
  });

  it("is unknown again after forget, until the next question is answered", () => {
    const markers = createPasteMarkers(XTERM, "linux");
    markers.request();
    markers.read(NAME);
    markers.read(ON);
    expect(markers.known()).toBe(true);
    markers.forget();
    markers.read(ON);
    expect(markers.known()).toBe(false);
    markers.request();
    markers.read(NAME);
    markers.read(ON);
    expect(markers.known()).toBe(true);
  });

  it.each([
    ["no name", [ON]],
    ["the name after the answer", [ON, NAME]],
    ["a name from before the question", [ON]],
  ])("stays unknown with %s", (name, answers) => {
    const markers = createPasteMarkers(XTERM, "linux");
    if (name.startsWith("a name")) markers.read(NAME);
    markers.request();
    for (const answer of answers) expect(markers.read(answer)).toBeUndefined();
    expect(markers.known()).toBe(false);
  });

  it("takes one answer for one question, in time, and no paste marker for one", () => {
    let at = 0;
    const markers = createPasteMarkers(XTERM, "linux", () => at);
    markers.read(ON); // nobody asked
    expect(markers.known()).toBe(false);
    markers.request();
    markers.read(NAME);
    expect(markers.read(`${ESC}[200~`)).toBe(`${ESC}[200~`);
    expect(markers.read(`${ESC}[201~`)).toBe(`${ESC}[201~`);
    expect(markers.known()).toBe(false);
    markers.read(`${ESC}[?2004;0$y`);
    markers.read(ON); // a second answer
    expect(markers.known()).toBe(false);
    markers.request();
    markers.read(NAME);
    at = 60_000;
    expect(markers.read(ON)).toBeUndefined();
    expect(markers.known()).toBe(false);
  });

  it("never lets a late or split answer through as text", () => {
    for (let cut = 1; cut < ON.length; cut += 1) {
      const markers = createPasteMarkers(XTERM, "linux");
      markers.request();
      markers.read(NAME);
      const parts = [markers.read(ON.slice(0, cut)), markers.read(`${ON.slice(cut)}hello`)];
      // A read cut right after ESC is an Esc key to Ink; every other part of the answer is dropped.
      expect(parts, `cut at ${cut}`).toEqual([cut === 1 ? ESC : undefined, "hello"]);
      expect(markers.known()).toBe(true);
    }
  });

  it("leaves Option+[ alone once no answer is due", () => {
    let at = 0;
    const markers = createPasteMarkers(XTERM, "linux", () => at);
    markers.request();
    markers.read(NAME);
    at = 3_000;
    expect(markers.read(`${ESC}[`)).toBe(`${ESC}[`);
    expect(markers.read("x")).toBe("x");
  });

  it("gives back what is typed after an answer that never ends", () => {
    const markers = createPasteMarkers(XTERM, "linux");
    expect(markers.read(`${ESC}[?20`)).toBeUndefined();
    expect(markers.read("hello")).toBe("hello");
    expect(markers.read("[?2004 is a mode")).toBe("[?2004 is a mode");
  });

  it.each([
    [{ TERM: "tmux-256color" }],
    [{ TERM: "screen" }],
    [{ ...XTERM, TMUX: "/tmp/tmux-1/default,1,0" }],
    [{ ...XTERM, STY: "1.pts" }],
    [{ ...XTERM, ZELLIJ: "0" }],
  ])("never trusts a multiplexer: %j", (env) => {
    const markers = createPasteMarkers(env, "linux");
    expect(markers.request()).toBe("");
    markers.read(ON);
    markers.read(`${ESC}[201~`);
    expect(markers.known()).toBe(false);
  });

  it.each([
    ["tmux", "84;0;0"],
    ["screen", "83;40900;0"],
  ])("never trusts %s, which names itself, whatever the environment says", (_name, name) => {
    const markers = createPasteMarkers(XTERM, "linux");
    markers.request();
    markers.read(NAME);
    expect(markers.read(`${ESC}[>${name}c`)).toBeUndefined();
    markers.read(ON);
    markers.read(`${ESC}[201~`);
    expect(markers.known()).toBe(false);
  });

  it("the name of any other terminal changes nothing, and is never text, also in two reads", () => {
    const name = `${ESC}[>41;354;0c`;
    for (let cut = 2; cut <= name.length; cut += 1) {
      const markers = createPasteMarkers(XTERM, "linux");
      markers.request();
      markers.read(NAME);
      const parts = [
        markers.read(name.slice(0, cut)),
        markers.read(`${name.slice(cut)}${ON}hello`),
      ];
      expect(parts, `cut at ${cut}`).toEqual([undefined, "hello"]);
      expect(markers.known()).toBe(true);
    }
  });

  it.each([
    [XTERM, "win32"],
    [{ ...XTERM, WT_SESSION: "1" }, "linux"],
    [{ ...XTERM, WSL_DISTRO_NAME: "Ubuntu" }, "linux"],
    [{ ...XTERM, TERM_PROGRAM: "Apple_Terminal" }, "darwin"],
    [{ TERM: "linux" }, "linux"],
    [{ TERM: "dumb" }, "linux"],
    [{}, "linux"],
  ] as const)("does not ask, so it stays unknown: %j on %s", (env, platform) => {
    const markers = createPasteMarkers(env, platform);
    expect(markers.request()).toBe("");
    markers.read(`${ESC}[201~`);
    markers.read(ON);
    expect(markers.known()).toBe(false);
  });
});
