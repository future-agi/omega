import { describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError, type StudioClientOptions } from "./client.js";

const answer = { protocol: "studio-prompt/1", promptId: "greeting", tags: [{ tag: "prod", versionId: "promptv_1", updatedAt: "2026-01-01T00:00:00.000Z" }] };
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
function setup() {
  const fetch = vi.fn<NonNullable<StudioClientOptions["fetch"]>>(async () => response(answer));
  const client = new StudioClient({ baseUrl: "https://studio.invalid/", token: "fixture", fetch });
  return { client, fetch };
}

describe("StudioClient listPromptTags", () => {
  it("reads GET /prompts/{id}/tags with the id encoded and returns the parsed list", async () => {
    const { client, fetch } = setup();
    expect(await client.listPromptTags("a b/c")).toEqual(answer);
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/prompts/a%20b%2Fc/tags", expect.objectContaining({ method: "GET" }));
  });

  it("refuses an answer that is not a tag list", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response({ protocol: "studio-prompt/1", promptId: "greeting", tags: { prod: "promptv_1" } }));
    await expect(client.listPromptTags("greeting")).rejects.toThrow();
  });

  it("raises the server's refusal for an unknown prompt", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response({ error: { code: "prompt_not_found", message: "No prompt has this id." } }, 404));
    await expect(client.listPromptTags("none")).rejects.toBeInstanceOf(StudioClientError);
  });
});
