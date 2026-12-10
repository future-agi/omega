import { describe, expect, it, vi } from "vitest";
import { handlePushConfig, MemoryPushConfigStore, PushConfigError } from "./a2a-push.js";
import { createPushDispatcher, type PushPost } from "./a2a-push-delivery.js";

const url = "https://hooks.example.test/callback";
const secret = "fixture-only-not-a-real-credential";
const v1 = ["CreateTaskPushNotificationConfig", "GetTaskPushNotificationConfig",
  "ListTaskPushNotificationConfigs", "DeleteTaskPushNotificationConfig"] as const;
const legacy = ["tasks/pushNotificationConfig/set", "tasks/pushNotificationConfig/get",
  "tasks/pushNotificationConfig/list", "tasks/pushNotificationConfig/delete"] as const;
function setup() {
  const store = new MemoryPushConfigStore();
  const taskVisible = vi.fn(async (id: string) => id === "r1" || id === "r2");
  return { store, taskVisible, call: (method: string, params: unknown) => handlePushConfig(method, params, { store, taskVisible }) };
}
const invalid = { status: 400, code: -32602 };
const missing = { status: 404, code: -32001, message: "Task not found" };

describe("A2A push config P1", () => {
  it("v1 CRUD uses flat configs, configs envelope, empty delete object, and no kind", async () => {
    const { call, store } = setup();
    const created = await call(v1[0], { taskId: "r1", url });
    const id = store.list("r1")[0]!.id;
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(created).toEqual({ taskId: "r1", id, url });
    expect(await call(v1[1], { taskId: "r1", id })).toEqual(created);
    expect(await call(v1[2], { taskId: "r1" })).toEqual({ configs: [created], nextPageToken: "" });
    expect(await call(v1[3], { taskId: "r1", id })).toEqual({});
    expect(await call(v1[3], { taskId: "r1", id })).toEqual({});
    expect(await call(v1[2], { taskId: "r1" })).toEqual({ configs: [], nextPageToken: "" });
    await expect(call(v1[1], { taskId: "r1", id })).rejects.toMatchObject(missing);
  });

  it("0.3 CRUD uses nested config, array list, optional get ID, and null delete", async () => {
    const { call, store } = setup();
    const created = await call(legacy[0], { taskId: "r1", pushNotificationConfig: { url } });
    const id = store.list("r1")[0]!.id;
    expect(created).toEqual({ taskId: "r1", pushNotificationConfig: { id, url } });
    expect(await call(legacy[1], { id: "r1" })).toEqual(created);
    expect(await call(legacy[1], { id: "r1", pushNotificationConfigId: id })).toEqual(created);
    expect(await call(legacy[2], { id: "r1", metadata: { source: "fixture" } })).toEqual([created]);
    expect(await call(legacy[3], { id: "r1", pushNotificationConfigId: id })).toBeNull();
    expect(await call(legacy[3], { id: "r1", pushNotificationConfigId: id })).toBeNull();
    expect(await call(legacy[2], { id: "r1" })).toEqual([]);
  });

  it("both method families share config IDs but render their own shape", async () => {
    const { call } = setup();
    await call(legacy[0], { taskId: "r1", pushNotificationConfig: { id: "chosen", url } });
    expect(await call(v1[1], { taskId: "r1", id: "chosen" })).toEqual({ taskId: "r1", id: "chosen", url });
    await call(v1[0], { taskId: "r1", id: "chosen", url: `${url}/updated` });
    expect(await call(legacy[1], { id: "r1", pushNotificationConfigId: "chosen" }))
      .toEqual({ taskId: "r1", pushNotificationConfig: { id: "chosen", url: `${url}/updated` } });
  });

  it.each([true, false])("stores secrets but omits them from create/get/list responses (v1=%s)", async (modern) => {
    const { call, store } = setup(), methods = modern ? v1 : legacy;
    const authentication = modern ? { scheme: "Bearer", credentials: secret } : { schemes: ["Bearer"], credentials: secret };
    const config = { url, token: secret, authentication };
    const created = await call(methods[0], modern ? { taskId: "r1", ...config } : { taskId: "r1", pushNotificationConfig: config });
    const saved = store.list("r1")[0]!;
    expect(saved).toMatchObject(config);
    const get = await call(methods[1], modern ? { taskId: "r1", id: saved.id } : { id: "r1", pushNotificationConfigId: saved.id });
    const list = await call(methods[2], modern ? { taskId: "r1" } : { id: "r1" });
    for (const result of [created, get, list]) {
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain('"token"');
      expect(JSON.stringify(result)).not.toContain('"authentication"');
    }
    authentication.credentials = "mutated-input";
    saved.authentication!.credentials = "mutated-read";
    expect(store.list("r1")[0]!.authentication!.credentials).toBe(secret);
  });

  const rejectedUrls = [
    "http://hooks.example.test/callback", "ftp://hooks.example.test/callback", "not a URL", "https:///",
    "https://user:pass@hooks.example.test/", "https://user@hooks.example.test/", "https://@hooks.example.test/",
    "https://hooks.example.test/#fragment", "https://hooks.example.test/#", "https://localhost/", "https://LOCALHOST./",
    "https://127.0.0.1/", "https://127.255.255.254/", "https://2130706433/", "https://0x7f000001/", "https://0177.0.0.1/",
    "https://0.0.0.0/", "https://10.0.0.1/", "https://172.16.0.1/", "https://172.31.255.255/",
    "https://192.168.1.1/", "https://169.254.169.254/", "https://100.64.0.1/", "https://224.0.0.1/",
    "https://[::]/", "https://[::1]/", "https://[0:0:0:0:0:0:0:1]/", "https://[fc00::1]/", "https://[fdff::1]/",
    "https://[fe80::1]/", "https://[febf::1]/", "https://[fec0::1]/", "https://[ff02::1]/",
    "https://[::ffff:127.0.0.1]/", "https://[::ffff:192.168.1.1]/", "https://[::ffff:ac10:1]/",
    "https://[::127.0.0.1]/", "https://[64:ff9b::a00:1]/", "https://[fe80::1%25en0]/",
    " https://hooks.example.test/", "https://hooks.example.test/\n", "https://hooks.example.test\\@127.0.0.1/",
  ];
  it.each(rejectedUrls)("rejects unsafe callback %s for both create methods", async (callback) => {
    const { call, store } = setup();
    await expect(call(v1[0], { taskId: "r1", url: callback })).rejects.toMatchObject(invalid);
    await expect(call(legacy[0], { taskId: "r1", pushNotificationConfig: { url: callback } })).rejects.toMatchObject(invalid);
    expect(store.list("r1")).toEqual([]);
  });
  // 172.15.255.255 and 172.32.0.1 sit just outside 172.16.0.0/12, the guard's private-range edge; they are built
  // from octets because they are boundary values, not hosts. 203.0.113.10 is an RFC 5737 documentation address.
  const v4Url = (...octets: number[]): string => `https://${octets.join(".")}/`;
  it.each([url, "https://203.0.113.10/", v4Url(172, 15, 255, 255), v4Url(172, 32, 0, 1),
    "https://[2606:4700:4700::1111]/", "https://[::ffff:808:808]/"])("accepts public HTTPS callback %s", async (callback) => {
    const { call } = setup();
    expect(await call(v1[0], { taskId: "r1", url: callback })).toMatchObject({ url: callback });
  });

  it("caps concurrent creates at ten, permits updates at capacity, and frees deleted capacity per task", async () => {
    const { call, store } = setup();
    const results = await Promise.allSettled(Array.from({ length: 11 }, () => call(v1[0], { taskId: "r1", url })));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(10);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: invalid });
    const id = store.list("r1")[0]!.id;
    await call(v1[0], { taskId: "r1", id, url: `${url}/updated` });
    await call(v1[0], { taskId: "r2", url });
    expect(store.list("r1")).toHaveLength(10);
    expect(store.list("r2")).toHaveLength(1);
    await call(v1[3], { taskId: "r1", id });
    await call(v1[0], { taskId: "r1", url });
    expect(store.list("r1")).toHaveLength(10);
  });

  it.each([...v1, ...legacy])("masks absent and invisible tasks for %s before touching store", async (method) => {
    const { call, store, taskVisible } = setup();
    const list = vi.spyOn(store, "list"), set = vi.spyOn(store, "set"), remove = vi.spyOn(store, "delete");
    for (const taskId of ["absent", "hidden"]) {
      taskVisible.mockResolvedValue(false);
      const modern = !method.includes("/"), creating = method === v1[0] || method === legacy[0];
      const params = creating ? (modern ? { taskId, url } : { taskId, pushNotificationConfig: { url } })
        : modern ? { taskId, id: "cfg" } : { id: taskId, pushNotificationConfigId: "cfg" };
      await expect(call(method, params)).rejects.toMatchObject(missing);
      expect(taskVisible).toHaveBeenLastCalledWith(taskId);
    }
    expect(list).not.toHaveBeenCalled(); expect(set).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
  });

  it("checks visibility again after creation, does not mutate denied deletes, and isolates tasks", async () => {
    const { call, taskVisible, store } = setup();
    await call(v1[0], { taskId: "r1", id: "cfg", url });
    await expect(call(v1[1], { taskId: "r2", id: "cfg" })).rejects.toMatchObject(missing);
    taskVisible.mockResolvedValue(false);
    await expect(call(v1[3], { taskId: "r1", id: "cfg" })).rejects.toMatchObject(missing);
    expect(store.list("r1")).toHaveLength(1);
    taskVisible.mockRejectedValue(new Error("policy unavailable"));
    await expect(call(v1[2], { taskId: "r1" })).rejects.toThrow("policy unavailable");
  });

  it.each([
    [v1[0], null], [v1[0], []], [v1[0], { url }], [v1[0], { taskId: "bad/id", url }],
    [v1[0], { taskId: "r1", url: 123 }], [v1[0], { taskId: "r1", url, token: 1 }],
    [v1[0], { taskId: "r1", url, id: "bad/id" }], [v1[0], { taskId: "r1", url, authentication: {} }],
    [v1[0], { taskId: "r1", url, authentication: { schemes: ["Bearer"] } }],
    [v1[0], { taskId: "r1", url, authentication: { scheme: "Bearer", credentials: 123 } }],
    [v1[0], { taskId: "r1", url, tenant: "unmounted" }], [v1[1], { taskId: "r1" }],
    [v1[1], { id: "r1", pushNotificationConfigId: "cfg" }], [v1[3], { taskId: "r1", id: "" }],
    [v1[2], { taskId: "r1", pageSize: 0 }], [v1[2], { taskId: "r1", pageSize: 1.5 }],
    [v1[2], { taskId: "r1", pageSize: 101 }], [v1[2], { taskId: "r1", pageToken: 123 }],
    [v1[2], { taskId: "r1", pageToken: "unknown" }], [legacy[0], { taskId: "r1", url }],
    [legacy[0], { taskId: "r1", pushNotificationConfig: { url, authentication: { scheme: "Bearer" } } }],
    [legacy[0], { taskId: "r1", pushNotificationConfig: { url, authentication: { schemes: [] } } }],
    [legacy[0], { taskId: "r1", pushNotificationConfig: { url, authentication: { schemes: [123] } } }],
    [legacy[1], { id: "r1", metadata: [] }], [legacy[3], { id: "r1" }],
  ])("invalid parameters: %s %j", async (method, params) => {
    await expect(setup().call(method as string, params)).rejects.toMatchObject(invalid);
  });

  // A config is either deliverable or refused at Create (A2A 4.3.2-4.3.3): the refusal names the field, not its value.
  const create = (modern: boolean, authentication: unknown) => modern
    ? [v1[0], { taskId: "r1", url, authentication }] as const
    : [legacy[0], { taskId: "r1", pushNotificationConfig: { url, authentication } }] as const;
  async function refusesAuthentication(modern: boolean, authentication: unknown, field: string) {
    const { call, store } = setup(), [method, params] = create(modern, authentication);
    const error: unknown = await call(method, params).then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(PushConfigError);
    expect(error).toMatchObject({ ...invalid, message: `Invalid or unsupported parameters: ${field}` });
    expect(store.list("r1")).toEqual([]);
  }
  it("refuses Digest and other challenge schemes at Create with -32602", async () => {
    for (const scheme of ["Digest", "digest", "Negotiate", "NTLM", "Mutual", "HOBA", "SCRAM-SHA-1", "scram-sha-256"]) {
      await refusesAuthentication(true, { scheme, credentials: secret }, "authentication.scheme");
      await refusesAuthentication(false, { schemes: [scheme], credentials: secret }, "authentication.schemes");
    }
    await refusesAuthentication(false, { schemes: ["Digest", "NTLM"], credentials: secret }, "authentication.schemes");
  });
  it("refuses authentication without credentials at Create", async () => {
    for (const authentication of [{ scheme: "Bearer" }, { scheme: "Basic" }, { scheme: "Bearer", credentials: "" },
      { scheme: "Bearer", credentials: "   " }]) await refusesAuthentication(true, authentication, "authentication.credentials");
    for (const authentication of [{ schemes: ["Bearer"] }, { schemes: ["Basic"], credentials: "" }]) {
      await refusesAuthentication(false, authentication, "authentication.credentials");
    }
  });
  it("refuses a scheme or credentials carrying CR, LF or control characters at Create", async () => {
    for (const scheme of ["Bearer\r\nX-Injected: 1", "Bearer\n", "Bear\u0000er", "Bearer\t"]) {
      await refusesAuthentication(true, { scheme, credentials: secret }, "authentication.scheme");
      await refusesAuthentication(false, { schemes: [scheme], credentials: secret }, "authentication.schemes");
    }
    await refusesAuthentication(false, { schemes: ["Bearer", "Bearer\r\nX-Injected: 1"], credentials: secret }, "authentication.schemes");
    for (const credentials of [`${secret}\r\nX-Injected: 1`, `${secret}\n`, `${secret}\r`, `${secret}\u0000`,
      `${secret}\u0007`, `${secret}\t`, `${secret}\u007f`, `${secret}\u0085`]) {
      await refusesAuthentication(true, { scheme: "Bearer", credentials }, "authentication.credentials");
      await refusesAuthentication(false, { schemes: ["Bearer"], credentials }, "authentication.credentials");
    }
  });
  it("refuses a scheme that is not an HTTP token, or credentials beyond one byte per character, at Create", async () => {
    for (const scheme of ["Bearer token", "Bea(rer", "Bearer,", "B\u00e9arer"]) {
      await refusesAuthentication(true, { scheme, credentials: secret }, "authentication.scheme");
      await refusesAuthentication(false, { schemes: [scheme], credentials: secret }, "authentication.schemes");
    }
    await refusesAuthentication(true, { scheme: "Bearer", credentials: `${secret}\u20ac` }, "authentication.credentials");
  });
  it("creates a Basic config that delivers Authorization: Basic <credentials>", async () => {
    for (const modern of [true, false]) {
      const { call, store } = setup();
      const [method, params] = create(modern, modern ? { scheme: "Basic", credentials: secret }
        : { schemes: ["Digest", "Basic", "Bearer"], credentials: secret });
      expect(JSON.stringify(await call(method, params))).not.toContain(secret);
      const post = vi.fn<PushPost>().mockResolvedValue({ status: 204 });
      const dispatcher = createPushDispatcher({ store, post, now: Date.now, sleep: async () => {} });
      expect(await dispatcher.notify("r1", { statusUpdate: { taskId: "r1" } })).toEqual({ delivered: 1, failed: 0 });
      expect(post.mock.calls[0]![1].headers.get("authorization")).toBe(`Basic ${secret}`);
    }
  });

  it("paginates v1 configs and returns all legacy configs without leaking secrets", async () => {
    const { call } = setup();
    for (const id of ["a", "b", "c"]) await call(v1[0], { taskId: "r1", id, url, token: secret });
    const a = { taskId: "r1", id: "a", url }, b = { taskId: "r1", id: "b", url }, c = { taskId: "r1", id: "c", url };
    expect(await call(v1[2], { taskId: "r1", pageSize: 2 })).toEqual({ configs: [a, b], nextPageToken: "b" });
    expect(await call(v1[2], { taskId: "r1", pageSize: 2, pageToken: "b" })).toEqual({ configs: [c], nextPageToken: "" });
    expect(await call(legacy[2], { id: "r1" })).toHaveLength(3);
    expect(await call(legacy[1], { id: "r1" })).toEqual({ taskId: "r1", pushNotificationConfig: { id: "a", url } });
  });

  it("returns typed errors and rejects unrecognized methods", async () => {
    const { call } = setup();
    await expect(call(v1[0], {})).rejects.toBeInstanceOf(PushConfigError);
    await expect(call("tasks/pushNotificationConfig/unknown", {})).rejects.toMatchObject({ code: -32601 });
  });

  it("keeps independent stores separate and clones authentication scheme arrays", () => {
    const first = new MemoryPushConfigStore(), second = new MemoryPushConfigStore();
    const authentication = { schemes: ["Bearer"], credentials: secret };
    const saved = first.set("r1", { url, authentication });
    authentication.schemes[0] = "Basic";
    saved.authentication!.schemes![0] = "Digest";
    expect(first.list("r1")[0]!.authentication!.schemes).toEqual(["Bearer"]);
    expect(second.list("r1")).toEqual([]);
    first.delete("r1", saved.id);
    expect(first.list("r1")).toEqual([]);
  });
});

