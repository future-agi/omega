import { describe, expect, it } from "vitest";

import { projectSemanticGoal } from "./semantic-goal.js";
import type { ContentPart } from "./types.js";

describe("projectSemanticGoal", () => {
  it("honors zero, one-character, and truncation-marker caps exactly", () => {
    const marker = "[…semantic goal truncated…]";
    const input = "x".repeat(marker.length * 3);

    expect(projectSemanticGoal(input, 0)).toBe("");
    expect(projectSemanticGoal(input, 1)).toBe(marker.slice(0, 1));
    expect(projectSemanticGoal(input, marker.length)).toBe(marker);
    expect(projectSemanticGoal(input, marker.length + 2)).toBe(`x${marker}x`);
    for (const cap of [0, 1, marker.length - 1, marker.length, marker.length + 1]) {
      expect(projectSemanticGoal(input, cap).length).toBeLessThanOrEqual(cap);
    }
  });

  it("preserves text meaning while bounding the overall projection", () => {
    const result = projectSemanticGoal(`summarize the attached evidence: ${"detail ".repeat(40)}`, 96);

    expect(result).toHaveLength(96);
    expect(result).toContain("summarize the attached evidence");
    expect(result).toContain("semantic goal truncated");
  });

  it("retains decisive tail constraints in long strings and multipart text", () => {
    const tailConstraint = "FINAL CONSTRAINT: return JSON only";
    const longText = `BEGIN REQUEST ${"background ".repeat(200)}${tailConstraint}`;

    const stringResult = projectSemanticGoal(longText, 120);
    const multipartResult = projectSemanticGoal(
      [
        { type: "text", text: `BEGIN REQUEST ${"background ".repeat(200)}` },
        { type: "image", mimeType: "image/png", data: "omitted" },
        { type: "text", text: tailConstraint }
      ],
      120
    );

    for (const result of [stringResult, multipartResult]) {
      expect(result).toHaveLength(120);
      expect(result).toContain("BEGIN REQUEST");
      expect(result).toContain(tailConstraint);
      expect(result).toContain("semantic goal truncated");
    }
  });

  it("replaces every binary transport payload with a type, mime, and source placeholder", () => {
    const binarySentinel = "BINARY_SENTINEL_SHOULD_NOT_LEAK";
    const urlSentinel = "https://private.example.invalid/secret-token";
    const input: ContentPart[] = [
      { type: "text", text: "Compare the supplied media and return a concise explanation." },
      { type: "image", mimeType: "image/png", data: binarySentinel },
      { type: "audio", mimeType: "audio/wav", url: urlSentinel },
      { type: "video", mimeType: "video/mp4", data: binarySentinel, url: urlSentinel },
      { type: "file", mimeType: "application/pdf" }
    ];

    const result = projectSemanticGoal(input);

    expect(result).toContain(input[0]!.type === "text" ? input[0]!.text : "");
    expect(result).toContain('[image mime="image/png" source=embedded]');
    expect(result).toContain('[audio mime="audio/wav" source=url]');
    expect(result).toContain('[video mime="video/mp4" source=embedded+url]');
    expect(result).toContain('[file mime="application/pdf" source=unspecified]');
    expect(result).not.toContain(binarySentinel);
    expect(result).not.toContain(urlSentinel);
  });

  it("summarizes event structure deterministically without including payload values", () => {
    const secretValue = "EVENT_VALUE_MUST_NOT_LEAK";
    const result = projectSemanticGoal(
      [
        {
          type: "event",
          name: "selection_changed",
          payload: {
            zeta: secretValue,
            alpha: `${secretValue}-alpha`,
            middle: [secretValue]
          }
        }
      ]
    );

    expect(result).toContain('event name="selection_changed"');
    expect(result).toContain('payloadKeys=["alpha","middle","zeta"]');
    expect(result).toContain("payloadKeyCount=3");
    expect(result).not.toContain(secretValue);
  });

  it("bounds event names and top-level payload-key cardinality", () => {
    const longName = `event-${"n".repeat(300)}`;
    const payload = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [`key_${String(index).padStart(2, "0")}`, `secret-${index}`])
    );

    const result = projectSemanticGoal([{ type: "event", name: longName, payload }]);

    expect(result).not.toContain(longName);
    expect(result).toContain("payloadKeyCount=20");
    expect(result).toContain("payloadKeysTruncated=true");
    expect(result).not.toContain("secret-");
  });
});
