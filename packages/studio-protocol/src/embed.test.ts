// omega-embed/1 shapes and the link omega dev prints for a host app: pure functions, no browser and no server.
// The committed fixture file is what the host (Future AGI's embed bridge) copies byte for byte.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STUDIO_CONNECT_FRAGMENT_KEY, studioPlatformLink, studioTokenFromHash } from "./auth.js";
import {
  OMEGA_EMBED_PROTOCOL, OMEGA_EMBED_PROTOCOL_FIXTURE, omegaEmbedProtocolFixtureJson, parseEmbedChildMessage, parseEmbedParentMessage,
  parseStudioEmbedders
} from "./embed.js";

const TOKEN = "k".repeat(43);

describe("omega-embed/1", () => {
  it("keeps the committed fixture byte-identical to the module's", () => {
    const committed = readFileSync(new URL("../openapi/omega-embed-1.json", import.meta.url), "utf8");
    expect(committed).toBe(omegaEmbedProtocolFixtureJson());
    for (const message of OMEGA_EMBED_PROTOCOL_FIXTURE.childToParent) expect(parseEmbedChildMessage(message)).toEqual(message);
    for (const message of OMEGA_EMBED_PROTOCOL_FIXTURE.parentToChild) expect(parseEmbedParentMessage(message)).toEqual(message);
  });

  it("accepts exactly the parent messages and refuses anything else", () => {
    expect(parseEmbedParentMessage({ type: "embed.key", token: TOKEN })).toEqual({ type: "embed.key", token: TOKEN });
    expect(parseEmbedParentMessage({ type: "embed.key", token: TOKEN, extra: 1 })).toEqual({ type: "embed.key", token: TOKEN });
    expect(parseEmbedParentMessage({ type: "embed.navigate", path: "/t/thread_1?run=r" })).toEqual({ type: "embed.navigate", path: "/t/thread_1?run=r" });
    expect(parseEmbedParentMessage({ type: "embed.theme", mode: "dark" })).toEqual({ type: "embed.theme", mode: "dark" });
    for (const bad of [
      undefined, null, "embed.key", [TOKEN], { type: "embed.key", token: "short" }, { type: "embed.key" },
      { type: "embed.navigate", path: "javascript:alert(1)" }, { type: "embed.navigate", path: "//evil.example" },
      { type: "embed.navigate", path: "/e/x#t=1" }, { type: "embed.navigate", path: `/${"a".repeat(2048)}` },
      { type: "embed.theme", mode: "system" }, { type: "embed.hello", protocol: OMEGA_EMBED_PROTOCOL }, { type: "studio.key", token: TOKEN }
    ]) expect(parseEmbedParentMessage(bad), JSON.stringify(bad)).toBeUndefined();
  });

  it("accepts exactly the child messages and refuses anything else", () => {
    expect(parseEmbedChildMessage({ type: "embed.hello", protocol: OMEGA_EMBED_PROTOCOL })).toEqual({ type: "embed.hello", protocol: "omega-embed/1" });
    expect(parseEmbedChildMessage({ type: "embed.gate", state: "refused" })).toEqual({ type: "embed.gate", state: "refused" });
    for (const bad of [
      { type: "embed.hello", protocol: "omega-embed/2" }, { type: "embed.gate", state: "unreachable" }, { type: "embed.route", path: "e/x" },
      { type: "embed.key", token: TOKEN }
    ]) expect(parseEmbedChildMessage(bad), JSON.stringify(bad)).toBeUndefined();
  });

  it("reads the embedders meta: origins only, deduplicated", () => {
    expect(parseStudioEmbedders("http://localhost:3031  https://app.futureagi.com http://localhost:3031")).toEqual([
      "http://localhost:3031", "https://app.futureagi.com"
    ]);
    expect(parseStudioEmbedders("")).toEqual([]);
    expect(parseStudioEmbedders(null)).toEqual([]);
    expect(parseStudioEmbedders("* null https://x.example/path ftp://x.example javascript:alert(1) __OMEGA_STUDIO_EMBEDDERS__")).toEqual([]);
  });
});

describe("the host link omega dev prints", () => {
  it("puts the server URL and the token in the fragment of the host's Studio page", () => {
    const link = studioPlatformLink("HTTPS://App.FutureAGI.com:443/", "http://127.0.0.1:4190/", TOKEN);
    expect(link).toBe(`https://app.futureagi.com/dashboard/studio#connect=http://127.0.0.1:4190&t=${TOKEN}`);
    const url = new URL(link);
    expect(url.search).toBe("");
    expect(new URLSearchParams(url.hash.slice(1)).get(STUDIO_CONNECT_FRAGMENT_KEY)).toBe("http://127.0.0.1:4190");
    expect(studioTokenFromHash(url.hash).token).toBe(TOKEN);
    expect(() => studioPlatformLink("https://app.futureagi.com/dashboard", "http://127.0.0.1:4190", TOKEN)).toThrow("not an origin");
  });
});
