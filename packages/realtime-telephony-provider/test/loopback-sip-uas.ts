// A SIP user agent server on 127.0.0.1 for the telephony tests: it answers INVITE (optionally after a
// digest challenge), takes ACK and BYE, and echoes RTP. It parses SIP on its own, independently of the
// probe under test, and never talks to anything but the sockets the test opened.
import { createHash, randomBytes } from "node:crypto";
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";

export interface LoopbackSipUasOptions {
  /** Final status for INVITE. @default 200 */
  readonly answer?: number;
  /** Answer nothing at all. */
  readonly silent?: boolean;
  /** Challenge the first INVITE and accept only these credentials. */
  readonly challenge?: { readonly realm: string; readonly username: string; readonly password: string; readonly status?: 401 | 407; readonly qop?: boolean };
  /** With `challenge`, challenge a BYE that carries no valid credentials too. */
  readonly challengeBye?: boolean;
  /** Send RTP back to where it came from. @default true */
  readonly echoRtp?: boolean;
  /** Answer BYE at all. @default true */
  readonly answerBye?: boolean;
  /** Final status for BYE. @default 200 */
  readonly byeStatus?: number;
}

export interface LoopbackSipUas {
  readonly host: string;
  readonly port: number;
  /** Methods received, in order (retransmissions included). */
  readonly methods: string[];
  /** The same requests with the credentials header each carried, if any. */
  readonly requests: { readonly method: string; readonly authorization?: string }[];
  /** RTP packets received on the answered media port. */
  readonly rtp: { received: number };
  close(): Promise<void>;
}

export async function startLoopbackSipUas(options: LoopbackSipUasOptions = {}): Promise<LoopbackSipUas> {
  const host = "127.0.0.1";
  const signaling = createSocket("udp4");
  const media = createSocket("udp4");
  const methods: string[] = [];
  const requests: { method: string; authorization?: string }[] = [];
  const rtp = { received: 0 };
  const nonce = randomBytes(8).toString("hex");
  const tag = randomBytes(4).toString("hex");
  await bind(signaling, host);
  await bind(media, host);
  const port = signaling.address().port;
  const mediaPort = media.address().port;

  media.on("message", (bytes, from) => {
    rtp.received += 1;
    if (options.echoRtp !== false) media.send(bytes, from.port, from.address);
  });

  signaling.on("message", (bytes, from) => {
    const message = parse(bytes.toString("utf8"));
    if (message === undefined) return;
    methods.push(message.method);
    const authorization = message.headers.get("authorization") ?? message.headers.get("proxy-authorization");
    requests.push({ method: message.method, ...(authorization !== undefined ? { authorization } : {}) });
    if (options.silent === true) return;
    const reply = (status: number, reason: string, extra: string[] = [], body = "") =>
      signaling.send(Buffer.from(response(message, status, reason, tag, extra, body)), from.port, from.address);
    const challenge = options.challenge;
    const challengeOnce = (): void => {
      const field = challenge!.status === 407 ? "Proxy-Authenticate" : "WWW-Authenticate";
      reply(challenge!.status ?? 401, challenge!.status === 407 ? "Proxy Authentication Required" : "Unauthorized", [
        `${field}: Digest realm="${challenge!.realm}", nonce="${nonce}", algorithm=MD5${challenge!.qop === false ? "" : ', qop="auth"'}`
      ]);
    };
    if (message.method === "INVITE") {
      reply(100, "Trying");
      if (challenge !== undefined) {
        const header = message.headers.get(challenge.status === 407 ? "proxy-authorization" : "authorization");
        if (header === undefined) {
          challengeOnce();
          return;
        }
        if (!digestMatches(header, challenge.username, challenge.password, nonce, "INVITE")) {
          reply(403, "Forbidden");
          return;
        }
      }
      const status = options.answer ?? 200;
      if (status >= 200 && status < 300) {
        const sdp = ["v=0", `o=uas 1 1 IN IP4 ${host}`, "s=loopback", `c=IN IP4 ${host}`, "t=0 0", `m=audio ${mediaPort} RTP/AVP 0`, "a=rtpmap:0 PCMU/8000", ""].join("\r\n");
        reply(status, "OK", [`Contact: <sip:uas@${host}:${port}>`, "Content-Type: application/sdp"], sdp);
      } else {
        reply(status, "Rejected");
      }
      return;
    }
    if (message.method === "BYE" && options.answerBye !== false) {
      if (options.challengeBye === true && challenge !== undefined) {
        const header = message.headers.get(challenge.status === 407 ? "proxy-authorization" : "authorization");
        if (header === undefined || !digestMatches(header, challenge.username, challenge.password, nonce, "BYE")) {
          challengeOnce();
          return;
        }
      }
      const status = options.byeStatus ?? 200;
      reply(status, status >= 200 && status < 300 ? "OK" : "Call/Transaction Does Not Exist");
    }
  });

  return {
    host,
    port,
    methods,
    requests,
    rtp,
    close: async () => {
      await Promise.all([signaling, media].map((socket) => new Promise<void>((resolve) => socket.close(() => resolve()))));
    }
  };
}

interface Parsed {
  readonly method: string;
  readonly uri: string;
  readonly headers: Map<string, string>;
  readonly vias: string[];
}

function parse(text: string): Parsed | undefined {
  const [start, ...lines] = text.split("\r\n\r\n")[0]!.split("\r\n");
  const match = /^([A-Z]+) (\S+) SIP\/2\.0$/.exec(start ?? "");
  if (match === null) return undefined;
  const headers = new Map<string, string>();
  const vias: string[] = [];
  for (const line of lines) {
    const colon = line.indexOf(":");
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === "via") vias.push(value);
    if (!headers.has(name)) headers.set(name, value);
  }
  return { method: match[1]!, uri: match[2]!, headers, vias };
}

function response(request: Parsed, status: number, reason: string, tag: string, extra: string[], body: string): string {
  const to = request.headers.get("to") ?? "";
  return [
    `SIP/2.0 ${status} ${reason}`,
    ...request.vias.map((via) => `Via: ${via}`),
    `From: ${request.headers.get("from") ?? ""}`,
    `To: ${status === 100 || /;tag=/.test(to) ? to : `${to};tag=${tag}`}`,
    `Call-ID: ${request.headers.get("call-id") ?? ""}`,
    `CSeq: ${request.headers.get("cseq") ?? ""}`,
    ...extra,
    `Content-Length: ${Buffer.byteLength(body)}`,
    "",
    body
  ].join("\r\n");
}

function digestMatches(header: string, username: string, password: string, nonce: string, method: string): boolean {
  const field = (name: string) => new RegExp(`${name}="?([^",]+)"?`).exec(header)?.[1];
  const md5 = (value: string) => createHash("md5").update(value).digest("hex");
  const realm = field("realm") ?? "";
  const uri = field("uri") ?? "";
  if (field("username") !== username || field("nonce") !== nonce) return false;
  const ha1 = md5(`${username}:${realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const qop = field("qop");
  const expected = qop === "auth"
    ? md5(`${ha1}:${nonce}:${field("nc") ?? ""}:${field("cnonce") ?? ""}:auth:${ha2}`)
    : md5(`${ha1}:${nonce}:${ha2}`);
  return field("response") === expected;
}

function bind(socket: Socket, address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind({ port: 0, address }, () => {
      socket.off("error", reject);
      resolve();
    });
  });
}

export type { RemoteInfo };
