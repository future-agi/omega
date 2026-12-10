// A runner that says who it turned away and which turns failed. Every sender is denied until
// authorize admits them, and a brain that throws sends the sender a generic reply.
import { createGatewayRunner, type GatewayBrain, type GatewayLogEvent } from "@omega/gateway";

const ALLOWED = new Set(["cust-1", "cust-2"]);

export function supportRunner(brain: GatewayBrain, log: (line: string) => void = console.log) {
  return createGatewayRunner({
    brain,
    authorize: (source) => ALLOWED.has(source.userId), // (1)
    onEvent: (event: GatewayLogEvent) => {
      const { platform, userId } = event.source;
      if (event.kind === "denied") log(`denied ${platform} user ${userId}`); // (2)
      if (event.kind === "error") log(`turn failed for ${userId}: ${event.error}`); // (3)
    }
  });
}
