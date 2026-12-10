// createFsPairingStore(env, overrides): the gateway home's pairing file and salt, with options on top.
import { createFsPairingStore } from "@omega/gateway";

export function main(home: string) {
  const env = { OMEGA_HOME: home };
  const stranger = { platform: "telegram", chatId: "5501", userId: "42", chatType: "dm" } as const;
  const bot = createFsPairingStore(env, { ttlMs: 5 * 60_000, generate: () => "K7PQ2M" }); // (1)
  const approver = createFsPairingStore(env); // (2)
  const issued = bot.issue(stranger);
  const claimed = approver.claim(issued.code);

  const ownSalt = createFsPairingStore(env, { salt: "my-own-salt" }); // (3)
  const lost = approver.claim(ownSalt.issue(stranger).code);
  return { issued, claimed, lost };
}