describe("A2A per-attempt push authorization guard", () => {
  it("reauthorizes before every outbound attempt without changing retry ordering", async () => {
    const store = new MemoryPushConfigStore(); store.set("r1", { url });
    const events: string[] = [];
    const authorize = vi.fn(async (taskId: string) => { events.push(`authorize:${taskId}`); return true; });
    const post = vi.fn<PushPost>(async () => { events.push("post"); return { status: post.mock.calls.length < 3 ? 503 : 204 }; });
    const sleep = vi.fn(async (ms: number) => { events.push(`sleep:${ms}`); });
    const deps = { store, authorize, post, now: Date.now, sleep };
    expect(await createPushDispatcher(deps).notify("r1", { statusUpdate: { taskId: "r1" } }))
      .toEqual({ delivered: 1, failed: 0 });
    expect(events).toEqual(["authorize:r1", "post", "sleep:500", "authorize:r1", "post", "sleep:2000", "authorize:r1", "post"]);
  });

  it("drops a denied task's retry and queued frames even if permission returns, without blocking other tasks", async () => {
    const store = new MemoryPushConfigStore(); store.set("r1", { url }); store.set("r2", { url });
    let allowed = true, release!: (response: { status: number }) => void;
    const stalled = new Promise<{ status: number }>((resolve) => { release = resolve; });
    const post = vi.fn<PushPost>().mockImplementationOnce(() => stalled).mockResolvedValue({ status: 204 });
    const authorize = vi.fn(async (taskId: string) => taskId !== "r1" || allowed);
    const deps = { store, authorize, post, now: Date.now, sleep: async () => {} };
    const dispatcher = createPushDispatcher(deps);
    const first = dispatcher.notify("r1", { statusUpdate: { taskId: "r1" } });
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const artifact = dispatcher.notify("r1", { artifactUpdate: { taskId: "r1" } });
    const final = dispatcher.notify("r1", { statusUpdate: { taskId: "r1", final: true } });
    allowed = false;
    expect(await dispatcher.notify("r2", { task: { id: "r2" } })).toEqual({ delivered: 1, failed: 0 });
    release({ status: 503 });
    expect(await first).toEqual({ delivered: 0, failed: 1 });
    allowed = true;
    await Promise.all([artifact, final]);
    expect(post).toHaveBeenCalledTimes(2);
    expect(authorize.mock.calls.map(([taskId]) => taskId)).toEqual(["r1", "r2", "r1"]);
    expect(store.list("r1")).toHaveLength(1);
  });

  it.each(["denied", "rejected", "hung"])("keeps a %s generation invalid until explicit registration, including already queued frames", async (mode) => {
    const store = new MemoryPushConfigStore(); store.set("r1", { id: "hook", url });
    let allowed = true, release!: (response: { status: number }) => void;
    const stalled = new Promise<{ status: number }>((resolve) => { release = resolve; });
    const post = vi.fn<PushPost>().mockImplementationOnce(() => stalled).mockResolvedValue({ status: 204 });
    const authorize = vi.fn(async () => {
      if (allowed) return true;
      if (mode === "rejected") throw new Error(secret);
      if (mode === "hung") return new Promise<boolean>(() => {});
      return false;
    });
    const dispatcher = createPushDispatcher({ store, authorize, post, now: Date.now, sleep: async () => {} });
    const first = dispatcher.notify("r1", { statusUpdate: { taskId: "r1" } });
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const artifact = dispatcher.notify("r1", { artifactUpdate: { taskId: "r1" } });
    const final = dispatcher.notify("r1", { statusUpdate: { taskId: "r1", final: true } });
    allowed = false;
    const timeout = mode === "hung" ? vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const deadline = new AbortController(); queueMicrotask(() => deadline.abort()); return deadline.signal;
    }) : undefined;
    try {
      release({ status: 503 });
      expect(await first).toEqual({ delivered: 0, failed: 1 });
      timeout?.mockRestore();
      allowed = true;
      await Promise.all([artifact, final]);
      expect(await dispatcher.notify("r1", { task: { id: "r1" } })).toEqual({ delivered: 0, failed: 1 });
      expect(post).toHaveBeenCalledTimes(1);
      expect(authorize).toHaveBeenCalledTimes(2);
      await handlePushConfig(v1[0], { taskId: "r1", id: "hook", url }, { store, taskVisible: async () => true });
      expect(await dispatcher.notify("r1", { statusUpdate: { taskId: "r1", sequence: "new-registration" } }))
        .toEqual({ delivered: 1, failed: 0 });
      expect(post).toHaveBeenCalledTimes(2);
      expect(authorize).toHaveBeenCalledTimes(3);
    } finally { timeout?.mockRestore(); }
  });

  it("never rebinds a denied generation's queued frames to a later registration", async () => {
    const store = new MemoryPushConfigStore(); store.set("r1", { id: "hook", url });
    let allowed = true, release!: (response: { status: number }) => void;
    const stalled = new Promise<{ status: number }>((resolve) => { release = resolve; });
    const post = vi.fn<PushPost>().mockImplementationOnce(() => stalled).mockResolvedValue({ status: 204 });
    const dispatcher = createPushDispatcher({ store, authorize: async () => allowed, post, now: Date.now, sleep: async () => {} });
    const first = dispatcher.notify("r1", { statusUpdate: { taskId: "r1" } });
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const queued = dispatcher.notify("r1", { artifactUpdate: { taskId: "r1" } });
    allowed = false; release({ status: 503 });
    await first;
    allowed = true;
    store.set("r1", { id: "hook", url: `${url}/new` });
    const fresh = dispatcher.notify("r1", { task: { id: "r1" } });
    await queued;
    expect(await fresh).toEqual({ delivered: 1, failed: 0 });
    expect(post.mock.calls.map(([destination]) => destination.href)).toEqual([url, `${url}/new`]);
    expect(JSON.parse(post.mock.calls[1]![1].body)).toEqual({ task: { id: "r1" } });
  });

  it.each(["denied", "rejected", "hung"])("fails a %s delivery guard closed without outbound calls or retries", async (mode) => {
    const store = new MemoryPushConfigStore(); store.set("r1", { url });
    const authorize = vi.fn(async (_taskId: string) => {
      if (mode === "rejected") throw new Error(secret);
      if (mode === "hung") return new Promise<boolean>(() => {});
      return false;
    });
    const post = vi.fn<PushPost>().mockResolvedValue({ status: 204 }), sleep = vi.fn(async (_ms: number) => {});
    const timeout = mode === "hung" ? vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const deadline = new AbortController(); queueMicrotask(() => deadline.abort()); return deadline.signal;
    }) : undefined;
    try {
      const deps = { store, authorize, post, now: Date.now, sleep };
      const counts = await createPushDispatcher(deps).notify("r1", { statusUpdate: { taskId: "r1" } });
      expect(counts).toEqual({ delivered: 0, failed: 1 });
      expect(authorize).toHaveBeenCalledTimes(1); expect(authorize).toHaveBeenCalledWith("r1");
      expect(post).not.toHaveBeenCalled(); expect(sleep).not.toHaveBeenCalled();
      expect(JSON.stringify(counts)).not.toContain(secret);
      if (timeout) expect(timeout).toHaveBeenCalledWith(10_000);
    } finally { timeout?.mockRestore(); }
  });
});
