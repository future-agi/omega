import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { defaultReadPaste, mcpCommand } from "./mcp-command.js";

/** `omega mcp login <name> --paste` reads the code from the input itself, so these drive the real reader. */
describe("the code pasted into omega mcp login --paste", () => {
  const read = (send: (input: PassThrough) => void): Promise<string> => {
    const input = new PassThrough();
    const answer = defaultReadPaste("Paste: ", input, new PassThrough());
    send(input);
    return answer;
  };

  it("is read with and without a line end", async () => {
    await expect(read((input) => input.write("the-code\n"))).resolves.toBe("the-code");
    await expect(read((input) => input.end("the-code\n"))).resolves.toBe("the-code");
    await expect(read((input) => input.end("the-code"))).resolves.toBe("the-code");
  });

  it("is given up with Ctrl-C at the prompt, and the message says that", async () => {
    const input = new PassThrough();
    const terminal = Object.assign(new PassThrough(), { isTTY: true });
    const answer = defaultReadPaste("Paste: ", input, terminal);
    input.write("\u0003");
    await expect(answer).rejects.toThrow("Aborted with Ctrl+C");
  });

  it("is missing when the input ends first: the login fails and says so", async () => {
    await expect(read((input) => input.end())).rejects.toThrow(
      "the input ended before a code was pasted, so nobody is signed in.",
    );

    const env = { OMEGA_HOME: mkdtempSync(path.join(tmpdir(), "omega-mcp-paste-")) };
    let text = "";
    const io = {
      env,
      stdout: (part: string) => {
        text += part;
      },
      readPaste: () => read((input) => input.end()),
    };
    const oauth = [
      "--oauth-authorize",
      "https://auth.example/a",
      "--oauth-token",
      "https://auth.example/t",
      "--oauth-client-id",
      "app",
    ];
    expect(
      await mcpCommand(["add", "docs", "--url", "https://mcp.example/api", ...oauth], io),
    ).toBe(0);
    expect(await mcpCommand(["login", "docs", "--paste"], io)).toBe(1);
    expect(text).toContain("Login failed for 'docs': the input ended before a code was pasted");
  });
});
