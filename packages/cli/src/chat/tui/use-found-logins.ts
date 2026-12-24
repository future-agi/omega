import { statSync } from "node:fs";
import { useEffect, useMemo, useRef, useState } from "react";
import { connectStorePath } from "../../connect/store.js";
import type { ReusableLoginEntry, ReusableLoginVendor } from "../reusable-login.js";
import { foundLoginName } from "./found-login-rows.js";
import type { TuiModelOption } from "./types.js";

/** How often the start screen looks for a sign-in that was finished in another window (ms). */
export const FOUND_LOGIN_LOOK_MS = 2_000;

/** Changes when the file is written; it is never opened. */
function fileMark(file: string): string {
  try {
    const { mtimeMs, size } = statSync(file);
    return `${mtimeMs} ${size}`;
  } catch {
    return "none";
  }
}

const loginMark = (logins: readonly ReusableLoginEntry[]): string =>
  logins.map((entry) => `${entry.vendor} ${entry.source}`).join();

/** The sign-ins whose file is there. A `claude` program alone may have nobody signed in, so it is none. */
const signIns = (logins: readonly ReusableLoginEntry[]): readonly ReusableLoginVendor[] =>
  logins.filter((entry) => entry.source === "file").map((entry) => entry.vendor);

export interface FoundLoginsHost {
  /** What was found when the chat opened. */
  readonly atLaunch: readonly ReusableLoginEntry[];
  /** Looks for sign-in files on this machine, without opening one. */
  readonly read: () => readonly ReusableLoginEntry[];
  /** The start screen, or the login menu over it, is open. At any other time nothing is looked at. */
  readonly watching: boolean;
  /** The login menu is open: it keeps the rows it opened with, so a new sign-in is told in a line. */
  readonly menuOpen: boolean;
  readonly options: readonly TuiModelOption[];
  readonly env: NodeJS.ProcessEnv | undefined;
  /** Omega's own sign-ins changed, for example by `omega login` in another window. */
  readonly onStoreChanged: () => void;
  readonly say: (text: string) => void;
}

/** The sign-ins found on this machine, for the start screen (`now`) and, with those not checked, for the login menu (`inMenu`). */
export function useFoundLogins(host: FoundLoginsHost): {
  readonly now: readonly ReusableLoginVendor[];
  readonly inMenu: readonly ReusableLoginEntry[];
} {
  const { read, watching, menuOpen, env } = host;
  const [later, setLater] = useState<readonly ReusableLoginEntry[] | undefined>(undefined);
  const now = later ?? host.atLaunch;
  const latest = useRef({ host, now });
  latest.current = { host, now };

  useEffect(() => {
    if (!watching) return undefined;
    const store = connectStorePath(env ?? process.env);
    let storeMark = fileMark(store);
    const look = (): void => {
      const before = latest.current.now;
      const found = read();
      if (loginMark(found) !== loginMark(before)) {
        latest.current.now = found;
        setLater(found);
        for (const login of signIns(found)) {
          if (latest.current.host.menuOpen && !signIns(before).includes(login)) {
            latest.current.host.say(
              `found your ${foundLoginName(login)}: Esc shows it on the start screen.`,
            );
          }
        }
      }
      const mark = fileMark(store);
      if (mark !== storeMark) {
        storeMark = mark;
        latest.current.host.onStoreChanged();
      }
    };
    const timer = setInterval(look, FOUND_LOGIN_LOOK_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }, [watching, read, env]);

  const ready = host.options.filter((option) => option.configured && option.via === "connect");
  const readyRef = useRef<ReadonlySet<string>>(new Set());
  const readyMark = ready.map((option) => option.vendor).join(",");
  useEffect(() => {
    const { host: current } = latest.current;
    const connected = current.options.filter(
      (option) => option.configured && option.via === "connect",
    );
    for (const option of connected) {
      if (current.watching && current.menuOpen && !readyRef.current.has(option.vendor)) {
        current.say(`${option.label} is connected now: Esc shows it on the start screen.`);
      }
    }
    readyRef.current = new Set(connected.map((option) => option.vendor));
  }, [readyMark]);

  const inMenuRef = useRef(now);
  if (!menuOpen) inMenuRef.current = now;
  return { now: useMemo(() => signIns(now), [now]), inMenu: inMenuRef.current };
}
