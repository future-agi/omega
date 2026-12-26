import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderKeyOverlay } from "./ProviderKeyOverlay.js";
import { KEY_TEXT_REFUSED } from "./ApiKeyOverlay.js";
import { createModelRegistrySlash } from "../model-registry-slash.js";
import { defaultTuiTheme } from "../theme.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

describe("ProviderKeyOverlay", () => {
  it("keeps the key masked and strips bracketed-paste markers", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(
      <ProviderKeyOverlay theme={defaultTuiTheme} provider="my-provider" onSubmit={onSubmit} />,
    );
    stdin.write("\x1b[200~");
    stdin.write("sk-custom-secret\n");
    stdin.write("\x1b[201~");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    expect(lastFrame() ?? "").not.toContain("sk-custom-secret");
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("sk-custom-secret"));
  });

  it("asked for a variable's name, masks what is typed and takes Enter alone as no key", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(
      <ProviderKeyOverlay theme={defaultTuiTheme} provider="demo" asksName onSubmit={onSubmit} />,
    );
    expect(lastFrame() ?? "").toContain("Which variable holds the key for demo?");
    stdin.write("hf_shortCANARY77");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    expect(lastFrame() ?? "").not.toContain("CANARY");
    stdin.write("\x7f".repeat(16));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("•"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith(""));
  });

  describe("asked for a variable's name, together with the wizard", () => {
    const KEY = ["sk", "CANARY", "abcdefgh"].join("-");
    /** `/provider add` up to the question for the name, and the field that takes the answer. */
    function atName() {
      const lines: string[] = [];
      const runs: (readonly string[])[] = [];
      const slash = createModelRegistrySlash(() => ({
        echo: (text) => lines.push(`> ${text}`),
        say: (text) => lines.push(text),
        requestMasked: () => undefined,
        run: async (argv) => {
          runs.push(argv);
          return "receipt";
        },
      }));
      slash.start(["providers", "add"]);
      slash.answer("https://llm.example.net/v1");
      slash.answer("demo");
      const submitted = vi.fn((value: string) => void slash.submitSecret(value));
      const field = render(
        <ProviderKeyOverlay
          theme={defaultTuiTheme}
          provider="demo"
          asksName
          onSubmit={submitted}
        />,
      );
      const enter = async (text: string, pasted: boolean) => {
        field.stdin.write(pasted ? `\x1b[200~${text}\x1b[201~` : text);
        await vi.waitFor(() => expect(field.lastFrame() ?? "").toContain("•"));
        expect(field.lastFrame() ?? "").not.toContain(text.trim());
        field.stdin.write("\r");
        await vi.waitFor(() => expect(submitted).toHaveBeenCalledTimes(1));
      };
      return { lines, runs, slash, enter };
    }

    it.each([
      ["pasted", true],
      ["typed", false],
    ])("takes a name that is %s with a space after it", async (_how, pasted) => {
      const { lines, runs, slash, enter } = atName();
      await enter("MY_PROXY_KEY ", pasted);
      expect(lines).toContain("> MY_PROXY_KEY");
      slash.answer("n");
      await vi.waitFor(() => expect(runs).toHaveLength(1));
      expect(runs[0]!.slice(-2)).toEqual(["--auth-env", "MY_PROXY_KEY"]);
    });

    it.each([
      `${KEY} `,
      ` ${KEY}`,
      `Bearer ${KEY}`,
      `export K=${KEY}`,
      `${KEY}\n${KEY}`,
      "not a name",
      "MY_KEY MY_OTHER",
      "schlüssel",
    ])("refuses %j, says how to enter a key and asks again", async (text) => {
      const { lines, runs, slash, enter } = atName();
      await enter(text, true);
      expect(lines.at(-2)).toContain("so it was not shown or saved. To use a key, type `key` here");
      expect(lines.at(-1)).toContain("Credential?");
      expect(lines).not.toContain("> (Enter)");
      expect(lines.join("\n")).not.toContain(text.trim());
      expect(slash.pending()).toBe(true);
      expect(runs).toEqual([]);
    });
  });

  it("cancels with Ctrl-C", async () => {
    const onCancel = vi.fn();
    const { stdin } = render(
      <ProviderKeyOverlay
        theme={defaultTuiTheme}
        provider="my-provider"
        onSubmit={vi.fn()}
        onCancel={onCancel}
      />,
    );
    stdin.write("\x03");
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });

  it("says when a pasted text is not taken, until a key is", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(
      <ProviderKeyOverlay theme={defaultTuiTheme} provider="my-provider" onSubmit={onSubmit} />,
    );
    const screen = (): string => (lastFrame() ?? "").replace(/[\s│]+/gu, " ");
    stdin.write("\x1b[200~the key for my-project\x1b[201~");
    await vi.waitFor(() => expect(screen()).toContain(KEY_TEXT_REFUSED));
    expect(screen()).not.toContain("my-project");
    stdin.write("abc-123");
    await vi.waitFor(() => expect(screen()).not.toContain(KEY_TEXT_REFUSED));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("abc-123"));
  });
});
