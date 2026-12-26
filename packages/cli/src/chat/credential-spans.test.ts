import { describe, expect, it } from "vitest";
import { hideCredentialValues } from "./credential-spans.js";
import { redactApprovalTextWithCount } from "./terminal-text-sanitizer.js";
import { drawnApprovalSource } from "./approval-visible-text.js";
import { redactApprovalVisibleText } from "./sensitive-text-redaction.js";
import { safeTuiHandlers } from "./tui/error-safety.js";
import type { TuiApprovalRequest, TuiEventHandlers } from "./tui/types.js";

const VALUE = "abc123def456";
const REST = "echo next";

const onCard = (command: string): string => {
  let shown = "";
  const handlers = safeTuiHandlers({
    onApproval: (request: TuiApprovalRequest) => {
      shown = request.command;
    },
  } as unknown as TuiEventHandlers);
  handlers.onApproval({ id: "1", command, risk: "low" } as TuiApprovalRequest);
  return shown;
};

const SEPARATORS: ReadonlyArray<readonly [name: string, separator: string]> = [
  ["a semicolon", ";"],
  ["an ampersand", "&"],
  ["two ampersands", "&&"],
  ["a pipe", "|"],
  ["two pipes", "||"],
  ["a new line", "\n"],
  ["an opening parenthesis", "("],
  ["a closing parenthesis", ")"],
  ["a less-than sign", "<"],
  ["a greater-than sign", ">"],
  ["a backtick", "`"],
  ["a command substitution", "$("],
];

