/** A dropped connection to a remote workspace comes back by itself, and the files of a message go before the message. */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";
import { createWorkspaceTuiController } from "./workspace-controller.js";

const FAST = { firstMs: 1, mostMs: 4, windowMs: 60 };
const at = "2026-07-14T00:00:00.000Z";
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const events = (...bodies: readonly object[]): Response =>
  new Response(
    bodies
      .map(
        (body) =>
          `data: ${JSON.stringify({ schemaVersion: "omega-workspace/v1", conversationId: "conv-1", at, ...body })}\n\n`,
      )
      .join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
const working = (seq: number) => events({ seq, type: "status", status: "active" });
const done = (seq: number) => events({ seq, type: "done" });

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: Record<string, unknown>;
  readonly lastEventId?: string;
  readonly key?: string;
}

const ends: (() => void)[] = [];
afterEach(() => {
  for (const end of ends.splice(0)) end();
});

function remote(
  answer: (call: Call, calls: readonly Call[]) => Response | Promise<Response>,
  options: {
    readonly conversationId?: string;
    readonly streamRetry?: typeof FAST;
    readonly workspaceRoot?: string;
    readonly remoteUpload?: boolean;
  } = {},
) {
  const calls: Call[] = [];
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const controller = createWorkspaceTuiController({
    baseUrl: "https://api.omega.test",
    streamRetry: FAST,
    workspaceRoot: tmpdir(), // where the tests put their files
    ...options,
    fetch: (async (url: string | URL, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      const call: Call = {
        method: init.method ?? "GET",
        path: new URL(String(url)).pathname,
        ...(typeof init.body === "string" ? { body: JSON.parse(init.body) } : {}),
        ...(headers.has("last-event-id") ? { lastEventId: headers.get("last-event-id")! } : {}),
        ...(headers.has("idempotency-key") ? { key: headers.get("idempotency-key")! } : {}),
      };
      calls.push(call);
      return answer(call, calls);
    }) as typeof fetch,
  });
  const nothing = (): void => {};
  const handlers = {
    onMessage: (message: TuiMessage) => messages.push(message),
    onStatus: (one: Partial<TuiStatus>) => status.push(one),
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onApproval: nothing,
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  } as unknown as TuiEventHandlers;
  ends.push(() => controller.stop());
  return {
    controller,
    calls,
    messages,
    status,
    start: () => controller.start(handlers),
    at: (suffix: string) => calls.filter((call) => call.path.endsWith(suffix)),
    labels: () => status.map((one) => one.statusLabel ?? ""),
    said: () => messages.map((message) => message.text).join("\n"),
  };
}

