import type { AgentMailboxDelivery } from "@omega/core";
import {
  acknowledgeCodeWorkerMailboxDelivery,
  type CodeWorkerMailboxTransport,
} from "./code-worker-mailbox-transport.js";
import { maskCaughtErrorText, maskForDisplay } from "./environment-variable-name.js";

/** A worker that cannot be started for an id, and the queued messages that name that id. */
export interface RefusedWorker {
  readonly workerId: string;
  readonly refusal: string;
  readonly deliveries: readonly AgentMailboxDelivery[];
}

/**
 * Sets the messages of the refused workers aside, so that a later start does not meet them again: they stay in the
 * mailbox as failed, with the reason. Each worker gets a line on stderr with its messages. A message that cannot be
 * set aside stays queued, and the line says so; the other workers run all the same.
 */
export async function setAsideRefusedWorkers(
  command: string,
  transport: CodeWorkerMailboxTransport,
  refused: readonly RefusedWorker[],
): Promise<void> {
  for (const { refusal, deliveries } of refused) {
    const aside: string[] = [],
      left: string[] = [];
    let problem = "";
    for (const delivery of deliveries) {
      try {
        await acknowledgeCodeWorkerMailboxDelivery(transport, delivery.id, {
          by: delivery.message.to,
          status: "failed",
          summary: refusal,
          metadata: { source: "omega-cli", surface: `delegated-work-${command}` },
        });
        aside.push(JSON.stringify(delivery.id));
      } catch (error) {
        problem = maskCaughtErrorText(
          error,
          error instanceof Error ? error.message : String(error),
        );
        left.push(JSON.stringify(delivery.id));
      }
    }
    process.stderr.write(
      `omega delegated-work ${command}: ${maskForDisplay(
        [
          refusal,
          ...(aside.length > 0 ? [`Set aside as failed: ${aside.join(", ")}.`] : []),
          ...(left.length > 0
            ? [`Not set aside and still queued: ${left.join(", ")} (${problem}).`]
            : []),
        ].join(" "),
      )}\n`,
    );
  }
}
