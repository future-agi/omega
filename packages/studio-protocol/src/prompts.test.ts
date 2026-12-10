import { describe, expect, it } from "vitest";
import {
  parseStudioPromptList, parseStudioPromptTagList, parseStudioPromptTagRequest, parseStudioPromptVersionAnswer, parseStudioPromptVersionList, parseStudioPromptVersionRequest,
  STUDIO_PROMPT_LIMITS, STUDIO_PROMPTS_PROTOCOL, StudioProtocolError
} from "./index.js";

const version = { id: "promptv_1", promptId: "greeting", version: 1, fingerprint: "f", name: "Greeting", role: "system", template: "Hi {{who}}", variables: [{ name: "who", type: "string", required: true }], tags: [], createdAt: "2026-01-01T00:00:00.000Z" };
const invalid = (run: () => unknown, path: string) => {
  try { run(); } catch (error) { expect(error).toBeInstanceOf(StudioProtocolError); expect((error as StudioProtocolError).status).toBe(422); expect((error as Error).message).toContain(path); return; }
  throw new Error(`expected ${path} to be refused`);
};

describe("studio-prompt/1", () => {
  it("names its protocol and its limits", () => {
    expect(STUDIO_PROMPTS_PROTOCOL).toBe("studio-prompt/1");
    expect(STUDIO_PROMPT_LIMITS).toMatchObject({ templateBytes: 64 * 1024, variables: 100, name: 200, promptId: 200, tag: "^[a-z0-9][a-z0-9._-]{0,63}$" });
  });

  it("checks a push body and keeps only what was sent", () => {
    expect(parseStudioPromptVersionRequest({ name: "G", role: "system", template: "t", variables: [], previousVersionId: null })).toEqual({ name: "G", role: "system", template: "t", variables: [], previousVersionId: null });
    invalid(() => parseStudioPromptVersionRequest({ name: "G", role: "system", template: "t", variables: [], extra: 1 }), "extra");
    invalid(() => parseStudioPromptVersionRequest({ name: "G", role: "robot", template: "t", variables: [] }), "role");
    invalid(() => parseStudioPromptVersionRequest({ name: "n".repeat(201), role: "system", template: "t", variables: [] }), "name");
    invalid(() => parseStudioPromptVersionRequest({ name: "G", role: "system", template: "é".repeat(33 * 1024), variables: [] }), "template");
  });

  it("checks a tag body, an answer and the lists", () => {
    expect(parseStudioPromptTagRequest({ versionId: "promptv_1" })).toEqual({ versionId: "promptv_1" });
    invalid(() => parseStudioPromptTagRequest({}), "versionId");
    expect(parseStudioPromptVersionAnswer({ protocol: STUDIO_PROMPTS_PROTOCOL, version, created: false })).toEqual({ protocol: STUDIO_PROMPTS_PROTOCOL, version, created: false });
    expect(parseStudioPromptVersionList({ protocol: STUDIO_PROMPTS_PROTOCOL, items: [version], nextCursor: null }).items).toHaveLength(1);
    const item = { promptId: "greeting", name: "Greeting", latestVersion: 1, latestVersionId: "promptv_1", tags: { prod: "promptv_1" }, updatedAt: "2026-01-01T00:00:00.000Z" };
    expect(parseStudioPromptList({ protocol: STUDIO_PROMPTS_PROTOCOL, items: [item], nextCursor: null }).items[0]).toEqual(item);
    invalid(() => parseStudioPromptList({ protocol: "other/1", items: [], nextCursor: null }), "protocol");
  });

  it("checks a prompt's tag list", () => {
    const tags = [{ tag: "prod", versionId: "promptv_2", updatedAt: "2026-01-02T00:00:00.000Z" }, { tag: "stage", versionId: "promptv_1", updatedAt: "2026-01-01T00:00:00.000Z" }];
    expect(parseStudioPromptTagList({ protocol: STUDIO_PROMPTS_PROTOCOL, promptId: "greeting", tags })).toEqual({ protocol: STUDIO_PROMPTS_PROTOCOL, promptId: "greeting", tags });
    expect(parseStudioPromptTagList({ protocol: STUDIO_PROMPTS_PROTOCOL, promptId: "greeting", tags: [] }).tags).toEqual([]);
    invalid(() => parseStudioPromptTagList({ protocol: "other/1", promptId: "greeting", tags: [] }), "protocol");
    invalid(() => parseStudioPromptTagList({ protocol: STUDIO_PROMPTS_PROTOCOL, promptId: "greeting", tags: { prod: "promptv_1" } }), "tags");
    invalid(() => parseStudioPromptTagList({ protocol: STUDIO_PROMPTS_PROTOCOL, promptId: "greeting", tags: [{ tag: "Bad", versionId: "promptv_1", updatedAt: tags[0]!.updatedAt }] }), "tag");
    invalid(() => parseStudioPromptTagList({ protocol: STUDIO_PROMPTS_PROTOCOL, promptId: "greeting", tags: [{ tag: "prod", versionId: "promptv_1" }] }), "updatedAt");
    invalid(() => parseStudioPromptTagList({ protocol: STUDIO_PROMPTS_PROTOCOL, promptId: "greeting", tags: [{ tag: "prod", versionId: "promptv_1", updatedAt: tags[0]!.updatedAt, extra: 1 }] }), "extra");
    invalid(() => parseStudioPromptTagList({ protocol: STUDIO_PROMPTS_PROTOCOL, tags: [] }), "promptId");
  });
});
