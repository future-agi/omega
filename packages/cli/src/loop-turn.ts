/** Taken when this file loads: a test that sets the clock itself does not stop the program with it. */
const immediate = setImmediate;

/**
 * Lets the event loop read what waits: typed keys, answers of the terminal, data. A plain `await` does not, however many there are. Two
 * times, because the first one can come before the next look at the input. It takes a tenth of a millisecond when nothing waits.
 *
 * Work that a chat does at its start or for a message stays below 50 ms in one piece (scripts/release/check-chat-speed.mjs measures it).
 * Put one of these where two parts of it follow each other. What was true before it can have changed behind it: Esc can come in here.
 */
export async function loopTurn(): Promise<void> {
  for (let time = 0; time < 2; time += 1) await new Promise<void>((resolve) => immediate(resolve));
}
