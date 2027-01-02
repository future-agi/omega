import { describe, expect, it } from "vitest";
import { ContextOverflowGuard } from "./context-overflow-guard.js";
import { refusesToolResultMedia } from "./model-provider-media.js";
import { createRunToolMediaWindow } from "./tool-media-window.js";
import { pairToolMessages } from "./tool-message-pairs.js";
import type { ContentPart, Message } from "./types.js";

function makeImagePart(seed: number, bytes = 256): ContentPart {
  return {
    type: "image",
    mimeType: "image/jpeg",
    data: Buffer.alloc(bytes, seed % 251).toString("base64")
  };
}

describe("multimodal tool-media eviction preserves overflow-guard ordinals and tool pairing", () => {
  it("carries ordinals across toolMediaWindow.prune so dropped turns never orphan function_call_output", () => {
    const mediaWindow = createRunToolMediaWindow({ maxParts: 4, maxEncodedBytes: 10 * 1024 * 1024, evictToParts: 2 });
    const guard = new ContextOverflowGuard({ maxRequestBytes: 4_096 });

    const messages: Message[] = [
      { role: "system", content: "You are a document assistant." },
      { role: "user", content: "Inspect all uploaded images and summarize them." }
    ];
    const runStart = messages.length;

    // Turn 1: two parallel view_image calls
    const img1 = makeImagePart(1, 1_500);
    const img2 = makeImagePart(2, 1_500);
    mediaWindow.admission.reserve([img1], { replaceable: true });
    mediaWindow.admission.reserve([img2], { replaceable: true });
    messages.push(
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "call_img_1", name: "view_image", arguments: { path: "img1.jpg" } },
          { id: "call_img_2", name: "view_image", arguments: { path: "img2.jpg" } }
        ]
      },
      { role: "tool", name: "view_image", toolCallId: "call_img_1", content: [{ type: "text", text: "img1" }, img1] },
      { role: "tool", name: "view_image", toolCallId: "call_img_2", content: [{ type: "text", text: "img2" }, img2] }
    );

    // Turn 2: two more large images exceed 4 KiB wire cap, dropping Turn 1 via ContextOverflowGuard
    const img3 = makeImagePart(3, 1_500);
    const img4 = makeImagePart(4, 1_500);
    mediaWindow.admission.reserve([img3], { replaceable: true });
    mediaWindow.admission.reserve([img4], { replaceable: true });
    messages.push(
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "call_img_3", name: "view_image", arguments: { path: "img3.jpg" } },
          { id: "call_img_4", name: "view_image", arguments: { path: "img4.jpg" } }
        ]
      },
      { role: "tool", name: "view_image", toolCallId: "call_img_3", content: [{ type: "text", text: "img3" }, img3] },
      { role: "tool", name: "view_image", toolCallId: "call_img_4", content: [{ type: "text", text: "img4" }, img4] }
    );

    const fitBeforeEviction = guard.fit({
      providerId: "gateway",
      limits: undefined,
      messages,
      tools: [],
      run: { transcript: messages, start: runStart }
    });
    expect(fitBeforeEviction.trim?.dropped ?? 0).toBeGreaterThan(0);

    // Turn 3: 5th image triggers FIFO eviction of img1 & img2; prune rewrites Turn 1 tool messages in-place
    const img5 = makeImagePart(5, 1_500);
    mediaWindow.admission.reserve([img5], { replaceable: true });
    messages.push(
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_img_5", name: "view_image", arguments: { path: "img5.jpg" } }]
      },
      { role: "tool", name: "view_image", toolCallId: "call_img_5", content: [{ type: "text", text: "img5" }, img5] }
    );

    const changed = mediaWindow.prune(messages, (before, after) => guard.carry(before, after));
    expect(changed).toBe(2);

    const fitAfterEviction = guard.fit({
      providerId: "gateway",
      limits: undefined,
      messages,
      tools: [],
      run: { transcript: messages, start: runStart }
    });

    const emittedCallIds = new Set(
      fitAfterEviction.messages.flatMap((m) => (m.role === "assistant" ? (m.toolCalls ?? []).map((c) => c.id) : []))
    );
    for (const msg of fitAfterEviction.messages) {
      if (msg.role === "tool") {
        expect(emittedCallIds.has(msg.toolCallId!)).toBe(true);
      }
    }
    expect(pairToolMessages([...fitAfterEviction.messages], false)).toHaveLength(fitAfterEviction.messages.length);
  });

  it("refusesToolResultMedia returns false on structural tool-pairing HTTP 400 errors", () => {
    const err = new Error(
      'Model provider gateway failed: 400 {"error":{"code":"validation_error","message":"No tool call found for function call output with call_id call_abc123.","param":"input","type":"invalid_request_error"}}'
    );
    expect(refusesToolResultMedia(400, err)).toBe(false);
    expect(refusesToolResultMedia(400, new Error("Bad request: unsupported image payload"))).toBe(true);
  });
});
