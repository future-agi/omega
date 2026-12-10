import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as gateway from "./index.js";
import {
  createGmailAdapter, createSlackAdapter, createTelegramAdapter, createWhatsAppAdapter, deliverStreaming,
  type GatewayRunner, type GmailInboundMessage, type MessageEvent, type PlatformAdapter
} from "./index.js";

type Format = (markdown: string) => string;
type FormatChunks = (text: string, max: number, format?: Format) => string[];

/** A function the gateway exports; a missing one fails only the test that needs it. */
function exported<T>(name: string): T {
  // A module namespace export can be an own getter (vitest defines re-exports that way), so read it through its descriptor.
  const descriptor = Object.getOwnPropertyDescriptor(gateway, name);
  const value: unknown = descriptor?.get ? descriptor.get.call(gateway) : descriptor?.value;
  expect(value, `@omega/gateway exports ${name}`).toBeTypeOf("function");
  return value as T;
}

/** Every tag opened in `html` closes in it, in order, and no `<`, `>` or `&` is left outside a tag or an entity. */
function expectBalanced(html: string): void {
  const stack: string[] = [];
  for (const match of html.matchAll(/<(\/?)([a-z]+)(?: [^<>]*)?>/g)) {
    if (match[1] === "/") expect(stack.pop(), html).toBe(match[2]);
    else stack.push(match[2]!);
  }
  expect(stack, html).toEqual([]);
  const bare = html.replace(/<\/?[a-z]+(?: [^<>]*)?>/g, "").replace(/&(?:lt|gt|amp|quot);/g, "");
  expect(bare, html).not.toMatch(/[<>&]/);
}

const event: MessageEvent = { source: { platform: "fixture", chatId: "555", userId: "7", chatType: "dm" }, text: "hi", messageId: "m1" };
const runnerFor = (reply: string, progress?: string): GatewayRunner => ({
  async handle(_event, opts) {
    if (progress !== undefined) opts?.onProgress?.(progress);
    return { status: "ok", sessionKey: "fixture", reply };
  }
});
const botToken = `1:${"a".repeat(30)}`;

