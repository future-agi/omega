/** A file with a space in its name, chosen from the list behind `@`, reaches the model. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { useState } from "react";
import { LocalSandbox } from "@omega/core";
import { render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activeMentionToken,
  listMentionPathEntries,
  mentionInMessage,
} from "../../input-completion.js";
import { resolveFileMentions } from "../../input-workflow.js";
import { chatSandboxPolicy } from "../../sandbox-policy.js";
import { defaultTuiTheme } from "../theme.js";
import { Composer } from "./Composer.js";

let root = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-space-"));
  mkdirSync(path.join(root, "docs", "Old Plans"), { recursive: true });
  writeFileSync(path.join(root, "docs", "My Plan.md"), "one\ntwo is plum\nthree");
  writeFileSync(path.join(root, "docs", "Old Plans", "Last Year.md"), "the year was pear");
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }));

function chat() {
  const sandbox = new LocalSandbox(chatSandboxPolicy(root));
  const sent: string[] = [];
  function Harness() {
    const [value, setValue] = useState("");
    return (
      <Composer
        theme={defaultTuiTheme}
        value={value}
        onChange={setValue}
        onSubmit={(text) => {
          sent.push(text);
          setValue("");
        }}
        listPathEntries={(dir) => listMentionPathEntries(dir, (at) => sandbox.listFiles(at))}
        placeholder="type here"
      />
    );
  }
  const { stdin, lastFrame } = render(<Harness />);
  return { stdin, sent, sandbox, frame: () => lastFrame() ?? "" };
}

describe("a name with a space", () => {
  it("goes into the message in quotes and is read whole", async () => {
    const { stdin, sent, sandbox, frame } = chat();
    stdin.write("read @docs/My");
    await vi.waitFor(() => expect(frame()).toContain("@docs/My Plan.md"));
    stdin.write("\t");
    await vi.waitFor(() => expect(frame()).toContain('read @"docs/My Plan.md"'));
    stdin.write("now\r");
    await vi.waitFor(() => expect(sent).toEqual(['read @"docs/My Plan.md" now']));
    for (const files of [{}, { files: true as const }]) {
      const read = await resolveFileMentions(sent[0]!, sandbox, files);
      expect(read.notices).toEqual(["  ↳ included docs/My Plan.md (21 B)"]);
      expect(read.input).toContain(
        '<file path="docs/My Plan.md">\none\ntwo is plum\nthree\n</file>',
      );
    }
    const lines = await resolveFileMentions('look at @"docs/My Plan.md:2-2".', sandbox);
    expect(lines.input).toContain(
      '<file path="docs/My Plan.md" lines="2-2">\ntwo is plum\n</file>',
    );
  });

  it("the list goes on inside a folder with a space", async () => {
    const { stdin, sent, sandbox, frame } = chat();
    stdin.write("@docs/Old");
    await vi.waitFor(() => expect(frame()).toContain("@docs/Old Plans/"));
    stdin.write("\t");
    await vi.waitFor(() => expect(frame()).toContain("@docs/Old Plans/Last Year.md"));
    stdin.write("\t");
    await vi.waitFor(() => expect(frame()).toContain('@"docs/Old Plans/Last Year.md"'));
    stdin.write("?\r");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect((await resolveFileMentions(sent[0]!, sandbox)).input).toContain("the year was pear");
  });

  it("other names stand as before, and words in quotes are only words", async () => {
    expect(mentionInMessage("@src/a.ts")).toBe("@src/a.ts ");
    expect(mentionInMessage("@src/")).toBe("@src/");
    expect(mentionInMessage('@a "b".md')).toBe('@"a \\"b\\".md" ');
    expect(mentionInMessage("@My Plan.md:3-4")).toBe('@"My Plan.md:3-4" ');
    expect(activeMentionToken('see @"docs/My Pl')).toMatchObject({
      token: '@"docs/My Pl',
      path: "docs/My Pl",
    });
    expect(activeMentionToken('see @"docs/My Plan.md" and')).toBeUndefined();
    const { sandbox } = chat();
    const prompt = 'she said @"hello there" to me';
    expect(await resolveFileMentions(prompt, sandbox)).toEqual({ input: prompt, notices: [] });
    expect((await resolveFileMentions('@"docs/No Such.md"', sandbox)).notices).toEqual([
      expect.stringMatching(/^ {2}↳ could not include docs\/No Such\.md: /u),
    ]);
  });
});
