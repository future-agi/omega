/** So many things of one chat may wait for the end of the program. */
const MOST_AT_THE_END = 50;

/**
 * A chat that does much has more than ten things to clear away when the program ends, each of them once: a draft, the folders
 * of helpers, a browser that is open. From the eleventh on Node would take them for a leak and print a warning into the chat.
 * A real leak goes on growing and is still told.
 */
export function makeRoomForExitListeners(): void {
  const most = process.getMaxListeners();
  if (most !== 0 && most < MOST_AT_THE_END) process.setMaxListeners(MOST_AT_THE_END);
}
