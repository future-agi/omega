import assert from "node:assert/strict";
import { after, test } from "node:test";
// The repo's SIP user agent server for tests: it listens on 127.0.0.1, answers INVITE after a digest
// challenge, takes ACK and BYE, and echoes RTP.
import { startLoopbackSipUas, type LoopbackSipUas } from "../../../../../../packages/realtime-telephony-provider/test/loopback-sip-uas.ts";
import { micStream } from "../../mic-frames.ts";
import { FakeMicTrack, FakeRoom } from "../../fake-room.ts";
import { certifyPhoneLine } from "./phone-line.ts";

const servers: LoopbackSipUas[] = [];
after(() => Promise.all(servers.map((server) => server.close())));

async function sipServer(password: string) {
  const server = await startLoopbackSipUas({ challenge: { realm: "front-desk.test", username: "front-desk", password } });
  servers.push(server);
  return server;
}

async function certify(serverPassword: string, linePassword: string) {
  const server = await sipServer(serverPassword);
  const result = await certifyPhoneLine({
    room: new FakeRoom(),
    callerTrack: new FakeMicTrack("caller-mic", "+15550100"),
    callerAudio: () => micStream([["speech", 40]]),
    sip: { host: server.host, port: server.port, password: linePassword }
  });
  return { result, server, status: (id: string) => result.report.gates.find((gate) => gate.id === id)?.status };
}

test("a SIP user agent that answers and echoes RTP passes the SIP, RTP and telephony gates, and the audio and data probes pass", async () => {
  const { result, server, status } = await certify("line-pass", "line-pass");
  for (const id of ["protocol_probe:sip", "protocol_probe:rtp", "capability_probe:telephony"]) assert.equal(status(id), "passed", id);
  for (const id of ["capability_probe:audio", "capability_probe:data", "protocol_probe:data-channel", "capability_probe:interruptionSignals"]) {
    assert.equal(status(id), "passed", id);
  }
  assert.equal(status("media_sources"), "passed");
  assert.equal(server.methods.filter((method) => method === "BYE").length, 3, "one call per SIP-backed gate");
  // Nothing exercised these, so they stay unverified and the line is not ready.
  assert.deepEqual(result.report.gates.filter((gate) => gate.status === "unverified").map((gate) => gate.id), [
    "capability_probe:text", "capability_probe:duplex", "capability_probe:serverWorkers", "capability_probe:ingress", "capability_probe:egress"
  ]);
  assert.deepEqual([result.status, result.ready, result.releaseEvidence.passed], ["unverified", false, false]);
  assert.equal(JSON.stringify(result).includes("line-pass"), false, "the SIP password is not in the report");
});

test("with the wrong SIP password the server refuses the call, and the SIP, RTP and telephony gates fail", async () => {
  const { result, status } = await certify("line-pass", "not-the-line-pass");
  for (const id of ["protocol_probe:sip", "protocol_probe:rtp", "capability_probe:telephony"]) assert.equal(status(id), "failed", id);
  assert.equal(status("capability_probe:audio"), "passed");
  assert.deepEqual([result.status, result.ready], ["failed", false]);
});
