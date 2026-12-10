// verifySlackSignature: Slack's v0 scheme, and the five-minute window around its timestamp.
import {
  SLACK_REPLAY_WINDOW_SEC,
  SLACK_SIGNATURE_HEADER,
  SLACK_TIMESTAMP_HEADER,
  hmacSha256Hex,
  verifySlackSignature
} from "@omega/gateway";

export async function main() {
  const secret = "your-app-signing-secret";
  const rawBody = '{"type":"event_callback"}';
  const sentAt = 1_758_700_000; // (1)
  const headers: Record<string, string> = {
    [SLACK_TIMESTAMP_HEADER]: String(sentAt),
    [SLACK_SIGNATURE_HEADER]: `v0=${hmacSha256Hex(secret, `v0:${sentAt}:${rawBody}`)}` // (2)
  };
  const header = (name: string) => headers[name];
  const at = (seconds: number) => // (3)
    verifySlackSignature(secret, rawBody, header, seconds * 1000);
  return {
    window: SLACK_REPLAY_WINDOW_SEC,
    onTime: at(sentAt + 10),
    atTheEdge: at(sentAt + SLACK_REPLAY_WINDOW_SEC),
    tooLate: at(sentAt + SLACK_REPLAY_WINDOW_SEC + 1),
    tooEarly: at(sentAt - SLACK_REPLAY_WINDOW_SEC - 1),
    otherBody: verifySlackSignature(secret, `${rawBody} `, header, (sentAt + 10) * 1000)
  };
}

if (process.argv[1] === import.meta.filename) await main();
