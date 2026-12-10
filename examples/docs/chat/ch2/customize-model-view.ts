// "What the model sees" on the customize page: after customize.session, the question reaches the model
// with the settings in an operator block in front of it. This prints that message as it arrived.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/customize-model-view.ts
import { main as runSession, operatorBlock } from "./customize.ts";

export async function main() {
  return operatorBlock((await runSession()).message);
}

if (process.argv[1] === import.meta.filename) {
  for (const line of await main()) console.log(line);
}