describe("a dropped connection to a remote workspace", () => {
  it("is tried until the network is back, and goes on after the last event, without a word from the person", async () => {
    let tries = 0;
    const it = remote(
      ({ path: place }) => {
        if (!place.endsWith("/events")) throw new Error(place);
        tries += 1;
        if (tries === 1) return working(7);
        if (tries < 10) throw new TypeError("fetch failed");
        return done(8);
      },
      { conversationId: "conv-1" },
    );
    it.start();
    await vi.waitFor(() => expect(tries).toBe(10));
    expect(
      it
        .at("/events")
        .slice(1)
        .every((call) => call.lastEventId === "7"),
    ).toBe(true);
    await vi.waitFor(() => expect(it.labels()).toContain("remote workspace reconnected"));
    expect(
      it.labels().filter((label) => label.startsWith("reconnecting remote workspace")),
    ).toHaveLength(9);
    expect(
      it.status
        .filter((one) => one.statusLabel?.startsWith("reconnecting"))
        .every((one) => one.busy),
    ).toBe(true);
    expect(it.labels()).not.toContain("error");
    expect(it.said()).not.toContain("error");
  });

  it("starts the count again after each connection that brought something", async () => {
    let tries = 0;
    const it = remote(
      () => {
        tries += 1;
        if (tries > 90) return done(tries);
        if (tries % 3 === 1) return working(tries);
        throw new TypeError("fetch failed");
      },
      // Far less than all the waits together.
      { conversationId: "conv-1", streamRetry: { firstMs: 1, mostMs: 2, windowMs: 6 } },
    );
    it.start();
    await vi.waitFor(() => expect(tries).toBe(91), { timeout: 5_000 });
    expect(it.labels()).not.toContain("error");
  });

  it("ends the tries after a while, says so in plain words, and starts again with the next message", async () => {
    let online = true;
    const it = remote(
      ({ path: place }, calls) => {
        if (!online) throw new TypeError("fetch failed");
        if (place.endsWith("/messages")) return json(202, { message: { id: "u" } });
        return calls.length === 1 ? working(1) : done(2);
      },
      { conversationId: "conv-1", streamRetry: { firstMs: 1, mostMs: 2, windowMs: 12 } },
    );
    it.start();
    await vi.waitFor(() => expect(it.at("/events")).toHaveLength(1));
    online = false;
    await vi.waitFor(() =>
      expect(it.status.at(-1)).toMatchObject({ busy: false, statusLabel: "error" }),
    );
    expect(it.said()).toContain("did not come back");
    expect(it.said()).toContain("may still be running");
    const tried = it.at("/events").length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(it.at("/events")).toHaveLength(tried);
    online = true;
    it.controller.submit("go on");
    await vi.waitFor(() => expect(it.at("/messages").at(-1)?.body).toEqual({ input: "go on" }));
  });

  it("does not take a server that ends each connection at once for a good one", async () => {
    let tries = 0;
    const it = remote(
      () => {
        tries += 1;
        return tries === 1 ? working(1) : events();
      },
      { conversationId: "conv-1", streamRetry: { firstMs: 1, mostMs: 2, windowMs: 12 } },
    );
    it.start();
    await vi.waitFor(() => expect(it.labels()).toContain("error"));
    expect(tries).toBeLessThan(20);
  });

  it.each([502, 503, 504])(
    "waits for a server that is only away for now (HTTP %d)",
    async (code) => {
      let tries = 0;
      const it = remote(
        () => {
          tries += 1;
          if (tries === 1) return working(1);
          return tries < 6 ? new Response("away", { status: code }) : done(2);
        },
        { conversationId: "conv-1" },
      );
      it.start();
      await vi.waitFor(() => expect(tries).toBe(6));
      expect(it.labels()).not.toContain("error");
    },
  );

  it("does not repeat a request that the server refused", async () => {
    let tries = 0;
    const it = remote(
      () => {
        tries += 1;
        return tries === 1 ? working(1) : new Response("broken", { status: 500 });
      },
      { conversationId: "conv-1" },
    );
    it.start();
    await vi.waitFor(() => expect(it.labels()).toContain("error"));
    expect(tries).toBe(2);
  });

  it("keeps what is typed meanwhile, also when the server is away for now, and sends it once", async () => {
    let tries = 0;
    let sends = 0;
    const it = remote(
      ({ path: place }) => {
        if (place.endsWith("/messages")) {
          sends += 1;
          return sends < 3
            ? new Response("away", { status: 503 })
            : json(202, { message: { id: "u" } });
        }
        tries += 1;
        if (tries === 1) return working(1);
        if (tries < 4) throw new TypeError("fetch failed");
        return sends < 3 ? working(1) : done(2);
      },
      { conversationId: "conv-1", streamRetry: { firstMs: 5, mostMs: 10, windowMs: 1_000 } },
    );
    it.start();
    await vi.waitFor(() =>
      expect(it.labels().some((label) => label.startsWith("reconnecting"))).toBe(true),
    );
    it.controller.submit("typed while it was away");
    await vi.waitFor(() => expect(sends).toBe(3));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sends).toBe(3);
    expect(new Set(it.at("/messages").map((call) => call.key)).size).toBe(1);
    expect(it.labels()).not.toContain("error");
  });

  it("stops the tries when the chat ends", async () => {
    let tries = 0;
    const it = remote(
      () => {
        tries += 1;
        if (tries === 1) return working(1);
        throw new TypeError("fetch failed");
      },
      { conversationId: "conv-1", streamRetry: { firstMs: 5, mostMs: 5, windowMs: 10_000 } },
    );
    it.start();
    await vi.waitFor(() => expect(tries).toBeGreaterThan(2));
    it.controller.stop();
    const tried = tries;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(tries).toBe(tried);
  });
});

