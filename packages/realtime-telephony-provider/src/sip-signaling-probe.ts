import { createHash, randomBytes } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { isIP } from "node:net";
import type { JsonObject } from "@omega/core";
import type { OmegaRealtimeConformanceProbe } from "@omega/realtime-adapter";

/**
 * A real SIP call over UDP (RFC 3261): INVITE with an SDP audio offer, ACK on the answer, optional RTP
 * both ways, then BYE. It is the evidence for a telephony provider's `sip` and `rtp` protocols and its
 * `telephony` capability; point it at the trunk, PBX or SIP user agent the provider answers on.
 */
export interface OmegaSipSignalingProbeOptions {
  /** The SIP server, trunk, PBX or user agent to call. */
  readonly host: string;
  /** The UDP port `host` takes SIP on. @default 5060 */
  readonly port?: number;
  /** Who to call: a user part such as `echo` or `+15550000000`, or a whole `sip:` URI. */
  readonly to: string;
  /** The caller's user part in From and Contact. @default "omega-probe" */
  readonly fromUser?: string;
  /** Local address to bind. Unset, the OS picks the address that routes to `host`. */
  readonly localAddress?: string;
  /**
   * Digest credentials, sent only when the server challenges the INVITE or the BYE with 401 or 407 (MD5
   * or SHA-256). The ACK of an answered INVITE repeats the INVITE's credentials (RFC 3261 13.2.2.4).
   */
  readonly username?: string;
  /** The password for `username`, used to compute the digest response. */
  readonly password?: string;
  /** How long the whole call may take, from the INVITE to the answer to the BYE. @default 8000 */
  readonly timeoutMs?: number;
  /** How long to hold the answered call before the BYE, after the RTP exchange when `rtp` is on. @default 0 */
  readonly holdMs?: number;
  /**
   * Send RTP (PCMU silence) to the address the answer's SDP names and count RTP packets that come back.
   * `true` is `{ packets: 10, intervalMs: 20, minReceived: 1 }`. Unset or false, no media is sent and the
   * probe proves signaling only.
   */
  readonly rtp?: boolean | OmegaSipProbeRtpOptions;
}

/** RTP for {@link OmegaSipSignalingProbeOptions.rtp}: what to send and how much must come back. */
export interface OmegaSipProbeRtpOptions {
  /** RTP packets of PCMU silence to send. @default 10 */
  readonly packets?: number;
  /** Milliseconds between packets. @default 20 */
  readonly intervalMs?: number;
  /** Fewest RTP packets that must come back for the probe to pass. @default 1 */
  readonly minReceived?: number;
}

/** What {@link runOmegaSipSignalingProbe} saw on the call. */
export interface OmegaSipSignalingProbeReport {
  /** True when the INVITE was answered 2xx, the BYE was answered 2xx and, with `rtp`, enough RTP came back. */
  readonly ok: boolean;
  readonly summary: string;
  /** Statuses, timings and counts; never a credential. */
  readonly evidence: JsonObject;
}

/** One parsed SIP message: a response has `status`, a request has `method`. */
export interface OmegaSipMessage {
  readonly status?: number;
  readonly reason?: string;
  readonly method?: string;
  readonly headers: ReadonlyMap<string, readonly string[]>;
  readonly body: string;
}

export interface OmegaSipDigestChallenge {
  readonly realm: string;
  readonly nonce: string;
  readonly qop?: string;
  readonly opaque?: string;
  readonly algorithm: "MD5" | "SHA-256";
}

const T1_MS = 500;
const T2_MS = 4000;
const COMPACT_HEADERS: Readonly<Record<string, string>> = {
  v: "via", f: "from", t: "to", i: "call-id", l: "content-length", c: "content-type", m: "contact", k: "supported"
};

