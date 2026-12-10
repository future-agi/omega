import { describe, expect, it } from "vitest";

import type { JsonValue, ToolResult } from "../../../types.js";
import {
  captureToolOutput,
  TOOL_OUTPUT_STEP_CAP_BYTES,
  ToolOutputCaptureBudget
} from "./tool-output.js";

function ok(content: JsonValue, name = "web_search"): ToolResult {
  return { id: "call-1", name, ok: true, content };
}

function failed(content: JsonValue, error: string, name = "web_fetch"): ToolResult {
  return { id: "call-1", name, ok: false, content, error };
}

describe("captureToolOutput", () => {
  it("captures what a normal tool call returned, not just that it was called", () => {
    const capture = captureToolOutput("web_search", ok({
      ok: true,
      backend: "brave",
      query: "omega harness",
      resultCount: 1,
      results: [{ title: "Omega", url: "https://example.test/omega", snippet: "the harness OS" }]
    }));

    expect(capture.tail?.stdout).toBe(
      '{"ok":true,"backend":"brave","query":"omega harness","resultCount":1,' +
      '"results":[{"title":"Omega","url":"https://example.test/omega","snippet":"the harness OS"}]}'
    );
    expect(capture.tail?.truncated).toBeUndefined();
    // No exec ran, so nothing may be charged to the host's sandbox storage budget.
    expect(capture.execOutputBytes).toBe(0);
  });

  it("reads a string result as prose rather than a quoted JSON string", () => {
    const capture = captureToolOutput("read_file", ok("line one\nline two"));

    expect(capture.tail).toEqual({ stdout: "line one\nline two" });
  });

  it("keeps the payload keys a step TITLE redacts — in a result they are the answer", () => {
    const capture = captureToolOutput("read_file", ok({ path: "notes.md", content: "the real file body" }));

    expect(capture.tail?.stdout).toContain('"content":"the real file body"');
  });

  it("clips an oversized result to the per-step cap and marks it truncated", () => {
    const capture = captureToolOutput("read_file", ok({ content: "x".repeat(50_000) }));

    const stdout = capture.tail?.stdout ?? "";
    expect(capture.tail?.truncated).toBe(true);
    expect(stdout.endsWith("…")).toBe(true);
    expect(Buffer.byteLength(stdout, "utf8")).toBeLessThanOrEqual(TOOL_OUTPUT_STEP_CAP_BYTES + 8);
    // The HEAD is kept: a JSON value's meaning is at the front, unlike an exec tail.
    expect(stdout.startsWith('{"content":"xxx')).toBe(true);
  });

  it("redacts credential-by-name keys, opaque blobs, and secrets found inside kept text", () => {
    const capture = captureToolOutput("http_request", ok({
      status: 200,
      apiKey: "AKIAIOSFODNN7EXAMPLE",
      headers: { authorization: "Bearer abc" },
      screenshot: "iVBORw0KGgoAAAANSUhEUg",
      body: "deploy with sk-abcdefghijklmnopqrstuvwx and you are done"
    }));

    const stdout = capture.tail?.stdout ?? "";
    expect(stdout).toContain('"apiKey":"[redacted]"');
    expect(stdout).toContain('"headers":"[redacted]"');
    expect(stdout).toContain('"screenshot":"[redacted]"');
    expect(stdout).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(stdout).not.toContain("iVBORw0KGgo");
    // The body is KEPT (it is the answer) but the credential inside it is replaced.
    expect(stdout).toContain("deploy with [REDACTED:secret.openai-key] and you are done");
    expect(stdout).toContain('"status":200');
  });

  it("redacts the credential key names an HTTP or browser RESULT actually uses, not just an argument's", () => {
    const capture = captureToolOutput("http_request", ok({
      status: 200,
      setCookie: "sid=9f2a3b4c5d; HttpOnly",
      sessionCookie: "sid=9f2a3b4c5d",
      responseHeaders: { "set-cookie": "sid=9f2a3b4c5d" },
      resHeaders: { authorization: "Bearer abc" },
      requestHeaders: { authorization: "Bearer abc" },
      sessionId: "9f2a3b4c5d"
    }));

    const stdout = capture.tail?.stdout ?? "";
    expect(stdout).toContain('"setCookie":"[redacted]"');
    expect(stdout).toContain('"sessionCookie":"[redacted]"');
    expect(stdout).toContain('"responseHeaders":"[redacted]"');
    expect(stdout).toContain('"resHeaders":"[redacted]"');
    expect(stdout).toContain('"requestHeaders":"[redacted]"');
    expect(stdout).not.toContain("HttpOnly");
    expect(stdout).not.toContain("Bearer abc");
    // A plain `sessionId` is deliberately KEPT: this list redacts names that mean "authenticator"
    // (cookie/header/token/secret/key), not every identifier — a coordinate is evidence, not a credential.
    expect(stdout).toContain('"sessionId":"9f2a3b4c5d"');
    expect(stdout).toContain('"status":200');
  });

  it("strips the query string a callback code, a presigned signature and a session token ride in", () => {
    const capture = captureToolOutput("browser_navigate", ok({
      url: "https://app.example.test/callback?access_token=Ynm3o9QsecretOpaqueValue&state=xyz",
      files: [{
        name: "f.csv",
        url: "https://bucket.s3.example.test/f.csv?X-Amz-Signature=deadbeefcafebabe0123456789abcdef&X-Amz-Expires=900"
      }],
      links: ["https://example.test/share#access_token=Ynm3o9QsecretOpaqueValue"]
    }));

    const stdout = capture.tail?.stdout ?? "";
    // Exactly what the step TITLE already records for the same URL.
    expect(stdout).toContain('"url":"https://app.example.test/callback?[redacted]"');
    expect(stdout).toContain('"url":"https://bucket.s3.example.test/f.csv?[redacted]"');
    // The rule rides through an array of URLs, and covers the fragment as well as the query.
    expect(stdout).toContain('"links":["https://example.test/share#[redacted]"]');
    expect(stdout).not.toContain("Ynm3o9QsecretOpaqueValue");
    expect(stdout).not.toContain("X-Amz-Signature");
    expect(stdout).not.toContain("deadbeefcafebabe0123456789abcdef");
    // The coordinate survives — this redacts the credential, not the evidence that a file was fetched.
    expect(stdout).toContain('"name":"f.csv"');
  });

  it("refuses to echo back private input a fill/type tool was handed", () => {
    const capture = captureToolOutput("browser_fill_form", ok({ ok: true, field: "password", value: "hunter2" }));

    expect(capture.tail?.stdout).toContain('"value":"[redacted]"');
    expect(capture.tail?.stdout).not.toContain("hunter2");
    // The same key on a tool that does not take private input is ordinary returned data.
    expect(captureToolOutput("get_setting", ok({ value: "hunter2" })).tail?.stdout).toContain('"value":"hunter2"');
  });

  it("records nothing for a tool that genuinely returned nothing", () => {
    expect(captureToolOutput("noop", ok(null))).toEqual({ execOutputBytes: 0 });
    expect(captureToolOutput("noop", ok({}))).toEqual({ execOutputBytes: 0 });
    expect(captureToolOutput("noop", ok([]))).toEqual({ execOutputBytes: 0 });
    expect(captureToolOutput("noop", ok("   "))).toEqual({ execOutputBytes: 0 });
  });

  it("captures a failed tool's real error as the step's stderr", () => {
    const capture = captureToolOutput("web_fetch", failed({ ok: false }, "web_fetch failed: 404 Not Found"));

    expect(capture.tail?.stderr).toBe("web_fetch failed: 404 Not Found");
    expect(capture.tail?.stdout).toBe('{"ok":false}');
  });

  it("leaves an EXEC-shaped result on its existing tail semantics", () => {
    const capture = captureToolOutput("terminal_exec", ok({ exitCode: 127, stdout: "", stderr: "not found" }));

    expect(capture.tail).toEqual({ stderr: "not found" });
    // A real exec DID produce these bytes, so they still charge the sandbox storage budget.
    expect(capture.execOutputBytes).toBe("not found".length);
  });

  it("keeps 'the command printed nothing' for an exec that printed nothing", () => {
    expect(captureToolOutput("terminal_exec", ok({ exitCode: 0, stdout: "", stderr: "" }))).toEqual({
      execOutputBytes: 0
    });
  });

  it("carries a timed-out exec's error instead of committing a step that 'printed nothing'", () => {
    const capture = captureToolOutput(
      "terminal_exec",
      failed({ exitCode: 124, stdout: "", stderr: "" }, "sandbox exec timed out after 120s", "terminal_exec")
    );

    expect(capture.tail).toEqual({ stderr: "sandbox exec timed out after 120s" });
    // The error is managed evidence, not sandbox output: the streams produced nothing, so nothing is charged.
    expect(capture.execOutputBytes).toBe(0);
  });

  it("appends a failed exec's error after its real streams, and still charges only the real bytes", () => {
    const capture = captureToolOutput(
      "terminal_exec",
      failed(
        { exitCode: 137, stdout: "building…\n", stderr: "warning: low memory\n" },
        "sandbox exec was killed (out of memory)",
        "terminal_exec"
      )
    );

    expect(capture.tail?.stdout).toBe("building…\n");
    expect(capture.tail?.stderr).toBe("warning: low memory\n\nsandbox exec was killed (out of memory)");
    expect(capture.execOutputBytes).toBe(Buffer.byteLength("building…\nwarning: low memory\n", "utf8"));
  });

  it("redacts a secret straddling the clip point rather than leaking the half that fits", () => {
    // The credential begins inside the cap and ends past it: clipping before scanning would keep its prefix.
    const filler = `${"a".repeat(TOOL_OUTPUT_STEP_CAP_BYTES - 29)} `;
    const capture = captureToolOutput("read_file", ok({ content: `${filler}sk-abcdefghijklmnopqrstuvwx trailing` }));

    const stdout = capture.tail?.stdout ?? "";
    expect(capture.tail?.truncated).toBe(true);
    expect(stdout).not.toContain("sk-");
    expect(stdout).toContain("[REDACTED");
  });

  it("stops capturing once the drive budget is spent, and says so instead of claiming silence", () => {
    const budget = new ToolOutputCaptureBudget(120);
    const result = ok({ note: "y".repeat(400) });

    const first = captureToolOutput("read_file", result, budget);
    expect(Buffer.byteLength(first.tail?.stdout ?? "", "utf8")).toBeLessThanOrEqual(120 + 8);
    expect(first.tail?.truncated).toBe(true);
    expect(budget.remainingBytes).toBe(0);

    const second = captureToolOutput("read_file", result, budget);
    expect(second.tail).toEqual({
      stdout: "[tool output not captured: this run reached its output-capture budget]",
      truncated: true
    });
  });

  it("does not spend the drive budget on a tool that returned nothing", () => {
    const budget = new ToolOutputCaptureBudget(500);

    expect(captureToolOutput("noop", ok(null), budget).tail).toBeUndefined();

    expect(budget.remainingBytes).toBe(500);
  });

  it("elides structure deeper than the render depth instead of recursing without bound", () => {
    let nested: JsonValue = "leaf";
    for (let depth = 0; depth < 40; depth += 1) {
      nested = { next: nested };
    }

    const stdout = captureToolOutput("deep_tool", ok(nested)).tail?.stdout ?? "";

    expect(stdout).toContain('"[nested]"');
    expect(stdout).not.toContain("leaf");
  });
});
