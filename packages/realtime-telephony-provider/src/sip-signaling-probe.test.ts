// The SIP signaling probe places a real call over UDP to a SIP user agent the test starts on 127.0.0.1.
// One case per property; each "mutant" UAS removes one thing the probe must notice.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOmegaRealtimeAdapterDescriptor } from "@omega/realtime-adapter";
import * as telephony from "./index.js";
import { startLoopbackSipUas, type LoopbackSipUas, type LoopbackSipUasOptions } from "../test/loopback-sip-uas.js";

const open: LoopbackSipUas[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((uas) => uas.close()));
});

async function uas(options: LoopbackSipUasOptions = {}) {
  const started = await startLoopbackSipUas(options);
  open.push(started);
  return started;
}

describe("runOmegaSipSignalingProbe", () => {
  it("completes INVITE, ACK and BYE against a SIP user agent", async () => {
    const server = await uas();
    const report = await telephony.runOmegaSipSignalingProbe({ host: server.host, port: server.port, to: "echo" });
    expect(report.ok).toBe(true);
    expect(report.evidence).toMatchObject({ inviteStatus: 200, provisional: [100], ackSent: true, byeStatus: 200, authenticated: false });
    expect(server.methods).toEqual(["INVITE", "ACK", "BYE"]);
  });

  it("fails when the INVITE is rejected, and still ACKs the rejection", async () => {
    const server = await uas({ answer: 486 });
    const report = await telephony.runOmegaSipSignalingProbe({ host: server.host, port: server.port, to: "busy" });
    expect(report).toMatchObject({ ok: false, evidence: { inviteStatus: 486 } });
    expect(report.summary).toContain("INVITE was answered 486");
    await vi.waitFor(() => expect(server.methods).toEqual(["INVITE", "ACK"]));
  });

  it("fails within its timeout when nothing answers", async () => {
    const server = await uas({ silent: true });
    const startedAt = Date.now();
    const report = await telephony.runOmegaSipSignalingProbe({ host: server.host, port: server.port, to: "nobody", timeoutMs: 1200 });
    expect(report.ok).toBe(false);
    expect(report.summary).toContain("no complete call within 1200 ms");
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(server.methods.filter((method) => method === "INVITE").length).toBeGreaterThan(1);
  });

  it("fails when the far end never answers BYE", async () => {
    const server = await uas({ answerBye: false });
    const report = await telephony.runOmegaSipSignalingProbe({ host: server.host, port: server.port, to: "echo", timeoutMs: 1500 });
    expect(report).toMatchObject({ ok: false, evidence: { inviteStatus: 200 } });
  });

  it("fails when the far end answers BYE with an error", async () => {
    const server = await uas({ byeStatus: 481 });
    const report = await telephony.runOmegaSipSignalingProbe({ host: server.host, port: server.port, to: "echo" });
    expect(report).toMatchObject({ ok: false, summary: "BYE was answered 481", evidence: { inviteStatus: 200, byeStatus: 481 } });
    expect(server.methods).toEqual(["INVITE", "ACK", "BYE"]);
  });

  it("answers a digest challenge with the right credentials", async () => {
    const server = await uas({ challenge: { realm: "omega.test", username: "probe", password: "pa55-word-for-test" } });
    const report = await telephony.runOmegaSipSignalingProbe({ host: server.host, port: server.port, to: "echo", username: "probe", password: "pa55-word-for-test" });
    expect(report).toMatchObject({ ok: true, evidence: { inviteStatus: 200, authenticated: true } });
    expect(server.methods).toEqual(["INVITE", "ACK", "INVITE", "ACK", "BYE"]);
    expect(JSON.stringify(report)).not.toContain("pa55-word-for-test");
  });

  it("repeats the INVITE's credentials in the ACK of the answered INVITE (RFC 3261 13.2.2.4)", async () => {
    const server = await uas({ challenge: { realm: "omega.test", username: "probe", password: "ack-pass" } });
    const report = await telephony.runOmegaSipSignalingProbe({ host: server.host, port: server.port, to: "echo", username: "probe", password: "ack-pass" });
    expect(report.ok).toBe(true);
    const [, , invite, ack] = server.requests;
    expect([invite?.method, ack?.method]).toEqual(["INVITE", "ACK"]);
    expect(invite?.authorization).toMatch(/^Digest /);
    expect(ack?.authorization).toBe(invite?.authorization);
  });

  it("answers a digest challenge to the BYE with the credentials", async () => {
    const server = await uas({ challenge: { realm: "omega.test", username: "probe", password: "bye-pass" }, challengeBye: true });
    const report = await telephony.runOmegaSipSignalingProbe({ host: server.host, port: server.port, to: "echo", username: "probe", password: "bye-pass" });
    expect(report).toMatchObject({ ok: true, evidence: { byeChallenged: 401, byeStatus: 200 } });
    expect(server.methods).toEqual(["INVITE", "ACK", "INVITE", "ACK", "BYE", "BYE"]);
    expect(JSON.stringify(report)).not.toContain("bye-pass");
  });

  it("fails when the server refuses the credentials", async () => {
    const server = await uas({ challenge: { realm: "omega.test", username: "probe", password: "right-password" } });
    const report = await telephony.runOmegaSipSignalingProbe({ host: server.host, port: server.port, to: "echo", username: "probe", password: "wrong-password" });
    expect(report).toMatchObject({ ok: false, evidence: { inviteStatus: 403 } });
  });

  it("answers a 407 proxy challenge without qop", async () => {
    const server = await uas({ challenge: { realm: "proxy.test", username: "probe", password: "proxy-pass", status: 407, qop: false } });
    const report = await telephony.runOmegaSipSignalingProbe({ host: server.host, port: server.port, to: "echo", username: "probe", password: "proxy-pass" });
    expect(report.ok).toBe(true);
  });

  it("with rtp, sends packets to the answered media port and counts the ones that come back", async () => {
    const server = await uas();
    const report = await telephony.runOmegaSipSignalingProbe({ host: server.host, port: server.port, to: "echo", rtp: { packets: 5, intervalMs: 5 } });
    expect(report.ok).toBe(true);
    expect(report.evidence).toMatchObject({ rtp: { sent: 5, received: 5 } });
    expect(server.rtp.received).toBe(5);
  });

  it("with rtp, fails when no media comes back", async () => {
    const server = await uas({ echoRtp: false });
    const report = await telephony.runOmegaSipSignalingProbe({ host: server.host, port: server.port, to: "echo", rtp: { packets: 3, intervalMs: 5 } });
    expect(report.ok).toBe(false);
    expect(report.summary).toContain("0 RTP packet(s) came back");
    expect(server.methods).toEqual(["INVITE", "ACK", "BYE"]);
  });
});

describe("createOmegaSipSignalingProbe", () => {
  const descriptor = createOmegaRealtimeAdapterDescriptor({ id: "phone" });
  const context = (name: "sip" | "rtp") => ({ target: { kind: "protocol" as const, name }, descriptor, signal: new AbortController().signal });

  it("refuses to stand in for rtp when it sends no RTP", async () => {
    const server = await uas();
    const probe = telephony.createOmegaSipSignalingProbe({ host: server.host, port: server.port, to: "echo" });
    expect(await probe(context("rtp"))).toMatchObject({ ok: false, summary: "this SIP probe sends no RTP; create it with rtp: true to verify rtp" });
    expect(server.methods).toEqual([]);
    expect((await probe(context("sip"))).ok).toBe(true);
  });

  it("stops the call when the conformance run aborts it", async () => {
    const server = await uas({ silent: true });
    const probe = telephony.createOmegaSipSignalingProbe({ host: server.host, port: server.port, to: "echo", timeoutMs: 30_000 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("probe timed out after 100 ms")), 100);
    const startedAt = Date.now();
    const result = await probe({ ...context("sip"), signal: controller.signal });
    expect(result).toMatchObject({ ok: false, summary: "probe timed out after 100 ms" });
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });
});
