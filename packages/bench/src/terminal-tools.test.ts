import { describe, it, expect } from "vitest";

import { registerTerminalTools } from "./terminal-tools.js";
import type { JsonObject, ToolExecutionContext } from "@omega/core";

/** A minimal tool context whose sandbox.run is driven by a command matcher. */
function ctxWithSandboxRun(
  run: (cmd: string) => { exitCode: number; stdout: string; stderr: string }
): ToolExecutionContext {
  return {
    sandbox: {
      async run(input: { command: string; args: readonly string[] }) {
        const cmd = input.args[input.args.length - 1] ?? "";
        return { timedOut: false, ...run(cmd) };
      },
      async readFile() {
        return "plain text file body";
      }
    }
  } as unknown as ToolExecutionContext;
}

describe("terminal.view_image", () => {
  it("emits an image content part for a small image and returns attached:true", async () => {
    const registry = registerTerminalTools();
    const seen: string[] = [];
    const ctx = ctxWithSandboxRun((cmd) => {
      seen.push(cmd);
      if (cmd.startsWith("wc -c")) return { exitCode: 0, stdout: "2048\n", stderr: "" };
      if (cmd.startsWith("base64")) return { exitCode: 0, stdout: "QUJDRA==\n", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    });

    const result = await registry.execute(
      "terminal.view_image",
      { path: "/app/board.png", callId: "c1" } as JsonObject,
      ctx
    );

    expect(result.ok).toBe(true);
    // The image rode out on ToolResult.media (collected from context.emitMedia by the registry).
    expect(result.media).toBeDefined();
    expect(result.media?.length).toBe(1);
    expect(result.media?.[0]).toEqual({ type: "image", data: "QUJDRA==", mimeType: "image/png" });
    const content = result.content as Record<string, unknown>;
    expect(content.attached).toBe(true);
    expect(content.mimeType).toBe("image/png");
    // It actually checked size before reading (the guard ran).
    expect(seen.some((c) => c.startsWith("wc -c"))).toBe(true);
  });

  it("infers jpeg mime from the extension", async () => {
    const registry = registerTerminalTools();
    const ctx = ctxWithSandboxRun((cmd) =>
      cmd.startsWith("wc -c")
        ? { exitCode: 0, stdout: "1000", stderr: "" }
        : { exitCode: 0, stdout: "Zm9v", stderr: "" }
    );
    const result = await registry.execute(
      "terminal.view_image",
      { path: "/app/shot.JPG", callId: "c2" } as JsonObject,
      ctx
    );
    expect(result.media?.[0]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
  });

  it("fails an oversized image with a repairable downscale hint and NO media", async () => {
    const registry = registerTerminalTools();
    const ctx = ctxWithSandboxRun((cmd) =>
      cmd.startsWith("wc -c")
        ? { exitCode: 0, stdout: "9000000\n", stderr: "" }
        : { exitCode: 0, stdout: "should-not-be-read", stderr: "" }
    );
    const result = await registry.execute(
      "terminal.view_image",
      { path: "/app/huge.png", callId: "c3" } as JsonObject,
      ctx
    );
    expect(result.ok).toBe(false);
    expect(result.media).toBeUndefined();
    expect(result.error).toContain("resize");
  });

  it("fails closed (ok:false) when the file is missing", async () => {
    const registry = registerTerminalTools();
    const ctx = ctxWithSandboxRun(() => ({ exitCode: 0, stdout: "-1", stderr: "" }));
    const result = await registry.execute(
      "terminal.view_image",
      { path: "/app/nope.png", callId: "c4" } as JsonObject,
      ctx
    );
    expect(result.ok).toBe(false);
    expect(result.media).toBeUndefined();
  });

  it("a text tool (read_file) carries NO media — byte-identical for non-media tools", async () => {
    const registry = registerTerminalTools();
    const ctx = ctxWithSandboxRun(() => ({ exitCode: 0, stdout: "", stderr: "" }));
    const result = await registry.execute(
      "terminal.read_file",
      { path: "/app/x.txt", callId: "c5" } as JsonObject,
      ctx
    );
    expect(result.ok).toBe(true);
    expect(result.media).toBeUndefined();
  });
});

describe("terminal.exec command preview credential masking", () => {
  async function preview(cmd: string): Promise<string> {
    const registry = registerTerminalTools();
    const ctx = {
      ...ctxWithSandboxRun(() => ({ exitCode: 1, stdout: "", stderr: "" })),
      agent: { metadata: {} },
      metadata: {}
    } as unknown as ToolExecutionContext;
    const result = await registry.execute("terminal.exec", { cmd, callId: "p1" } as JsonObject, ctx);
    expect(result.ok).toBe(true);
    return String((result.content as Record<string, unknown>).commandPreview);
  }

  it("masks a double-quoted multi-word value given to a credential flag", async () => {
    const text = await preview('curl --api-key "fake-ab cd ef" https://example.test');
    expect(text).not.toMatch(/fake-ab|\bcd\b|\bef\b/);
    expect(text).toContain("[redacted]");
    expect(text).toContain("https://example.test");
  });

  it("masks a single-quoted multi-word value given to a credential flag", async () => {
    const text = await preview("tool --password 'fake pass phrase' --verbose");
    expect(text).not.toMatch(/fake|pass phrase/);
    expect(text).toContain("--verbose");
  });

  it("masks an unquoted value given to a credential flag", async () => {
    const text = await preview("tool --token fakeTokenValue123 run");
    expect(text).not.toContain("fakeTokenValue123");
    expect(text).toContain(" run");
  });

  it("masks double- and single-quoted KEY=value assignments in full", async () => {
    const text = await preview(`API_KEY="fake-ab cd ef" SECRET='fake gh ij' ./run.sh`);
    expect(text).not.toMatch(/fake|\bcd\b|\bef\b|\bgh\b|\bij\b/);
    expect(text).toContain("./run.sh");
  });

  it("masks an escaped quote inside a double-quoted value without leaving a tail", async () => {
    const text = await preview('run --api-key "fake \\"ab\\" cd" next');
    expect(text).not.toMatch(/fake|ab|\bcd\b/);
    expect(text).toContain("next");
  });

  it("masks the whole shell word when a quoted value is joined to more characters", async () => {
    const text = await preview(`TOKEN="fake"tail1 tool --password 'fake'tail2 --api-key $'fake ab cd' end`);
    expect(text).not.toMatch(/fake|tail1|tail2|\bab\b|\bcd\b/);
    expect(text).toContain(" end");
  });

  it("keeps the unquoted KEY=value preview byte-identical", async () => {
    expect(await preview("TOKEN=abc123 ./run.sh")).toBe("TOKEN=[redacted] ./run.sh");
  });
});