describe("credential values in a command", () => {
  describe.each(SEPARATORS)("%s ends the value", (_name, separator) => {
    it("after an assignment", () => {
      expect(redactApprovalVisibleText(`API_KEY=${VALUE}${separator}${REST}`)).toBe(
        `API_KEY=[redacted]${separator}${REST}`,
      );
    });
    it("after an argument", () => {
      expect(redactApprovalVisibleText(`tool --token ${VALUE}${separator}${REST}`)).toBe(
        `tool --token [redacted]${separator}${REST}`,
      );
    });
    it("on the approval card", () => {
      const command = `API_KEY=${VALUE}${separator}${REST}`;
      for (const shown of [onCard(command), onCard(drawnApprovalSource(command))]) {
        expect(shown).toContain(REST);
        expect(shown).not.toContain(VALUE);
      }
    });
    it("in the alert's text", () => {
      expect(redactApprovalTextWithCount(`API_KEY=${VALUE}${separator}${REST}`).text).toContain(
        REST,
      );
    });
  });

  it.each([
    ["'", `sh -c 'API_KEY=${VALUE}'${REST}`, `sh -c 'API_KEY=[redacted]'${REST}`],
    ['"', `sh -c "API_KEY=${VALUE}"${REST}`, `sh -c "API_KEY=[redacted]"${REST}`],
    [
      "' after an argument",
      `sh -c 'tool --token ${VALUE}';${REST}`,
      `sh -c 'tool --token [redacted]';${REST}`,
    ],
    [
      '" after an argument',
      `sh -c "tool --token ${VALUE}";${REST}`,
      `sh -c "tool --token [redacted]";${REST}`,
    ],
  ])("a closing %s ends the value", (_name, command, shown) => {
    expect(redactApprovalVisibleText(command)).toBe(shown);
  });

  describe.each(SEPARATORS.filter(([, separator]) => separator !== "`" && separator !== "$("))(
    "%s between quotes is part of the value",
    (_name, separator) => {
      it.each(["'", '"'])("%s", (quote) => {
        const shown = redactApprovalVisibleText(
          `API_KEY=${quote}${VALUE}${separator}tail789${quote}; ${REST}`,
        );
        expect(shown).not.toContain(VALUE);
        expect(shown).not.toContain("tail789");
        expect(shown).toContain(`; ${REST}`);
      });
    },
  );

  it.each(["`", "$("])(
    "%s is part of a value between single quotes and ends one between double quotes",
    (separator) => {
      expect(redactApprovalVisibleText(`API_KEY='${VALUE}${separator}tail789'; ${REST}`)).toBe(
        `API_KEY=[redacted]'; ${REST}`,
      );
      expect(redactApprovalVisibleText(`API_KEY="${VALUE}${separator}${REST}"`)).toContain(
        `${separator}${REST}`,
      );
    },
  );

  it.each([
    [`bash -c 'API_KEY=${VALUE};${REST}'`],
    [`bash -c "API_KEY=${VALUE};${REST}"`],
    [`bash -c "API_KEY='${VALUE}';${REST}"`],
    [`bash -c 'API_KEY="${VALUE}";${REST}'`],
    [`bash -c "API_KEY=\\"${VALUE}\\";${REST}"`],
    [`bash -c "bash -c 'API_KEY=${VALUE};${REST}'"`],
    [`API_KEY=${VALUE}'x';${REST}`],
    [`API_KEY='${VALUE}'x;${REST}`],
    [`echo it\\'s; API_KEY=${VALUE};${REST}`],
    [`echo "it's"; API_KEY='${VALUE}';${REST}`],
    [`API_KEY=${VALUE}\\;x;${REST}`],
    [`API_KEY=${VALUE};${REST};SECRET=${VALUE};${REST}`],
    [`curl https://user:${VALUE};${REST}`],
    [`curl https://user:${VALUE}@example.com/;${REST}`],
    [`curl https://user:${VALUE};${REST}@example.com/`],
  ])("shows what follows and hides the value: %s", (command) => {
    const shown = redactApprovalVisibleText(command);
    expect(shown).toContain(`;${REST}`);
    if (!command.includes(`user:${VALUE};`)) expect(shown).not.toContain(VALUE);
  });

  it.each([
    ["an unclosed quote", `API_KEY='${VALUE};${REST}`],
    ["a quote after a comment", `# it's\nAPI_KEY='${VALUE}';${REST}`],
    ["a quote after a here-document", `cat <<X\nit's\nX\nAPI_KEY='${VALUE}';${REST}`],
    ["a quote after a command substitution", `echo $(echo it\\'s); API_KEY='${VALUE}';${REST}`],
    [
      "quotes joined to earlier ones",
      `bash -c 'echo "it'\\''s"; tool --token "${VALUE}"\n;${REST}'`,
    ],
    [
      "a quote around the assignment that closes first",
      `bash -c 'API_KEY='\\''${VALUE}"'\\'';${REST}'`,
    ],
    ["quotes inside an expansion", `echo "\${x:-"a'"}"; tool --token '${VALUE}"';${REST}`],
    ["a value in two pieces", `echo $(date); API_KEY='x'${VALUE};${REST}`],
    ["a dollar quote", `API_KEY=$'${VALUE}\\'';${REST}`],
  ])("hides the value and shows what follows when the end is not certain: %s", (_name, command) => {
    const shown = redactApprovalVisibleText(command);
    expect(shown).toContain("[redacted]");
    expect(shown).not.toContain(VALUE);
    expect(shown).toContain(`;${REST}`);
  });

  it.each([
    ["a number sign", `git commit -m "fix #5" && API_KEY='${VALUE};tail789'; ${REST}`],
    ["two less-than signs", `echo "a << b"; API_KEY='${VALUE};tail789'; ${REST}`],
    ["a command substitution", `echo '$(date)'; API_KEY='${VALUE};tail789'; ${REST}`],
  ])("knows where a later value ends when closed quotes held %s", (_name, command) => {
    const shown = redactApprovalVisibleText(command);
    expect(shown).not.toContain("tail789");
    expect(shown).toContain(`; ${REST}`);
  });

  it.each(["ENCRYPTION_KEY", "signing_key", "signingKey", "MASTER_KEY", "DB_PASS", "dbPass"])(
    "hides the value named %s and shows the command after it",
    (name) => {
      for (const command of [
        `export ${name}=${VALUE}; ${REST}`,
        `${name}='${VALUE}'; ${REST}`,
        `tool --${name.replaceAll("_", "-")} ${VALUE}; ${REST}`,
        `echo '{"${name}": "${VALUE}"}'; ${REST}`,
      ]) {
        const shown = redactApprovalVisibleText(command);
        expect(shown, command).not.toContain(VALUE);
        expect(shown, command).toContain(`; ${REST}`);
      }
    },
  );

  it.each([
    "cosign sign --key cosign.key image:1",
    "tool --bypass checks --sort-key name",
    "git checkout master && make keys=3",
    "tool --db-passes 3 --db-passthrough on",
  ])("shows the whole command: %s", (command) => {
    expect(redactApprovalVisibleText(command)).toBe(command);
  });

  it("shows the command after an empty assignment", () => {
    expect(redactApprovalVisibleText(`API_KEY= deploy --all; ${REST}`)).toBe(
      `API_KEY= deploy --all; ${REST}`,
    );
    expect(redactApprovalVisibleText(`API_KEY = ${VALUE}`)).toBe("API_KEY=[redacted]");
  });

  it.each([
    `tool --password-command '${REST} | sh; ${REST}'`,
    `TOKEN_CMD="${REST} | sh; ${REST}" tool`,
  ])("shows a command under a name that says so: %s", (command) => {
    expect(redactApprovalVisibleText(command)).toBe(command);
  });

  it.each([`set API_KEY='${VALUE}&${REST}&rem '`, `set API_KEY="${VALUE}\\"&${REST}&rem "`])(
    "shows what follows in a Windows shell: %s",
    (command) => {
      const shown = hideCredentialValues(command, "win32");
      expect(shown).not.toContain(VALUE);
      expect(shown).toContain(`&${REST}`);
    },
  );

  it("gives the same text when it runs twice", () => {
    for (const command of [
      `API_KEY=${VALUE};${REST}`,
      `API_KEY='${VALUE}'; tool --token "${VALUE}" && ${REST}`,
      `curl https://user:${VALUE}@example.com/;${REST}`,
      `API_KEY="${VALUE}"; ${REST}; SECRET="${VALUE}"; ${REST}`,
      `{"token":"${VALUE}","command":"${REST}"}`,
      `bash -c 'API_KEY='\\''${VALUE}'\\''; ${REST}; SECRET='\\''${VALUE}'\\''; ${REST}'`,
      `API_KEY='${VALUE}$(x)'; ${REST}; SECRET="${VALUE}$(${REST})"; ${REST}`,
    ]) {
      const once = redactApprovalVisibleText(command);
      expect(once).not.toContain(VALUE);
      expect(redactApprovalVisibleText(once)).toBe(once);
    }
  });

  it("shows a command between two values that were hidden before", () => {
    expect(redactApprovalVisibleText(`A_TOKEN=[redacted]' ; B_TOKEN='; ${REST}; '`)).toContain(
      `; ${REST};`,
    );
    expect(redactApprovalVisibleText(`API_KEY=[redacted]"\n${REST}\nB_TOKEN="${VALUE}"`)).toContain(
      REST,
    );
  });

  it.each([
    "echo Bearer\nrm -rf ./build-out",
    "grep -i bearer\r\n./evil.sh",
    "grep -r bearer /etc/passwd",
    "docker login --password-stdin registry.example.test -u bob",
    "psql --password -c 'drop table x'",
    "tool --token --quiet; echo next",
    "npm publish --no-token build",
  ])("shows a text without a credential value as it is written: %s", (command) => {
    expect(redactApprovalVisibleText(command)).toBe(command);
    expect(onCard(command)).toContain(command.split(/\r?\n/u).at(-1));
  });

  it("hides the value after bearer on the same line, and keeps the word and the blanks", () => {
    expect(redactApprovalVisibleText(`curl -H "X-Auth: bearer  ${VALUE}" h; ${REST}`)).toBe(
      `curl -H "X-Auth: bearer  [redacted]" h; ${REST}`,
    );
    expect(redactApprovalVisibleText(`Bearer ${VALUE}\n${REST}`)).toBe(
      `Bearer [redacted]\n${REST}`,
    );
  });

  it.each(["-Zq7rTnWv3kLp", `"-c${VALUE}"`])(
    "hides a value that starts with a dash: %s",
    (value) => {
      expect(redactApprovalVisibleText(`tool --token ${value}; ${REST}`)).toBe(
        `tool --token [redacted]; ${REST}`,
      );
    },
  );

  it("leaves text without a credential value as it is", () => {
    for (const text of [
      "key = os.getenv('API_KEY'); print(1)",
      "docker pull repo/token:latest; ls",
      "ls -la; echo done",
      "max_tokens: 4096; go",
    ])
      expect(hideCredentialValues(text)).toBe(text);
  });

  it("takes time in step with the length of the text", () => {
    const run = (size: number): number => {
      const text = `API_KEY='${VALUE} `.repeat(size);
      const started = performance.now();
      hideCredentialValues(text);
      return performance.now() - started;
    };
    run(200);
    expect(run(8_000)).toBeLessThan(2_000);
  });

  it.each([
    ['API_KEY="', 'a "b" ', ""],
    ["API_KEY='", "a'b'", "'"],
    ["tool --token ", "a'b'", ""],
    ['tool --token "', `x"'y'"`, '"'],
    ["https://user:", "a'b'", "@example.com/"],
  ])("hides one value with a very large number of quotes: %s%s", (start, piece, end) => {
    const shown = redactApprovalVisibleText(
      `${start}${VALUE}${piece.repeat(50_000)}${end}; ${REST}`,
    );
    expect(shown).toContain("[redacted]");
    expect(shown).not.toContain(VALUE);
    expect(shown.endsWith(REST)).toBe(true);
  });

  it("takes eight times as long, not sixty-four, for a word of eight times the parts", () => {
    const shortest = (text: string): number =>
      Math.min(
        ...[1, 2, 3, 4, 5].map(() => {
          const started = performance.now();
          hideCredentialValues(text, "linux");
          return performance.now() - started;
        }),
      );
    for (const part of ["ab-", "a.b", "token-", "http."]) {
      const command = (parts: number): string => `echo ${part.repeat(parts)} --password hunter2`;
      expect(hideCredentialValues(command(2_000), "linux")).toBe(
        `echo ${part.repeat(2_000)} --password [redacted]`,
      );
      expect(shortest(command(16_000)) / shortest(command(2_000)), part).toBeLessThan(30);
    }
  }, 60_000);
});