/** A conformance probe over {@link runOmegaSipSignalingProbe}, for `sip`, `rtp` and `telephony`. */
export function createOmegaSipSignalingProbe(options: OmegaSipSignalingProbeOptions): OmegaRealtimeConformanceProbe {
  return async ({ target, signal }) => {
    if (target.kind === "protocol" && target.name === "rtp" && (options.rtp === undefined || options.rtp === false)) {
      return { ok: false, summary: "this SIP probe sends no RTP; create it with rtp: true to verify rtp" };
    }
    const report = await runOmegaSipSignalingProbe(options, signal);
    return { ok: report.ok, summary: report.summary, evidence: report.evidence };
  };
}

/** Place one SIP call as described by {@link OmegaSipSignalingProbeOptions} and report what happened. */
export async function runOmegaSipSignalingProbe(
  options: OmegaSipSignalingProbeOptions,
  signal?: AbortSignal
): Promise<OmegaSipSignalingProbeReport> {
  const call = new SipProbeCall(options, signal);
  try {
    return await call.run();
  } finally {
    call.close();
  }
}

class SipProbeCall {
  private readonly port: number;
  private readonly fromUser: string;
  private readonly timeoutMs: number;
  private readonly rtp: Required<OmegaSipProbeRtpOptions> | undefined;
  private readonly signaling: Socket;
  private rtpSocket: Socket | undefined;
  private readonly listeners = new Set<(message: OmegaSipMessage) => boolean>();
  private readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly startedAt = Date.now();
  private readonly evidence: Record<string, unknown> = {};
  private local = { address: "", port: 0 };
  private readonly callId = hex(10);
  private readonly fromTag = hex(6);
  private cseq = 0;

  constructor(private readonly options: OmegaSipSignalingProbeOptions, outer: AbortSignal | undefined) {
    this.port = options.port ?? 5060;
    this.fromUser = options.fromUser ?? "omega-probe";
    this.timeoutMs = positive(options.timeoutMs, 8000);
    this.rtp = options.rtp === undefined || options.rtp === false ? undefined : {
      packets: positive(options.rtp === true ? undefined : options.rtp.packets, 10),
      intervalMs: positive(options.rtp === true ? undefined : options.rtp.intervalMs, 20),
      minReceived: positive(options.rtp === true ? undefined : options.rtp.minReceived, 1)
    };
    this.signaling = createSocket(isIP(options.host) === 6 ? "udp6" : "udp4");
    this.signaling.on("error", () => this.controller.abort(new Error("the SIP socket failed")));
    this.signaling.on("message", (bytes) => this.receive(bytes));
    this.timer = setTimeout(() => this.controller.abort(new Error(`no complete call within ${this.timeoutMs} ms`)), this.timeoutMs);
    if (outer !== undefined) {
      if (outer.aborted) this.controller.abort(outer.reason);
      else outer.addEventListener("abort", () => this.controller.abort(outer.reason), { once: true });
    }
  }

