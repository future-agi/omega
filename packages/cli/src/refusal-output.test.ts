import { describe, expect, it } from "vitest";
import { cliRefusal, printRefusal } from "./refusal-output.js";

const capture = () => {
  const out: string[] = [], err: string[] = [];
  return { out, err, stdout: (line: string) => { out.push(line); }, stderr: (line: string) => { err.push(line); } };
};

describe("printRefusal", () => {
  it("prints the cause, then Next: on stderr, and nothing on stdout", () => {
    const io = capture();
    printRefusal(cliRefusal({ kind: "setup", code: "INIT_SAMPLE_REFUSED", cause: "The sample was refused.", next: "Run omega init inside a checkout." }), { json: false, ...io });
    expect(io.err).toEqual(["The sample was refused.", "Next: Run omega init inside a checkout."]);
    expect(io.out).toEqual([]);
  });

  it("prints { refusal } on stdout under --json, and nothing on stderr", () => {
    const io = capture();
    printRefusal(cliRefusal({ kind: "input", code: "DEPLOY_SAMPLE_REFUSED", cause: "The file did not load.", next: "Change it.", docs: "docs/public-docs/reference/refusals.md#deploy_sample", retryable: false }), { json: true, ...io });
    expect(io.err).toEqual([]);
    expect(io.out).toHaveLength(1);
    expect(JSON.parse(io.out[0]!)).toEqual({ refusal: { kind: "input", code: "DEPLOY_SAMPLE_REFUSED", cause: "The file did not load.", next: "Change it.", docs: "docs/public-docs/reference/refusals.md#deploy_sample", retryable: false } });
  });

  it("strips ESC, CSI and OSC sequences from cause and next in both modes", () => {
    const hostile = { kind: "policy" as const, code: "INIT_SAMPLE_HOSTILE", cause: "Bad \u001b[31mred\u001b[0m \u001b]8;;https://example.test\u0007link\u001b]8;;\u0007 text\u001bc.", next: "Run\u001b[2J it\u009b1m." };
    for (const json of [false, true]) {
      const io = capture();
      printRefusal({ ...hostile }, { json, ...io });
      const printed = [...io.out, ...io.err].join("\n");
      expect(printed).not.toMatch(/[\u001b\u009b\u0007]/);
      expect(printed).toContain("Bad red link text");
      const built = cliRefusal(hostile);
      expect(`${built.cause} ${built.next}`).not.toMatch(/[\u001b\u009b\u0007]/);
    }
  });

  it("masks a key-bearing URL in the cause through core's scrub and the command's own mask", () => {
    const key = "sk-ant-api03-SYNTHETICcliRefusal000000000000000000000000TEST";
    const io = capture();
    printRefusal(cliRefusal({ kind: "auth", code: "DEPLOY_SAMPLE_KEY", cause: `The control plane at https://deploy.example.test/v1?token=${key} refused the token.`, next: "Rotate the token file." }, (text) => text.replace("deploy.example.test", "[server]")), { json: false, ...io });
    expect(io.err.join("\n")).not.toContain(key);
    expect(io.err[0]).toContain("[server]");
  });
});
