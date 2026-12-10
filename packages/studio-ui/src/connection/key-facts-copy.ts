// The key card's facts after an auth refusal (a 401), standalone: one concern, words only. They load with the 401 that
// calls for them (key-facts-load.ts), so a tab whose key opens the page does not download them; the card's title, the
// paste field and the not-running line stay in reconnect-copy.ts.
//
// The key card after an auth refusal (a 401), standalone: a link printed off a terminal holds `<key>`, not the key, so the
// card says what the link needs, where the key is, and one shell command that prints a working link (cli dev-key.ts keeps
// the key in .omega/studio.key, 0600, unless OMEGA_STUDIO_TOKEN supplies it). No key value appears on the card.
export const KEY_NEEDED = "This link needs this project's Studio key.";
export const STUDIO_KEY_FILE = ".omega/studio.key";
export const STUDIO_KEY_ENV = "OMEGA_STUDIO_TOKEN";
export const KEY_WHERE = ["The Studio key is in", "in your project, readable only by you, or in", "if you started omega dev with it."] as const;
export const LINK_COMMAND_LEAD = "To print a working link with the Studio key, run this in your project:";

// Under omega serve the card asks for the access token, as the serve docs say: the token file `omega serve token` writes
// (cli serve-token-command.ts, default .omega/serve/token, 0600) or OMEGA_SERVE_TOKEN holding the token itself. That
// command prints only the token's sha256: digest, which does not open the page, so the card says to paste the token.
export { SERVE_TITLE } from "./serve-title.js";
export const SERVE_TOKEN_NEEDED = "This page needs the access token for this omega serve server.";
export const SERVE_TOKEN_FILE = ".omega/serve/token";
export const SERVE_TOKEN_WHERE = ["The token is in the file omega serve reads with --token-file:", "when omega serve token created it."] as const;
export const SERVE_TOKEN_ENV = "OMEGA_SERVE_TOKEN can hold it too, when it holds the token and not its sha256: digest.";
export const SERVE_COMMAND_LEAD = "To print the token, run this where you ran omega serve token:";
export const SERVE_TOKEN_COMMAND = `cat ${SERVE_TOKEN_FILE}`;
// The served page can name where this server read its token (index.html's `studio-serve-token` meta, which omega serve
// fills: `file:<path>`, `outside:<file name>` or `env`, only when that source holds the token and not only its digest).
// Then the card names that file and prints it, names a file outside the project and the home folder by its name with no
// command, or names OMEGA_SERVE_TOKEN with no command.
export const SERVE_TOKEN_META = "studio-serve-token";
export const SERVE_TOKEN_FILE_WHERE = "The token is in the file this server reads with --token-file:";
/** The words around a token file's name when the page names only its name (a file outside the project). */
export const SERVE_TOKEN_OUTSIDE_WHERE = ["omega serve reads it from the file you gave --token-file (", "), outside this project."] as const;
export const SERVE_TOKEN_IN_ENV = "The token is in the OMEGA_SERVE_TOKEN variable this server started with.";
export const SERVE_RELATIVE_COMMAND_LEAD = "To print the token, run this in your project:";
export const SERVE_ABSOLUTE_COMMAND_LEAD = "To print the token, run this on the machine omega serve runs on:";
export const SERVE_PASTE = "Paste the token here, not the sha256: digest that omega serve token prints.";
export const SERVE_KEY_LABEL = "The access token";
export const SERVE_KEY_PLACEHOLDER = "Paste the access token";
export const SERVE_NOT_A_TOKEN = "That is not an access token. Paste the token from the token file.";
export const SERVE_OLD_TOKEN = "omega serve did not accept that token. Paste the token itself, not its sha256: digest.";

/** The command that prints the token in `file`, the path quoted for a POSIX shell when it needs quoting. A leading `-`
 * (an option to cat) or `=` (a command path in zsh) gets `./` in front. A leading `~/` stays outside the quotes, so the
 * shell expands it to the home folder. */
export function serveTokenCommand(file: string): string {
  if (file.startsWith("~/")) return `cat ~/${file.length > 2 ? shellWord(file.slice(2)) : ""}`;
  return `cat ${shellWord(file.startsWith("-") || file.startsWith("=") ? `./${file}` : file)}`;
}

const shellWord = (word: string): string => /^[A-Za-z0-9_./:@%+=,-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;

/** The one command that prints a working link, with the key, for the server at `origin` (run in the project). */
export function linkCommand(origin: string): string {
  return `echo "${origin}/#t=$(cat ${STUDIO_KEY_FILE})"`;
}
