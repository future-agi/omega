// The key card's facts after a 401, standalone: one concern. Under omega dev, the link needs this project's Studio key,
// where the key is, and one command that prints a working link; under omega serve, the page needs the access token,
// where it comes from, and one command that prints it. The key file and each command are copyable; no key or token
// value shows. This module loads with the 401 that calls for it (key-facts-load.ts), so it stays out of the first page;
// the copy button and the dev body come in as props, as KeyDialogs takes its own, so no module is shared with that page.

import type { ReactElement } from "react";
import type { CopyButton as CopyButtonType } from "./CopyButton.js";
import {
  KEY_NEEDED, KEY_WHERE, LINK_COMMAND_LEAD, linkCommand, SERVE_COMMAND_LEAD, SERVE_KEY_LABEL, SERVE_KEY_PLACEHOLDER, SERVE_NOT_A_TOKEN,
  SERVE_ABSOLUTE_COMMAND_LEAD, SERVE_OLD_TOKEN, SERVE_PASTE, SERVE_RELATIVE_COMMAND_LEAD, SERVE_TITLE, SERVE_TOKEN_COMMAND, SERVE_TOKEN_ENV,
  SERVE_TOKEN_FILE, SERVE_TOKEN_FILE_WHERE, SERVE_TOKEN_IN_ENV, SERVE_TOKEN_META, SERVE_TOKEN_NEEDED, SERVE_TOKEN_OUTSIDE_WHERE, SERVE_TOKEN_WHERE, serveTokenCommand,
  STUDIO_KEY_ENV, STUDIO_KEY_FILE
} from "./key-facts-copy.js";

/** What the card hands in, so this chunk shares no module with the first page (a shared one would split out of it). */
export interface KeyFactsProps { readonly CopyButton: typeof CopyButtonType; readonly body: string }

export { readServer, serverFromHealth } from "./server-kind.js";

/** The paste form's words under omega serve. */
export const SERVE_FORM = {
  title: SERVE_TITLE, label: SERVE_KEY_LABEL, placeholder: SERVE_KEY_PLACEHOLDER, notAToken: SERVE_NOT_A_TOKEN, oldToken: SERVE_OLD_TOKEN
} as const;

/** Under omega dev: the link needs the project's key, where the key is, and one command that prints a working link. */
export function KeyFacts({ CopyButton, body }: KeyFactsProps): ReactElement {
  const command = linkCommand(typeof window === "undefined" ? "http://127.0.0.1:<port>" : window.location.origin);
  return (
    <div id="gate-body" className="reconnect-facts">
      <p>{KEY_NEEDED}</p>
      <p>
        {KEY_WHERE[0]}{" "}
        <span className="command-line"><code>{STUDIO_KEY_FILE}</code><CopyButton text={STUDIO_KEY_FILE} testId="copy-key-file" /></span>{" "}
        {KEY_WHERE[1]} <code>{STUDIO_KEY_ENV}</code> {KEY_WHERE[2]}
      </p>
      <p className="reconnect-command">
        <span>{LINK_COMMAND_LEAD}</span>
        <span className="command-line"><code data-testid="link-command">{command}</code><CopyButton text={command} testId="copy-link-command" /></span>
      </p>
      <p>{body}</p>
    </div>
  );
}

/** Where the served page says this server read its token (index.html's `studio-serve-token` meta), when it says: a file's
 * path, only the name of a file outside the project, or OMEGA_SERVE_TOKEN. */
export type ServedTokenSource = { readonly file: string } | { readonly outside: string } | "env";

/** Where the served page says this server read its token (index.html's `studio-serve-token` meta), when it says. */
export function servedTokenSource(): ServedTokenSource | undefined {
  const value = typeof document === "undefined" ? undefined : document.querySelector(`meta[name="${SERVE_TOKEN_META}"]`)?.getAttribute("content");
  if (value === "env") return "env";
  if (value?.startsWith("outside:") === true && value.length > "outside:".length) return { outside: value.slice("outside:".length) };
  return value?.startsWith("file:") === true && value.length > "file:".length ? { file: value.slice("file:".length) } : undefined;
}

/** Under omega serve: the page needs the access token, where it comes from, and one command that prints it.
 * `omega serve token` prints only the digest, which does not open the page, so the card says to paste the token.
 * When the served page names the token file, the card names that file and its command prints it; when it names only
 * the name of a file outside the project, the card names that file and shows no command; when it names
 * OMEGA_SERVE_TOKEN, the card names the variable and shows no command; otherwise it keeps the general words. */