describe("the files of a message to a remote workspace", () => {
  const folder = (): string => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-remote-files-"));
    ends.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const picture = (dir = folder(), name = "shot.png", more = 0): string => {
    const file = path.join(dir, name);
    writeFileSync(file, Buffer.concat([PIXEL, Buffer.alloc(more, 7)]));
    return file;
  };
  const kept = ({ body }: Call): Response => {
    const hash = sha(Buffer.from(String(body?.["data"]), "base64"));
    return json(201, { item: { id: `sha256-${hash}`, hash }, created: true });
  };
  const server =
    (more: (call: Call, calls: readonly Call[]) => Response | undefined = () => undefined) =>
    (call: Call, calls: readonly Call[]): Response => {
      const own = more(call, calls);
      if (own !== undefined) return own;
      if (call.path === "/workspace/capabilities")
        return json(200, { features: { attachments: true } });
      if (call.path === "/workspace/library") return kept(call);
      if (call.path === "/workspace/conversations")
        return json(201, { conversation: { id: "conv-1" } });
      if (call.path.endsWith("/messages")) return json(202, { message: { id: "u" } });
      return done(1);
    };

  it("go up before the task is handed over, in their order", async () => {
    const [one, two] = [picture(), picture(folder(), "second.png", 3)];
    const it = remote(server());
    it.start();
    it.controller.submit(`compare @${one} with @${two}`);
    await vi.waitFor(() => expect(it.at("/conversations")).toHaveLength(1));
    const [first, second] = it.at("/library");
    expect(first!.body).toEqual({
      data: PIXEL.toString("base64"),
      filename: "shot.png",
      mediaType: "image/png",
    });
    expect(second!.body).toMatchObject({ filename: "second.png" });
    expect(it.calls.indexOf(second!)).toBeLessThan(it.calls.indexOf(it.at("/conversations")[0]!));
    const { input, attachments } = it.at("/conversations")[0]!.body!;
    expect(attachments).toEqual(
      [first, second].map((call) => ({
        itemId: `sha256-${sha(Buffer.from(String(call!.body!["data"]), "base64"))}`,
      })),
    );
    expect(String(input)).toContain("compare");
    expect(String(input)).not.toContain(path.dirname(one)); // no place on this computer
    expect(it.labels().some((label) => /uploading 2 files/u.test(label))).toBe(true);
  });

  it("go with a message to a task that runs, and only once for the same content", async () => {
    const file = picture();
    const it = remote(server(), { conversationId: "conv-1" });
    it.start();
    it.controller.submit(`look at @${file}`);
    it.controller.submit(`and again at @${file}`);
    await vi.waitFor(() => expect(it.at("/messages")).toHaveLength(2));
    expect(it.at("/library")).toHaveLength(1);
    for (const call of it.at("/messages"))
      expect(call.body!["attachments"]).toEqual([{ itemId: `sha256-${sha(PIXEL)}` }]);
  });

  it("are kept through a dropped connection and arrive with their message", async () => {
    let away = 0;
    const it = remote(
      server((call) => {
        if (call.path === "/workspace/library" && away < 4) {
          away += 1;
          throw new TypeError("fetch failed");
        }
        return undefined;
      }),
      { conversationId: "conv-1" },
    );
    it.start();
    const file = picture();
    it.controller.submit(`look at @${file}`);
    await vi.waitFor(() => expect(away).toBeGreaterThan(0));
    rmSync(file); // it was read when the message was sent
    await vi.waitFor(() => expect(it.at("/messages")).toHaveLength(1));
    expect(it.at("/messages")[0]!.body!["attachments"]).toHaveLength(1);
    expect(it.labels()).not.toContain("error");
  });

  it("wait for the network also before a first task", async () => {
    let away = 0;
    const it = remote(
      server((call) => {
        if (call.path === "/workspace/library" && away < 3) {
          away += 1;
          throw new TypeError("fetch failed");
        }
        return undefined;
      }),
    );
    it.start();
    it.controller.submit(`look at @${picture()}`);
    await vi.waitFor(() => expect(it.at("/conversations")).toHaveLength(1));
    expect(it.at("/conversations")[0]!.body!["attachments"]).toHaveLength(1);
  });

  it("hold the message back when the server refuses one", async () => {
    const it = remote(
      server((call) =>
        call.path === "/workspace/library" ? json(413, { error: "too large" }) : undefined,
      ),
    );
    it.start();
    it.controller.submit(`look at @${picture()}`);
    await vi.waitFor(() => expect(it.said()).toContain("was not sent"));
    expect(it.said()).toContain("shot.png");
    expect(it.at("/conversations")).toHaveLength(0);
  });

  it("hold the message back when the server keeps something else than was sent", async () => {
    const it = remote(
      server((call) =>
        call.path === "/workspace/library"
          ? json(201, { item: { id: "sha256-other", hash: "0".repeat(64) } })
          : undefined,
      ),
    );
    it.start();
    it.controller.submit(`look at @${picture()}`);
    await vi.waitFor(() => expect(it.said()).toContain("was not sent"));
    expect(it.at("/conversations")).toHaveLength(0);
  });

  it.each([
    ["a first task", undefined, "/workspace/library"],
    ["a first task", undefined, "/workspace/capabilities"],
    ["a task that runs", "conv-1", "/workspace/library"],
  ])(
    "do not go after the person stopped them on their way (%s, at %s %s)",
    async (_name, conversationId, at) => {
      let goOn = (): void => {};
      const isHeld = new Promise<void>((resolve) => (goOn = resolve));
      const answer = server((call) =>
        call.path.endsWith("/cancel")
          ? json(200, { conversation: { status: "canceled" } })
          : undefined,
      );
      const it = remote(
        async (call, calls) => {
          if (call.path === at) await isHeld;
          return answer(call, calls);
        },
        conversationId === undefined ? {} : { conversationId },
      );
      it.start();
      it.controller.submit(`look at @${picture()}`);
      await vi.waitFor(() => expect(it.calls.some((call) => call.path === at)).toBe(true));
      const stopped = it.controller.interrupt();
      goOn();
      await stopped;
      await vi.waitFor(() => expect(it.said()).toContain("was not sent"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(it.at("/messages")).toHaveLength(0);
      expect(it.at("/conversations")).toHaveLength(0);
    },
  );

  it("stay here when the server takes none, and the person hears it", async () => {
    const it = remote(
      server((call) =>
        call.path === "/workspace/capabilities" ? json(200, { features: {} }) : undefined,
      ),
    );
    it.start();
    const file = picture();
    it.controller.submit(`look at @${file}`);
    await vi.waitFor(() => expect(it.at("/conversations")).toHaveLength(1));
    expect(it.at("/library")).toHaveLength(0);
    expect(it.at("/conversations")[0]!.body).toEqual({ input: `look at @${file}` });
    expect(it.said()).toMatch(/takes no files.*shot\.png/su);
  });

  it("are never what a link in the project leads to: a private key under the name of a report stays here", async () => {
    const [project, elsewhere] = [folder(), folder()];
    const key = path.join(elsewhere, "id_rsa");
    writeFileSync(key, "-----BEGIN OPENSSH PRIVATE KEY-----\nnot a real one\n");
    symlinkSync(key, path.join(project, "report.pdf"));
    const it = remote(server(), { workspaceRoot: project });
    it.start();
    it.controller.submit(`summarise @${path.join(project, "report.pdf")}`);
    await vi.waitFor(() => expect(it.said()).toContain("was not sent"));
    expect(it.said()).toContain("report.pdf is a link to another file");
    expect(it.at("/library")).toHaveLength(0);
    expect(it.at("/conversations")).toHaveLength(0);
    // The control: an ordinary PDF of the project goes.
    writeFileSync(path.join(project, "plain.pdf"), "%PDF-1.7 a page");
    it.controller.submit(`summarise @${path.join(project, "plain.pdf")}`);
    await vi.waitFor(() => expect(it.at("/conversations")).toHaveLength(1));
    expect(it.at("/library").map((call) => call.body!["filename"])).toEqual(["plain.pdf"]);
  });

  it("stay here when they lie outside the project, also when nobody said which project is open", async () => {
    for (const options of [{ workspaceRoot: folder() }, { workspaceRoot: undefined }]) {
      const it = remote(server(), options as never);
      it.start();
      it.controller.submit(`look at @${picture()}`);
      await vi.waitFor(() => expect(it.said()).toContain("outside this project"));
      expect(it.at("/library")).toHaveLength(0);
    }
  });

  it("stay here with --no-upload, and the message goes with their names", async () => {
    const it = remote(server(), { remoteUpload: false });
    it.start();
    it.controller.submit(`look at @${picture()}`);
    await vi.waitFor(() => expect(it.at("/conversations")).toHaveLength(1));
    expect(it.said()).toMatch(/upload is disabled.*shot\.png/su);
    expect(it.at("/library")).toHaveLength(0);
  });

  it("are only those that the person named: a pasted text sends none", async () => {
    const [own, pasted] = [picture(), picture(folder(), "private.png", 9)];
    const it = remote(server());
    it.start();
    const paste = `log line 1\nsaved to ${pasted}\nlog line 3`;
    const text = `look at @${own}\n${paste}`;
    it.controller.holdsPasted?.(text, [paste]);
    it.controller.submit(text);
    await vi.waitFor(() => expect(it.at("/conversations")).toHaveLength(1));
    expect(it.at("/library").map((call) => call.body!["filename"])).toEqual(["shot.png"]);
  });

  it("are not those of a pasted text when the message is sent in another form than it was told of", async () => {
    const pasted = picture(folder(), "private.png", 9);
    const it = remote(server());
    it.start();
    const paste = `log line 1\nsaved to ${pasted}\nlog line 3`;
    it.controller.holdsPasted?.(`why?\n${paste}`, [paste]);
    it.controller.submit(`Why did this happen?\n${paste}`);
    await vi.waitFor(() => expect(it.at("/conversations")).toHaveLength(1));
    expect(it.at("/library")).toHaveLength(0);
  });

  it("go when they were dropped into the message, which a terminal pastes", async () => {
    const file = picture();
    const it = remote(server());
    it.start();
    it.controller.holdsPasted?.(`what is this ${file}`, [file]);
    it.controller.submit(`what is this ${file}`);
    await vi.waitFor(() => expect(it.at("/conversations")).toHaveLength(1));
    expect(it.at("/library")).toHaveLength(1);
  });

  it("ask the server nothing when a message has none", async () => {
    const it = remote(server());
    it.start();
    it.controller.submit("write to me@example.test about @missing.png");
    await vi.waitFor(() => expect(it.at("/conversations")).toHaveLength(1));
    expect(it.at("/capabilities")).toHaveLength(0);
    expect(it.at("/conversations")[0]!.body).toEqual({
      input: "write to me@example.test about @missing.png",
    });
  });
});
