import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalOnlyError } from "./local-only.js";
import { localOnlyFetch, sameHostFetch, showsEveryKey } from "./same-host-fetch.js";

/** A second copy of the sender, as another package has one. A test in the CLI keeps the copies equal. */
vi.resetModules();
const other = await import("./same-host-fetch.js");

/** Local-only mode and the rule for redirects are one sender: either one first, on or off. */

const LOCAL = "http://127.0.0.1:9/v1";
const REMOTE = "https://models.example/v1";
const KEY = { headers: { authorization: "Bearer k" } };

/** A fetch that answers `answers` in turn, and what it was asked. */
function recorded(...answers: Response[]) {
  const asked: Array<{ url: string; init: RequestInit | undefined }> = [];
  const send = (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(input), init });
    return answers.shift() ?? new Response("ok");
  }) as typeof fetch;
  return { asked, send };
}
const redirect = (location: string): Response =>
  new Response(null, { status: 307, headers: { location } });

afterEach(() => vi.unstubAllEnvs());

const ORDERS: ReadonlyArray<readonly [string, (send: typeof fetch) => typeof fetch]> = [
  ["sameHostFetch alone", (send) => sameHostFetch(send, { what: "Web search" })],
  ["the check inside", (send) => sameHostFetch(localOnlyFetch(send, "Web search"))],
  ["the check outside", (send) => localOnlyFetch(sameHostFetch(send), "Web search")],
  [
    "the check of another package inside",
    (send) => sameHostFetch(other.localOnlyFetch(send, "Web search")),
  ],
  [
    "the sender of another package outside",
    (send) => other.sameHostFetch(localOnlyFetch(send, "Web search")),
  ],
];

describe.each(ORDERS)("one sender, %s", (_name, wrap) => {
  it("on: refuses another machine before anything is sent", async () => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    const { asked, send } = recorded();
    await expect(wrap(send)(REMOTE, KEY)).rejects.toThrow(
      /^Web search is off in local-only mode \(OMEGA_LOCAL_ONLY=1\).* Nothing was sent\.$/u,
    );
    expect(asked).toEqual([]);
  });

  it("on: follows no redirect, not even on the same host", async () => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    const { asked, send } = recorded(redirect(`${LOCAL}/moved`));
    await expect(wrap(send)(LOCAL, KEY)).rejects.toBeInstanceOf(LocalOnlyError);
    expect(asked).toHaveLength(1);
  });

  it("off: keeps the rule for redirects", async () => {
    const same = recorded(redirect(`${REMOTE}/moved`));
    expect(await (await wrap(same.send)(REMOTE, KEY)).text()).toBe("ok");
    expect(same.asked.map(({ url }) => url)).toEqual([REMOTE, `${REMOTE}/moved`]);
    const elsewhere = recorded(redirect("https://elsewhere.example/v1"));
    await expect(wrap(elsewhere.send)(REMOTE, KEY)).rejects.toThrow(
      "Nothing was sent to https://elsewhere.example",
    );
    expect(elsewhere.asked).toHaveLength(1);
  });
});

describe("the check alone", () => {
  it("off: passes the same arguments on, and is seen through", async () => {
    const seen: unknown[][] = [];
    const send = (async (...args: unknown[]) => {
      seen.push(args);
      return new Response("ok");
    }) as typeof fetch;
    const init = { method: "POST" };
    await localOnlyFetch(send)(REMOTE, init);
    expect(seen[0]?.[0]).toBe(REMOTE);
    expect(seen[0]?.[1]).toBe(init);
    expect(showsEveryKey(localOnlyFetch(globalThis.fetch))).toBe(true);
    expect(showsEveryKey(localOnlyFetch(send))).toBe(false);
  });

  it("stays when the sender around it asks for none, and is not added then", async () => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    const { asked, send } = recorded();
    const reason = "a tool the person connected";
    await expect(
      sameHostFetch(localOnlyFetch(send), { unchecked: reason })(REMOTE, KEY),
    ).rejects.toBeInstanceOf(LocalOnlyError);
    expect(asked).toEqual([]);
    expect((await sameHostFetch(send, { unchecked: reason })(REMOTE, KEY)).ok).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it("is added around a sender that goes unchecked, unless the caller around it says so too", async () => {
    const reason = "a tool the person connected";
    const { asked, send } = recorded();
    const inner = sameHostFetch(send, { unchecked: reason });
    expect(sameHostFetch(inner, { unchecked: reason })).toBe(inner);
    const init = { ...KEY, method: "POST" };
    await sameHostFetch(inner, { what: "Web search" })(REMOTE, init);
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    for (const outer of [
      sameHostFetch(inner, { what: "Web search" }),
      sameHostFetch(inner, { what: "Web search", keyInBody: true }),
      other.sameHostFetch(sameHostFetch(inner, { what: "Web search" })),
    ])
      await expect(outer(REMOTE, init)).rejects.toThrow("Web search is off in local-only mode");
    expect(asked).toHaveLength(1);
  });

  it("tells about the first send, as the rule for redirects does", async () => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    const { asked, send } = recorded();
    const told = vi.fn();
    const init = { method: "POST" };
    await sameHostFetch(send, { onFirstSend: told })(LOCAL, init);
    expect(told).toHaveBeenCalledExactlyOnceWith(init, asked[0]?.init);
  });
});
