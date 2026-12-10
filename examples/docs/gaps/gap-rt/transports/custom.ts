// Transports: your own transport. This one carries frames between two threads over a MessagePort,
// for example to an audio worker. It implements the six methods of `OmegaRealtimeTransport`.
import { MessageChannel, type MessagePort } from "node:worker_threads";
import {
  bindRealtimeTransport,
  createCustomRealtimeTransport,
  type OmegaRealtimeMediaFrame as Frame,
  type OmegaRealtimeTransport,
  type OmegaRealtimeTransportSession,
  type OmegaRealtimeTransportStats
} from "@omega/core";

export class MessagePortTransport implements OmegaRealtimeTransport {
  readonly kind = "custom" as const;
  private negotiated = false;
  private closed = false;
  private sent = 0;
  private received = 0;
  private readonly handlers: Array<(frame: Frame) => void> = [];

  constructor(private readonly port: MessagePort) {
    port.on("message", (frame: Frame) => {
      if (this.closed) return;
      this.received += 1;
      for (const handler of this.handlers) handler(frame);
    });
  }
  async negotiate(offer: Record<string, unknown>): Promise<OmegaRealtimeTransportSession> {
    if (this.closed) throw new Error("port transport is closed; cannot negotiate.");
    this.negotiated = true;
    return { sessionId: "port-session", kind: this.kind, answer: { accepted: offer } };
  }
  send(frame: Frame): void {
    if (this.closed) throw new Error("port transport is closed; cannot send."); // (1)
    if (!this.negotiated) throw new Error("port transport: negotiate() before send().");
    this.port.postMessage(frame);
    this.sent += 1;
  }
  onReceive(handler: (frame: Frame) => void): void {
    this.handlers.push(handler);
  }
  interrupt(): void {
    if (!this.negotiated || this.closed) return;
    this.port.postMessage({ data: new Uint8Array(0), mimeType: "application/x-interrupt" }); // (2)
  }
  close(): void {
    if (this.closed) return; // (3)
    this.closed = true;
    this.port.close();
  }
  stats(): OmegaRealtimeTransportStats {
    const counts = { framesSent: this.sent, framesReceived: this.received };
    return { kind: this.kind, latencyMs: 0, jitterMs: 0, droppedFraction: 0, ...counts };
  }
}

export async function main() {
  const { port1, port2 } = new MessageChannel();
  const worker = new MessagePortTransport(port2);
  const got: string[] = [];
  worker.onReceive((frame) => got.push(`${frame.mimeType} ${frame.data.byteLength} bytes`));
  await worker.negotiate({});

  const transport = createCustomRealtimeTransport(new MessagePortTransport(port1)); // (1)
  const binding = await bindRealtimeTransport(transport, { // (2)
    localOffer: { sampleRate: 16_000 },
    onReceive: () => {}
  });
  binding.send({ data: new Uint8Array(640), mimeType: "audio/pcm", sequence: 1 });
  binding.interrupt();
  await new Promise((resolve) => setTimeout(resolve, 10));

  console.log(`bound: ${binding.kind} as ${binding.descriptor.id}`);
  console.log(`session: ${binding.session.sessionId} ${JSON.stringify(binding.session.answer)}`);
  for (const line of got) console.log(`worker got: ${line}`);
  binding.close();
  worker.close();
  return { binding, got };
}

if (process.argv[1] === import.meta.filename) await main();