  async run(): Promise<OmegaSipSignalingProbeReport> {
    this.evidence.target = `${this.options.host}:${this.port}`;
    this.evidence.callId = this.callId;
    try {
      await this.connect();
      // The offer always names a real local port; RTP is sent and counted only with `rtp`.
      const offerPort = await this.openRtp();
      const invite = await this.invite(offerPort);
      if (invite.status === undefined || invite.status < 200 || invite.status >= 300) {
        return this.result(false, invite.status === undefined
          ? "no final answer to INVITE"
          : `INVITE was answered ${invite.status} ${invite.reason ?? ""}`.trim());
      }
      this.evidence.setupMs = Date.now() - this.startedAt;
      const dialog = this.dialogFrom(invite);
      this.send(this.ack(dialog));
      this.evidence.ackSent = true;
      // A 2xx retransmitted because our ACK was lost gets the ACK again.
      this.listeners.add((message) => {
        if (message.status !== undefined && message.status >= 200 && message.status < 300 && cseqMethod(message) === "INVITE") {
          this.send(this.ack(dialog));
          return true;
        }
        return false;
      });
      let rtpOk = true;
      if (this.rtp !== undefined) {
        rtpOk = await this.exchangeRtp(invite.body);
      }
      if (this.options.holdMs !== undefined && this.options.holdMs > 0) {
        await this.sleep(this.options.holdMs);
      }
      const bye = await this.bye(dialog);
      this.evidence.byeStatus = bye.status ?? null;
      if (bye.status === undefined || bye.status < 200 || bye.status >= 300) {
        return this.result(false, bye.status === undefined ? "no answer to BYE" : `BYE was answered ${bye.status}`);
      }
      if (!rtpOk) {
        const rtp = this.evidence.rtp as { received: number } | undefined;
        return this.result(false, `the call connected but ${rtp?.received ?? 0} RTP packet(s) came back, fewer than ${this.rtp?.minReceived ?? 1}`);
      }
      return this.result(true, `INVITE answered ${invite.status}, ACK sent, BYE answered ${bye.status}${this.rtp !== undefined ? `, ${(this.evidence.rtp as { received: number }).received} RTP packet(s) back` : ""}`);
    } catch (error) {
      return this.result(false, this.controller.signal.aborted ? reasonText(this.controller.signal.reason) : reasonText(error));
    }
  }

  close(): void {
    clearTimeout(this.timer);
    this.controller.abort();
    for (const socket of [this.signaling, this.rtpSocket]) {
      try { socket?.close(); } catch { /* already closed */ }
    }
  }

  private result(ok: boolean, summary: string): OmegaSipSignalingProbeReport {
    return { ok, summary, evidence: JSON.parse(JSON.stringify({ ...this.evidence, durationMs: Date.now() - this.startedAt })) as JsonObject };
  }