export function ServeTokenFacts({ CopyButton }: Pick<KeyFactsProps, "CopyButton">): ReactElement {
  const source = servedTokenSource();
  if (source !== undefined) return <ServedTokenFacts CopyButton={CopyButton} source={source} />;
  return (
    <div id="gate-body" className="reconnect-facts">
      <p>{SERVE_TOKEN_NEEDED}</p>
      <p>{SERVE_TOKEN_WHERE[0]} <code>{SERVE_TOKEN_FILE}</code> {SERVE_TOKEN_WHERE[1]} {SERVE_TOKEN_ENV}</p>
      <p className="reconnect-command">
        <span>{SERVE_COMMAND_LEAD}</span>
        <span className="command-line"><code data-testid="token-command">{SERVE_TOKEN_COMMAND}</code><CopyButton text={SERVE_TOKEN_COMMAND} testId="copy-token-command" /></span>
      </p>
      <p>{SERVE_PASTE}</p>
    </div>
  );
}

/** A POSIX or Windows absolute path, or a `~/` path under the home folder: its command runs on the machine omega serve runs
 * on, not in the project. A `./`-prefixed path (such as `./~/token`) is a project path. */
const isAbsolutePath = (file: string): boolean => file.startsWith("/") || file.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(file);

/** A token file outside the project, named by its name only: no path and no command. */
function OutsideTokenFile({ name }: { readonly name: string }): ReactElement {
  return <p>{SERVE_TOKEN_OUTSIDE_WHERE[0]}<code data-testid="token-file">{name}</code>{SERVE_TOKEN_OUTSIDE_WHERE[1]}</p>;
}

/** On omega serve's token card (the first card, a wrong token pasted, or the token this tab signed in with refused later): where the
 * server reads its token, as the served page names it (the --token-file file and a command that prints it, the name of a
 * file outside the project with no command, or OMEGA_SERVE_TOKEN). A page that names no source shows nothing here; the
 * card's own words name --token-file. */
export function ServeTokenWhere({ CopyButton }: Pick<KeyFactsProps, "CopyButton">): ReactElement | null {
  const source = servedTokenSource();
  if (source === undefined) return null;
  if (source === "env") return <p className="reconnect-also" data-testid="gate-key-where">{SERVE_TOKEN_IN_ENV}</p>;
  if ("outside" in source) return <div className="reconnect-facts reconnect-where" data-testid="gate-key-where"><OutsideTokenFile name={source.outside} /></div>;
  const command = serveTokenCommand(source.file);
  const absolute = isAbsolutePath(source.file);
  return (
    <div className="reconnect-facts reconnect-where" data-testid="gate-key-where">
      <p>{SERVE_TOKEN_FILE_WHERE} <code data-testid="token-file">{source.file}</code></p>
      <p className="reconnect-command">
        <span>{absolute ? SERVE_ABSOLUTE_COMMAND_LEAD : SERVE_RELATIVE_COMMAND_LEAD}</span>
        <span className="command-line"><code data-testid="token-command">{command}</code><CopyButton text={command} testId="copy-token-command" /></span>
      </p>
    </div>
  );
}

function ServedTokenFacts({ CopyButton, source }: Pick<KeyFactsProps, "CopyButton"> & { readonly source: ServedTokenSource }): ReactElement {
  if (source === "env") {
    return (
      <div id="gate-body" className="reconnect-facts">
        <p>{SERVE_TOKEN_NEEDED}</p>
        <p>{SERVE_TOKEN_IN_ENV}</p>
        <p>{SERVE_PASTE}</p>
      </div>
    );
  }
  if ("outside" in source) {
    return (
      <div id="gate-body" className="reconnect-facts">
        <p>{SERVE_TOKEN_NEEDED}</p>
        <OutsideTokenFile name={source.outside} />
        <p>{SERVE_PASTE}</p>
      </div>
    );
  }
  const command = serveTokenCommand(source.file);
  const absolute = isAbsolutePath(source.file);
  return (
    <div id="gate-body" className="reconnect-facts">
      <p>{SERVE_TOKEN_NEEDED}</p>
      <p>{SERVE_TOKEN_FILE_WHERE} <code data-testid="token-file">{source.file}</code></p>
      <p className="reconnect-command">
        <span>{absolute ? SERVE_ABSOLUTE_COMMAND_LEAD : SERVE_RELATIVE_COMMAND_LEAD}</span>
        <span className="command-line"><code data-testid="token-command">{command}</code><CopyButton text={command} testId="copy-token-command" /></span>
      </p>
      <p>{SERVE_PASTE}</p>
    </div>
  );
}
