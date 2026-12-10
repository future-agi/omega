/**
 * Story: a whole-message JSON stream is held until it parses, then snaps into a
 * json card. Unit tests cover splitStreamForRender snapshots. This story walks
 * incremental prefixes and the StreamingAssistant line-reveal that actually
 * paints the live pane.
 */
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { StreamingAssistant } from "../components/StreamingAssistant.js";
import { splitStreamForRender } from "../stream-format.js";
import { defaultTuiTheme } from "../theme.js";

function canParse(text: string): boolean {
  try {
    JSON.parse(text.trim());
    return true;
  } catch {
    return false;
  }
}

describe("story: JSON hold-until-parse", () => {
  it("holds every incomplete prefix of a whole-message object, then releases the complete document", () => {
    const doc = '{\n  "TUI_DEPTH_JSON_NEEDLE": true,\n  "ok": true\n}';
    let acc = "";
    let sawPending = false;
    for (const ch of doc) {
      acc += ch;
      const split = splitStreamForRender(acc);
      if (canParse(acc)) {
        expect(split.pending).toBe("");
        expect(split.stable).toBe(acc);
      } else {
        sawPending = true;
        expect(split.stable).toBe("");
        expect(split.pending).toBe(acc);
      }
    }
    expect(sawPending).toBe(true);
    expect(canParse(acc)).toBe(true);
  });

  it("a complete document followed by more text is prose, not held", () => {
    // Contract (json-document-prefix.ts): a buffer is held only while it can still BECOME one JSON
    // document. Text after a closed top-level value proves it never will, so holding it would hide a
    // prose answer for the whole turn — it paints as prose instead.
    const complete = '{"TUI_DEPTH_JSON_NEEDLE":true}';
    expect(splitStreamForRender(complete)).toEqual({ stable: complete, pending: "" });
    const broken = `${complete},`;
    expect(splitStreamForRender(broken)).toEqual({ stable: broken, pending: "" });
  });

  it("JSON after prose is never held — only the whole-message case", () => {
    const prefixes = [
      "here is the payload:\n{",
      'here is the payload:\n{\n  "a": 1',
      'here is the payload:\n{\n  "a": 1\n}'
    ];
    for (const text of prefixes) {
      expect(splitStreamForRender(text)).toEqual({ stable: text, pending: "" });
    }
  });

  it("StreamingAssistant keeps incomplete multiline JSON out of the markdown card", () => {
    const incomplete = '{\n  "TUI_DEPTH_JSON_NEEDLE": true,\n  "pipe": "a | b"\n';
    expect(splitStreamForRender(incomplete).pending).toBe(incomplete);
    const { lastFrame } = render(
      <StreamingAssistant
        theme={defaultTuiTheme}
        streamingText={incomplete}
        tools={[]}
        columns={80}
      />
    );
    const frame = lastFrame() ?? "";
    // Hold-until-parse: do not paint the incomplete document (that was still a JSON wall).
    expect(frame).not.toContain("TUI_DEPTH_JSON_NEEDLE");
    expect(frame).not.toMatch(/\| Name \|/);
    expect(frame).not.toMatch(/\bjson\b/);
  });

  it("StreamingAssistant snaps a complete JSON document with a trailing newline into a json card", () => {
    const complete = '{\n  "TUI_DEPTH_JSON_NEEDLE": true\n}\n';
    expect(splitStreamForRender(complete).pending).toBe("");
    const { lastFrame } = render(
      <StreamingAssistant
        theme={defaultTuiTheme}
        streamingText={complete}
        tools={[]}
        columns={80}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("TUI_DEPTH_JSON_NEEDLE");
    expect(frame).toMatch(/\bjson\b/);
  });

  it("StreamingAssistant snaps complete JSON as soon as it parses, even without a trailing newline", () => {
    const text = '{\n  "TUI_DEPTH_JSON_NEEDLE": true\n}';
    expect(splitStreamForRender(text).pending).toBe("");
    const { lastFrame } = render(
      <StreamingAssistant
        theme={defaultTuiTheme}
        streamingText={text}
        tools={[]}
        columns={80}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("TUI_DEPTH_JSON_NEEDLE");
    expect(frame).toMatch(/\bjson\b/);
  });
});