  private connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.signaling.once("error", onError);
      this.signaling.bind({ port: 0, ...(this.options.localAddress !== undefined ? { address: this.options.localAddress } : {}) }, () => {
        this.signaling.connect(this.port, this.options.host, () => {
          this.signaling.off("error", onError);
          const address = this.signaling.address();
          this.local = { address: address.address, port: address.port };
          resolve();
        });
      });
    });
  }

  private openRtp(): Promise<number> {
    const socket = createSocket(this.local.address.includes(":") ? "udp6" : "udp4");
    this.rtpSocket = socket;
    return new Promise((resolve, reject) => {
      socket.once("error", reject);
      socket.bind({ port: 0, address: this.local.address }, () => resolve(socket.address().port));
    });
  }

  private async invite(rtpPort: number): Promise<OmegaSipMessage & { readonly provisional?: number[] }> {
    const uri = this.requestUri();
    const sdp = sdpOffer(this.local.address, rtpPort);
    const provisional: number[] = [];
    this.evidence.inviteStatus = null;
    let answer = await this.transaction("INVITE", uri, undefined, sdp, provisional);
    this.evidence.authenticated = false;
    if ((answer.status === 401 || answer.status === 407) && this.options.username !== undefined && this.options.password !== undefined) {
      const header = answer.status === 401 ? "www-authenticate" : "proxy-authenticate";
      const challenge = parseDigestChallenge(first(answer, header));
      this.send(this.nonDialogAck(answer));
      if (challenge === undefined) {
        this.evidence.inviteStatus = answer.status;
        return answer;
      }
      const authorization = digestAuthorization(challenge, "INVITE", uri, this.options.username, this.options.password);
      answer = await this.transaction("INVITE", uri, undefined, sdp, provisional, [
        [answer.status === 401 ? "Authorization" : "Proxy-Authorization", authorization]
      ]);
      this.evidence.authenticated = true;
    }
    this.evidence.provisional = provisional;
    this.evidence.inviteStatus = answer.status ?? null;
    if (answer.status !== undefined && answer.status >= 300) {
      await this.flush(this.nonDialogAck(answer));
    }
    return answer;
  }

  private lastInvite: { readonly branch: string; readonly uri: string; readonly cseq: number; readonly extra: readonly (readonly [string, string])[] } | undefined;

  /** Send a request and resolve with its final response; retransmits on T1 doubling to T2 (RFC 3261 17.1). */
  private transaction(
    method: string,
    uri: string,
    dialog: Dialog | undefined,
    body: string,
    provisional: number[] = [],
    extra: readonly (readonly [string, string])[] = []
  ): Promise<OmegaSipMessage> {
    const branch = `z9hG4bK${hex(8)}`;
    const cseq = ++this.cseq;
    if (method === "INVITE") this.lastInvite = { branch, uri, cseq, extra };
    const bytes = this.request(method, uri, branch, cseq, dialog, body, extra);
    return new Promise((resolve, reject) => {
      let interval = T1_MS;
      let retransmit: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        if (retransmit !== undefined) clearTimeout(retransmit);
        this.listeners.delete(listener);
        this.controller.signal.removeEventListener("abort", onAbort);
      };
      const schedule = () => {
        retransmit = setTimeout(() => {
          this.send(bytes);
          interval = Math.min(interval * 2, T2_MS);
          schedule();
        }, interval);
      };
      const listener = (message: OmegaSipMessage): boolean => {
        if (message.status === undefined || topBranch(message) !== branch || cseqMethod(message) !== method) return false;
        if (message.status < 200) {
          provisional.push(message.status);
          if (method === "INVITE" && retransmit !== undefined) {
            clearTimeout(retransmit);
            retransmit = undefined;
          }
          return true;
        }
        stop();
        resolve(message);
        return true;
      };
      const onAbort = () => {
        stop();
        reject(this.controller.signal.reason);
      };
      if (this.controller.signal.aborted) {
        onAbort();
        return;
      }
      this.controller.signal.addEventListener("abort", onAbort, { once: true });
      this.listeners.add(listener);
      this.send(bytes);
      schedule();
    });
  }

  private dialogFrom(answer: OmegaSipMessage): Dialog {
    const contact = first(answer, "contact");
    const target = contact !== undefined ? uriOf(contact) : this.requestUri();
    const routes = (answer.headers.get("record-route") ?? []).flatMap(splitHeaderList).reverse();
    return { toHeader: first(answer, "to") ?? `<${this.requestUri()}>`, target, routes, inviteCseq: this.lastInvite?.cseq ?? this.cseq };
  }

  /** The ACK for a 2xx: a new transaction, with the INVITE's credentials (RFC 3261 13.2.2.4). */
  private ack(dialog: Dialog): Buffer {
    return this.request("ACK", dialog.target, `z9hG4bK${hex(8)}`, dialog.inviteCseq, dialog, "", this.lastInvite?.extra ?? []);
  }

  /** BYE; a 401 or 407 to it is answered once with the credentials, as for the INVITE. */
  private async bye(dialog: Dialog): Promise<OmegaSipMessage> {
    const answer = await this.transaction("BYE", dialog.target, dialog, "");
    const { username, password } = this.options;
    if ((answer.status !== 401 && answer.status !== 407) || username === undefined || password === undefined) return answer;
    const challenge = parseDigestChallenge(first(answer, answer.status === 401 ? "www-authenticate" : "proxy-authenticate"));
    if (challenge === undefined) return answer;
    this.evidence.byeChallenged = answer.status;
    return this.transaction("BYE", dialog.target, dialog, "", [], [
      [answer.status === 401 ? "Authorization" : "Proxy-Authorization", digestAuthorization(challenge, "BYE", dialog.target, username, password)]
    ]);
  }

  /** The ACK for a non-2xx final answer: same branch and Request-URI as the INVITE (RFC 3261 17.1.1.3). */
  private nonDialogAck(answer: OmegaSipMessage): Buffer {
    const invite = this.lastInvite!;
    return this.request("ACK", invite.uri, invite.branch, invite.cseq, {
      toHeader: first(answer, "to") ?? `<${this.requestUri()}>`, target: invite.uri, routes: [], inviteCseq: invite.cseq
    }, "", invite.extra);
  }

  private request(
    method: string,
    uri: string,
    branch: string,
    cseq: number,
    dialog: Dialog | undefined,
    body: string,
    extra: readonly (readonly [string, string])[] = []
  ): Buffer {
    const host = hostForUri(this.local.address);
    const lines = [
      `${method} ${uri} SIP/2.0`,
      `Via: SIP/2.0/UDP ${host}:${this.local.port};branch=${branch};rport`,
      "Max-Forwards: 70",
      ...(dialog?.routes ?? []).map((route) => `Route: ${route}`),
      `From: <sip:${this.fromUser}@${host}>;tag=${this.fromTag}`,
      `To: ${dialog?.toHeader ?? `<${this.requestUri()}>`}`,
      `Call-ID: ${this.callId}@${host}`,
      `CSeq: ${cseq} ${method}`,
      `Contact: <sip:${this.fromUser}@${host}:${this.local.port};transport=udp>`,
      ...extra.map(([name, value]) => `${name}: ${value}`),
      "User-Agent: omega-sip-probe",
      ...(body !== "" ? ["Content-Type: application/sdp"] : []),
      `Content-Length: ${Buffer.byteLength(body)}`,
      "",
      body
    ];
    return Buffer.from(lines.join("\r\n"));
  }

  private requestUri(): string {
    if (/^sips?:/i.test(this.options.to)) return this.options.to;
    return `sip:${this.options.to}@${hostForUri(this.options.host)}:${this.port}`;
  }

  private async exchangeRtp(answerSdp: string): Promise<boolean> {
    const rtp = this.rtp!;
    const media = parseSdpAudio(answerSdp);
    const counts = { sent: 0, received: 0 };
    this.evidence.rtp = counts;
    if (media === undefined || this.rtpSocket === undefined) {
      this.evidence.rtp = { ...counts, remote: null, note: "the answer's SDP has no audio media to send to" };
      return false;
    }
    this.evidence.rtp = { ...counts, remote: `${media.address}:${media.port}` };
    const socket = this.rtpSocket;
    socket.on("message", (bytes) => {
      if (bytes.length >= 12 && bytes[0]! >> 6 === 2) counts.received += 1;
    });
    const ssrc = randomBytes(4).readUInt32BE(0);
    for (let sequence = 0; sequence < rtp.packets; sequence += 1) {
      if (this.controller.signal.aborted) break;
      socket.send(rtpPacket(sequence, sequence * 160, ssrc), media.port, media.address);
      counts.sent += 1;
      await this.sleep(rtp.intervalMs);
    }
    await this.sleep(Math.max(100, rtp.intervalMs * 5));
    this.evidence.rtp = { ...counts, remote: `${media.address}:${media.port}` };
    return counts.received >= rtp.minReceived;
  }

  private receive(bytes: Buffer): void {
    const message = parseOmegaSipMessage(bytes);
    if (message === undefined) return;
    if (message.method !== undefined) {
      this.answerRequest(message);
      return;
    }
    for (const listener of [...this.listeners]) {
      if (listener(message)) return;
    }
  }

  /** A request from the far end (its BYE, OPTIONS): answer 200 so its transaction ends. */
  private answerRequest(message: OmegaSipMessage): void {
    if (message.method === "ACK") return;
    if (message.method === "BYE") this.evidence.remoteHangup = true;
    const copy = ["via", "from", "to", "call-id", "cseq"].flatMap((name) =>
      (message.headers.get(name) ?? []).map((value) => `${headerName(name)}: ${value}`)
    );
    this.send(Buffer.from(["SIP/2.0 200 OK", ...copy, "Content-Length: 0", "", ""].join("\r\n")));
  }

  /** Send and wait until the datagram left, so a last ACK is not lost to the socket closing. */
  private flush(bytes: Buffer): Promise<void> {
    return new Promise((resolve) => {
      try {
        this.signaling.send(bytes, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  private send(bytes: Buffer): void {
    try {
      this.signaling.send(bytes);
    } catch {
      // The socket closed under an aborted call; the abort reports why.
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.controller.signal.aborted) {
        reject(this.controller.signal.reason);
        return;
      }
      const timer = setTimeout(() => {
        this.controller.signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(this.controller.signal.reason);
      };
      this.controller.signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

interface Dialog {
  readonly toHeader: string;
  readonly target: string;
  readonly routes: readonly string[];
  readonly inviteCseq: number;
}

/** Parse one SIP request or response (RFC 3261 7); `undefined` for anything that is not SIP. */
export function parseOmegaSipMessage(bytes: Buffer | string): OmegaSipMessage | undefined {
  const text = typeof bytes === "string" ? bytes : bytes.toString("utf8");
  const split = /\r?\n\r?\n/.exec(text);
  const head = split === null ? text : text.slice(0, split.index);
  const rest = split === null ? "" : text.slice(split.index + split[0].length);
  const [start, ...lines] = head.split(/\r?\n/);
  if (start === undefined) return undefined;
  const headers = new Map<string, string[]>();
  for (const line of unfold(lines)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const raw = line.slice(0, colon).trim().toLowerCase();
    const name = COMPACT_HEADERS[raw] ?? raw;
    headers.set(name, [...(headers.get(name) ?? []), line.slice(colon + 1).trim()]);
  }
  const length = Number.parseInt(headers.get("content-length")?.[0] ?? "", 10);
  const body = Number.isFinite(length) ? Buffer.from(rest).subarray(0, length).toString("utf8") : rest;
  const response = /^SIP\/2\.0\s+(\d{3})\s*(.*)$/i.exec(start);
  if (response !== null) {
    return { status: Number(response[1]), reason: response[2] ?? "", headers, body };
  }
  const request = /^([A-Z]+)\s+(\S+)\s+SIP\/2\.0$/i.exec(start);
  return request !== null ? { method: request[1]!.toUpperCase(), headers, body } : undefined;
}

function unfold(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && out.length > 0) out[out.length - 1] += ` ${line.trim()}`;
    else out.push(line);
  }
  return out;
}

function first(message: OmegaSipMessage, name: string): string | undefined {
  return message.headers.get(name)?.[0];
}

function topBranch(message: OmegaSipMessage): string | undefined {
  const via = first(message, "via")?.split(",")[0];
  return via === undefined ? undefined : /;\s*branch=([^;,\s]+)/i.exec(via)?.[1];
}

function cseqMethod(message: OmegaSipMessage): string | undefined {
  return first(message, "cseq")?.trim().split(/\s+/)[1]?.toUpperCase();
}

function uriOf(nameAddr: string): string {
  const angle = /<([^>]+)>/.exec(nameAddr);
  return (angle?.[1] ?? nameAddr.split(";")[0] ?? nameAddr).trim();
}

function splitHeaderList(value: string): string[] {
  return value.split(/,(?=\s*<)/).map((item) => item.trim()).filter(Boolean);
}

function headerName(name: string): string {
  return name === "call-id" ? "Call-ID" : name === "cseq" ? "CSeq" : name.replace(/(^|-)([a-z])/g, (_, dash: string, letter: string) => dash + letter.toUpperCase());
}

/** Parse a `Digest` challenge (RFC 3261 22.4, RFC 7616); MD5 and SHA-256 only. */
export function parseDigestChallenge(header: string | undefined): OmegaSipDigestChallenge | undefined {
  if (header === undefined || !/^\s*digest\s/i.test(header)) return undefined;
  const fields = new Map<string, string>();
  for (const match of header.replace(/^\s*digest\s+/i, "").matchAll(/([a-z0-9-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/gi)) {
    fields.set(match[1]!.toLowerCase(), match[2] ?? match[3] ?? "");
  }
  const realm = fields.get("realm");
  const nonce = fields.get("nonce");
  const algorithm = (fields.get("algorithm") ?? "MD5").toUpperCase();
  if (realm === undefined || nonce === undefined || (algorithm !== "MD5" && algorithm !== "SHA-256")) return undefined;
  const qop = fields.get("qop");
  const opaque = fields.get("opaque");
  return { realm, nonce, algorithm, ...(qop !== undefined ? { qop } : {}), ...(opaque !== undefined ? { opaque } : {}) };
}

/** The `Authorization` value answering a digest challenge for one request. */
export function digestAuthorization(
  challenge: OmegaSipDigestChallenge,
  method: string,
  uri: string,
  username: string,
  password: string,
  cnonce = hex(8)
): string {
  const hash = (value: string) => createHash(challenge.algorithm === "SHA-256" ? "sha256" : "md5").update(value).digest("hex");
  const ha1 = hash(`${username}:${challenge.realm}:${password}`);
  const ha2 = hash(`${method}:${uri}`);
  const auth = challenge.qop?.split(",").map((item) => item.trim()).includes("auth") === true;
  const nc = "00000001";
  const response = auth ? hash(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:auth:${ha2}`) : hash(`${ha1}:${challenge.nonce}:${ha2}`);
  return [
    `Digest username="${username}"`,
    `realm="${challenge.realm}"`,
    `nonce="${challenge.nonce}"`,
    `uri="${uri}"`,
    `response="${response}"`,
    `algorithm=${challenge.algorithm}`,
    ...(auth ? ["qop=auth", `nc=${nc}`, `cnonce="${cnonce}"`] : []),
    ...(challenge.opaque !== undefined ? [`opaque="${challenge.opaque}"`] : [])
  ].join(", ");
}

function sdpOffer(address: string, rtpPort: number): string {
  const family = address.includes(":") ? "IP6" : "IP4";
  return [
    "v=0",
    `o=omega-probe 0 0 IN ${family} ${address}`,
    "s=omega-sip-probe",
    `c=IN ${family} ${address}`,
    "t=0 0",
    `m=audio ${rtpPort} RTP/AVP 0`,
    "a=rtpmap:0 PCMU/8000",
    "a=sendrecv",
    ""
  ].join("\r\n");
}

/** The audio media address and port of an SDP answer; `undefined` when audio is absent or rejected (port 0). */
export function parseSdpAudio(sdp: string): { readonly address: string; readonly port: number } | undefined {
  let address: string | undefined;
  let audioPort: number | undefined;
  let inAudio = false;
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) {
      inAudio = line.startsWith("m=audio ");
      if (inAudio) audioPort = Number.parseInt(line.split(/\s+/)[1] ?? "", 10);
    } else if (line.startsWith("c=") && (inAudio || audioPort === undefined)) {
      address = line.split(/\s+/)[2] ?? address;
    }
  }
  return address !== undefined && audioPort !== undefined && Number.isFinite(audioPort) && audioPort > 0
    ? { address, port: audioPort }
    : undefined;
}

function rtpPacket(sequence: number, timestamp: number, ssrc: number): Buffer {
  const packet = Buffer.alloc(12 + 160, 0xff);
  packet[0] = 0x80;
  packet[1] = 0;
  packet.writeUInt16BE(sequence & 0xffff, 2);
  packet.writeUInt32BE(timestamp >>> 0, 4);
  packet.writeUInt32BE(ssrc >>> 0, 8);
  return packet;
}

function hostForUri(host: string): string {
  return isIP(host) === 6 ? `[${host}]` : host;
}

function hex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function reasonText(reason: unknown): string {
  return reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "the call was aborted";
}
