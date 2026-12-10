// Pairing across processes: the bot issues codes through the file stores under the gateway home,
// and the owner approves one from a terminal with `omega gateway approve`.
import {
  createFsIdentityStore,
  createFsPairingStore,
  createGatewayRunner,
  createPairingGate,
  type MessageEvent
} from "@omega/gateway";

export async function main(home: string, approve: (code: string) => Promise<void>) {
  const env = { OMEGA_HOME: home }; // (1)
  const runner = createGatewayRunner({
    brain: {
      runTurn: async ({ accountId }) => `Hello again. Your turns count against ${accountId}.`
    },
    gate: createPairingGate({
      identity: createFsIdentityStore(env),
      pairing: createFsPairingStore(env) // (2)
    })
  });
  const ana: MessageEvent = {
    source: { platform: "telegram", chatId: "5501", userId: "42", userName: "ana", chatType: "dm" },
    text: "hello"
  };
  const first = await runner.handle(ana); // (3)
  const code = /pairing code is:\s+(\w+)/.exec(first.reply ?? "")![1]!;
  await approve(code); // (4)
  const second = await runner.handle(ana);
  return { first, code, second };
}