describe("channel reply formatting", () => {
  it("toSlackMrkdwn converts bold, links and code and escapes <!channel>", () => {
    const toSlackMrkdwn = exported<Format>("toSlackMrkdwn");
    expect(toSlackMrkdwn("**Ship it** now, see [the docs](https://example.com/a?b=1&c=2) and run `pnpm i`"))
      .toBe("*Ship it* now, see <https://example.com/a?b=1&amp;c=2|the docs> and run `pnpm i`");
    expect(toSlackMrkdwn("Hey <!channel> and <@U123> & <https://evil.example|click>"))
      .toBe("Hey &lt;!channel&gt; and &lt;@U123&gt; &amp; &lt;https://evil.example|click&gt;");
    expect(toSlackMrkdwn("[x](https://a.example/|<!channel>)")).not.toContain("<!");
    expect(toSlackMrkdwn("# Title\n- one\n1. two\n~~old~~ *it*")).toBe("*Title*\n• one\n1. two\n~old~ _it_");
    expect(toSlackMrkdwn("```js\nif (a < b) {}\n```")).toBe("```\nif (a &lt; b) {}\n```");
    expect(toSlackMrkdwn("Hello, Ada")).toBe("Hello, Ada");
    expect(createSlackAdapter({ botToken: "x".repeat(20) }).formatMessage?.("**a**")).toBe("*a*");
    expect(createSlackAdapter({ botToken: "x".repeat(20), format: "plain" }).formatMessage).toBeUndefined();
  });

  it("toTelegramHtml balances tags in every chunk", () => {
    const toTelegramHtml = exported<Format>("toTelegramHtml"), formatChunks = exported<FormatChunks>("formatChunks");
    expect(toTelegramHtml("**Bold** _it_ ~~gone~~ `a<b` [docs](https://example.com/?a=\"1\"&b=2) 1 < 2 & 3 > 2"))
      .toBe('<b>Bold</b> <i>it</i> <s>gone</s> <code>a&lt;b</code> <a href="https://example.com/?a=&quot;1&quot;&amp;b=2">docs</a> 1 &lt; 2 &amp; 3 &gt; 2');
    expect(toTelegramHtml("```ts\nconst a = 1 < 2;\n```")).toBe('<pre><code class="language-ts">const a = 1 &lt; 2;</code></pre>');
    expect(toTelegramHtml("[bad](javascript:alert(1)) [mention](tg://user?id=1)")).not.toContain("<a");
    const markdown = Array.from({ length: 120 }, (_, i) => `- **item ${i}** with [link](https://example.com/${i}) & \`code ${i}\``).join("\n") +
      "\n```\n" + "x < y\n".repeat(200) + "```";
    const chunks = formatChunks(markdown, 1000, toTelegramHtml);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) { expect(chunk.length).toBeLessThanOrEqual(1000); expectBalanced(chunk); }
    // The long code block is split, and each piece is a code block of its own.
    expect(chunks.filter(chunk => chunk.includes("<pre>")).length).toBeGreaterThan(1);
    expect(formatChunks(markdown, 1000, toTelegramHtml)).toEqual(chunks);
    // A code line longer than a message, and a block that opens on a chunk's last line, give no empty message.
    const visible = (html: string) => html.replace(/<[^>]+>/g, "").trim();
    for (const text of [`intro\n\`\`\`\n${"y".repeat(2500)}\n\`\`\`\nafter`, `${"a".repeat(990)}\n\`\`\`js\n${"b".repeat(500)}\n\`\`\``]) {
      const pieces = formatChunks(text, 1000, toTelegramHtml);
      const body = text.includes("y") ? "y" : "b"; // every code character arrives once
      expect(pieces.join("").split(body).length).toBe(text.split(body).length);
      for (const piece of pieces) { expect(piece.length).toBeLessThanOrEqual(1000); expectBalanced(piece); expect(visible(piece)).not.toBe(""); }
    }
  });

  it("toWhatsAppText maps **bold** to *bold*", () => {
    const toWhatsAppText = exported<Format>("toWhatsAppText");
    expect(toWhatsAppText("**bold** and _it_ ~~gone~~ [docs](https://example.com) `x`\n# Title\n- item"))
      .toBe("*bold* and _it_ ~gone~ docs (https://example.com) `x`\n*Title*\n• item");
    expect(toWhatsAppText("Hello, Ada")).toBe("Hello, Ada");
    expect(createWhatsAppAdapter({ accessToken: "x".repeat(20), phoneNumberId: "123" }).formatMessage?.("**a**")).toBe("*a*");
    expect(createWhatsAppAdapter({ accessToken: "x".repeat(20), phoneNumberId: "123", format: "plain" }).formatMessage).toBeUndefined();
  });

  it("formatMessage never splits an HTML tag across chunks", async () => {
    const shown: string[] = [];
    const adapter: PlatformAdapter = {
      platform: "fixture", maxMessageLength: 64,
      formatMessage: text => text.split("\n").map(line => `<b>${line.split("&").join("&amp;").split("<").join("&lt;").split(">").join("&gt;")}</b>`).join("\n"),
      async send(_chatId, content) { shown.push(content); return { success: true, messageId: String(shown.length) }; },
      async edit(_chatId, messageId, content) { shown.push(content); return { success: true, messageId }; }
    };
    const reply = `${"word a<b ".repeat(20)}\nlast & line`;
    const result = await deliverStreaming({ adapter, event, runner: runnerFor(reply, reply.slice(0, 150)) });
    expect(result.delivered).toBe(true);
    expect(shown.length).toBeGreaterThan(2);
    for (const text of shown) { expect(text.length).toBeLessThanOrEqual(64); expectBalanced(text); }
  });

  it("telegram: parse failure resends the chunk as plain text", async () => {
    const bodies: Array<Record<string, unknown>> = [], urls: string[] = [];
    const answers: Response[] = [];
    const refused = () => Response.json({ ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unsupported start tag \"x\" at byte offset 3" }, { status: 400 });
    const adapter = createTelegramAdapter({ botToken, fetch: async (url, init) => {
      urls.push(String(url)); bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return answers.shift() ?? Response.json({ ok: true, result: { message_id: 7 } });
    } });
    const html = adapter.formatMessage?.("**Done**: 1 < 2, see [docs](https://example.com/?a=1&b=2)") ?? "";
    expect(html).toBe('<b>Done</b>: 1 &lt; 2, see <a href="https://example.com/?a=1&amp;b=2">docs</a>');
    answers.push(refused());
    expect(await adapter.send("555", html)).toEqual({ success: true, messageId: "7" });
    expect(bodies).toEqual([{ chat_id: "555", text: html, parse_mode: "HTML" }, { chat_id: "555", text: "Done: 1 < 2, see docs (https://example.com/?a=1&b=2)" }]);
    // Text with nothing to convert goes without parse_mode, exactly as before.
    bodies.length = 0;
    expect(await adapter.send("555", "Hello, Ada")).toMatchObject({ success: true });
    expect(bodies).toEqual([{ chat_id: "555", text: "Hello, Ada" }]);
    // Any other refusal is not sent again.
    bodies.length = 0; answers.push(Response.json({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, { status: 400 }));
    expect(await adapter.send("555", html)).toMatchObject({ success: false, error: "Bad Request: chat not found" });
    expect(bodies).toHaveLength(1);
    // An edit falls back the same way, once.
    bodies.length = 0; answers.push(refused());
    expect(await adapter.edit?.("555", "100", html)).toEqual({ success: true, messageId: "100" });
    expect(bodies).toEqual([{ chat_id: "555", message_id: 100, text: html, parse_mode: "HTML" },
      { chat_id: "555", message_id: 100, text: "Done: 1 < 2, see docs (https://example.com/?a=1&b=2)" }]);
    expect(urls.at(-1)).toMatch(/\/editMessageText$/);
  });

  it("telegram: the plain resend keeps angle-bracket text that is not a generated tag", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let refuse = true;
    const adapter = createTelegramAdapter({ botToken, fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (!refuse) return Response.json({ ok: true, result: { message_id: 8 } });
      refuse = false;
      return Response.json({ ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unsupported start tag \"name\" at byte offset 4" }, { status: 400 });
    } });
    const raw = 'use <name> here, <b>keep</b> a < b > c and <a href="https://example.com">docs</a>';
    expect(await adapter.send("555", raw)).toEqual({ success: true, messageId: "8" });
    expect(bodies).toEqual([{ chat_id: "555", text: raw, parse_mode: "HTML" },
      { chat_id: "555", text: "use <name> here, keep a < b > c and docs (https://example.com)" }]);
  });

  it("a link whose href holds a double quote or an injected attribute stays one escaped href in Telegram and email output", () => {
    const formats: [string, Format][] = [["toTelegramHtml", exported<Format>("toTelegramHtml")], ["toEmailHtml", exported<Format>("toEmailHtml")]];
    const hrefs = ['https://example.com/?q="x"', 'https://example.com/"onmouseover="alert(1)', 'https://example.com/a" onmouseover="alert(1)'];
    for (const [name, format] of formats) {
      for (const href of hrefs) {
        const html = format(`see [docs](${href}) now`);
        // Every anchor is exactly <a href="..."> with no raw double quote inside the value, so no attribute can be added.
        for (const tag of html.match(/<a\b[^>]*>/g) ?? []) expect(tag, `${name} ${href}`).toMatch(/^<a href="[^"]*">$/);
        // A href with a space is not a link and stays plain text, where a quote adds no attribute. Inside a tag, an escaped
        // quote keeps the text inside the href value, so look for an attribute only after removing every quoted value.
        for (const tag of html.match(/<[^>]*>/g) ?? []) expect(tag.replace(/"[^"]*"/g, '""'), `${name} ${href}`).not.toMatch(/onmouseover/i);
        expect(html, `${name} ${href}`).not.toMatch(/<a\b[^>]*\sonmouseover\s*=/i);
      }
    }
  });
  it("toTelegramHtml writes code inside bold or a link as text", () => {
    const toTelegramHtml = exported<Format>("toTelegramHtml");
    expect(toTelegramHtml("**Run `x < y`** and see [the `cfg` docs](https://example.com) or `z`"))
      .toBe('<b>Run x &lt; y</b> and see <a href="https://example.com">the cfg docs</a> or <code>z</code>');
    expect(toTelegramHtml("# Use `npm`")).toBe("<b>Use npm</b>");
  });

  it("gmail reply carries text/plain and text/html alternatives", async () => {
    const sent: string[] = [];
    const transport: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.href === "https://oauth2.googleapis.com/token") return Response.json({ access_token: randomBytes(24).toString("hex"), expires_in: 3600, token_type: "Bearer" });
      if (url.pathname.endsWith("/messages/send")) { sent.push(String((JSON.parse(String(init?.body)) as { raw: string }).raw)); return Response.json({ id: "sent-1", threadId: "gmail-thread" }); }
      throw new Error("Unexpected fixture URL");
    };
    const adapter = createGmailAdapter({ address: "agent@example.test", pushAudience: "https://deployment.example/channels/gmail/greet",
      pushServiceAccount: "push@fixture.iam.gserviceaccount.com", clientId: randomBytes(24).toString("hex"), clientSecret: randomBytes(24).toString("hex"),
      refreshToken: randomBytes(24).toString("hex"), fetch: transport });
    const inbound: GmailInboundMessage = { id: "m1", threadId: "gmail-thread", from: "ada@example.test", subject: "A question",
      messageId: "<m1@example.test>", references: "<root@example.test>", text: "Hello" };
    const markdown = "**Shipped** with [notes](https://example.com/?a=1&b=2)\n\n- one\n- two <script>alert(1)</script>";
    await adapter.reply(inbound, markdown);
    const raw = Buffer.from(sent[0]!, "base64url").toString("utf8");
    const split = raw.indexOf("\r\n\r\n"), headers = raw.slice(0, split), body = raw.slice(split + 4);
    const boundary = /^Content-Type: multipart\/alternative; boundary="([^"]+)"$/m.exec(headers)?.[1];
    expect(boundary).toBeDefined();
    expect(headers).toContain("In-Reply-To: <m1@example.test>\r\n");
    const parts = body.split(`--${boundary}`).slice(1, -1).map(part => {
      const at = part.indexOf("\r\n\r\n");
      return { head: part.slice(0, at), text: Buffer.from(part.slice(at + 4).replace(/\r\n/g, ""), "base64").toString("utf8") };
    });
    expect(body.trimEnd().endsWith(`--${boundary}--`)).toBe(true);
    expect(parts.map(part => part.head.trim())).toEqual([
      "Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64",
      "Content-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64"
    ]);
    expect(parts[0]!.text).toBe(markdown);
    expect(parts[1]!.text).toContain("<strong>Shipped</strong>");
    expect(parts[1]!.text).toContain('<a href="https://example.com/?a=1&amp;b=2">notes</a>');
    expect(parts[1]!.text).toContain("<li>two &lt;script&gt;alert(1)&lt;/script&gt;</li>");
    expect(parts[1]!.text).not.toContain("<script");
    // Plain text, and an explicit plain reply, stay one text/plain part.
    await adapter.reply(inbound, "Hello, Ada");
    await adapter.reply(inbound, markdown, { format: "plain" });
    expect(sent).toHaveLength(3);
    for (const value of sent.slice(1)) {
      const mail = Buffer.from(value, "base64url").toString("utf8");
      expect(mail).toContain("\r\nContent-Type: text/plain; charset=UTF-8\r\n"); expect(mail).not.toMatch(/multipart|text\/html/);
    }
  });

  it("resumed send after restart re-sends byte-identical formatted chunks", async () => {
    const reply = Array.from({ length: 150 }, (_, i) => `**Step ${i}**: run \`task ${i}\` & check <output>`).join("\n");
    const run = async (start: number, failAt?: number) => {
      const texts: string[] = []; let calls = 0, recorded = start;
      const adapter = createTelegramAdapter({ botToken, fetch: async (_url, init) => {
        calls += 1;
        if (calls === failAt) return Response.json({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, { status: 400 });
        texts.push(String((JSON.parse(String(init?.body)) as { text: string }).text));
        return Response.json({ ok: true, result: { message_id: calls } });
      } });
      await deliverStreaming({ adapter, event, runner: runnerFor(reply), progress: { start, onSent: count => { recorded = count; } } });
      return { texts, recorded };
    };
    const clean = await run(0);
    expect(clean.texts.length).toBeGreaterThan(2);
    for (const text of clean.texts) { expect(text).toContain("<b>"); expect(text.length).toBeLessThanOrEqual(4096); expectBalanced(text); }
    const interrupted = await run(0, 2);
    expect(interrupted.recorded).toBe(1);
    const resumed = await run(interrupted.recorded);
    expect(resumed.texts).toEqual(clean.texts.slice(1));
  });
});
