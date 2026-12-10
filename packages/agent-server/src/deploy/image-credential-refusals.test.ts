// Deterministic response streams only; no registry or live control plane is contacted.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectBundle } from "./bundle.js";
import { DeploymentClient } from "./client.js";
import { ControlPlaneError, deployToControlPlane } from "./control-plane.js";

const BUNDLE: ProjectBundle = {
  root: "/fixed-fake-project", files: [], excluded: [], archive: Buffer.from("fixed-fake-bundle"),
  sha256: "b".repeat(64), contentSha256: "c".repeat(64)
};
const CONNECTION = { baseUrl: "https://deploy.example", token: "synthetic-control-token" };
const INPUT = { name: "image-fixture", bundle: BUNDLE };
const IMAGE = `registry.example/team/agent@sha256:${"a".repeat(64)}`;
const PINNED_MESSAGE = "image must be pinned by @sha256:<64 lowercase hex digest>. Tags are refused because they can move.";
const GENERIC = "The control plane refused the deploy (400).";
const refusal = (code: string, message: unknown) => new Response(JSON.stringify({ error: { code, message } }), { status: 400 });

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("image-source refusal diagnostics", () => {
  it("a coded refusal shows Core's own message, never the server's text", async () => {
    for (const message of ["synthetic-private-diagnostic", "", 42, undefined]) {
      // A valid body exactly at the byte cap still identifies the refusal.
      const fetch = async () => new Response(JSON.stringify({ error: { code: "image_ref_not_pinned", message } }).padEnd(16_384, " "), { status: 400 });
      const error = await deployToControlPlane({ ...CONNECTION, ...INPUT, image: IMAGE, fetch }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ControlPlaneError);
      expect(error).toMatchObject({ status: 400, timedOut: false,
        message: `The control plane refused the deploy (400, image_ref_not_pinned): ${PINNED_MESSAGE}` });
    }
  });

  it("an unknown registry credential refusal names only the requested credential", async () => {
    for (const imageCredential of ["REGISTRY_PULL", "OTHER_PULL"]) {
      const input = { ...INPUT, image: IMAGE, imageCredential };
      const client = new DeploymentClient({ ...CONNECTION, fetch: async () => {
        input.imageCredential = "CHANGED_AFTER_REQUEST";
        return refusal("unknown_registry_credential", "No registry credential named SERVER_PULL is configured. synthetic-private-diagnostic");
      } });
      const error = await client.create(input).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ControlPlaneError);
      expect(error).toMatchObject({ status: 400, timedOut: false,
        message: `The control plane refused the deploy (400, unknown_registry_credential): No registry credential named ${imageCredential} is configured on this control plane.` });
    }
    // An inherited credential was never requested and must not be named in the refusal.
    const inherited = Object.assign(Object.create({ imageCredential: "INHERITED_PULL" }) as typeof INPUT & { image: string },
      INPUT, { image: IMAGE });
    await expect(new DeploymentClient({ ...CONNECTION, fetch: async () => refusal("unknown_registry_credential", "SERVER_PULL") })
      .create(inherited)).rejects.toMatchObject({ status: 400, message: GENERIC });
  });

  it("a stalled refusal body falls back to the status refusal without waiting for the deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"error":')); }, cancel
    });
    let observed: unknown;
    const result = deployToControlPlane({ ...CONNECTION, ...INPUT, image: IMAGE, timeoutMs: 60_000,
      fetch: async () => new Response(body, { status: 400 })
    }).catch((error: unknown) => { observed = error; return error; });
    await vi.advanceTimersByTimeAsync(999);
    expect(observed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(observed).toBeInstanceOf(ControlPlaneError);
    expect(observed).toMatchObject({ status: 400, timedOut: false, message: GENERIC });
    await expect(result).resolves.toBe(observed);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // Reject oversized bytes (not character counts) and invalid JSON without waiting a second.
    for (const text of ["<html>not JSON</html>", JSON.stringify({ error: { code: "image_ref_not_pinned", message: "é".repeat(8_192) } })]) {
      await expect(deployToControlPlane({ ...CONNECTION, ...INPUT, image: IMAGE,
        fetch: async () => new Response(text, { status: 400 })
      })).rejects.toMatchObject({ status: 400, timedOut: false, message: GENERIC });
      expect(vi.getTimerCount()).toBe(0);
    }

    // Unrelated refusals: a 400 body is read (region referral, caller decoder) but bounded, so a stalled one falls
    // back after one second; other statuses are never read.
    for (const status of [400, 403]) {
      const stop = vi.fn();
      let seen: unknown;
      const pending = deployToControlPlane({ ...CONNECTION, ...INPUT,
        fetch: async () => new Response(new ReadableStream<Uint8Array>({ cancel: stop }), { status })
      }).catch((error: unknown) => { seen = error; return error; });
      if (status === 400) {
        await vi.advanceTimersByTimeAsync(999);
        expect(seen).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
      } else await vi.advanceTimersByTimeAsync(0);
      await expect(pending).resolves.toBe(seen);
      expect(seen).toMatchObject({ status, timedOut: false,
        message: status === 400 ? GENERIC : "The control plane refused the deploy (403). Check the token in --token-file." });
      expect(stop).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    }
    let pollError: unknown;
    const stopPoll = vi.fn();
    const poll = deployToControlPlane({ ...CONNECTION, ...INPUT, image: IMAGE, pollMs: 10,
      fetch: async (_url: string, init: RequestInit) => init.method === "POST"
        ? new Response(JSON.stringify({ id: "image-1", name: INPUT.name, revision: 1, status: "building" }))
        : new Response(new ReadableStream<Uint8Array>({ cancel: stopPoll }), { status: 400 })
    }).catch((error: unknown) => { pollError = error; return error; });
    await vi.advanceTimersByTimeAsync(10);
    // The stalled status-refusal body is read within the same one-second bound.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pollError).toMatchObject({ status: 400, timedOut: false,
      message: "The control plane refused the status (400): status unavailable." });
    await expect(poll).resolves.toBe(pollError);
    expect(stopPoll).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
