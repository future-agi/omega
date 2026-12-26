import { describe, expect, it } from "vitest";
import { commandWords } from "./command-words.js";

const name = (command: string): string => commandWords(command).name;

describe("a command in words", () => {
  it("a short one stands as it was typed", () => {
    for (const command of [
      "npm test -- login",
      "git status",
      "cd app && npm run build",
      "ls -la src | head",
    ])
      expect(commandWords(command)).toMatchObject({ name: command, typed: true });
  });

  it("code for a program is named by the program, never shown", () => {
    expect(name("python3 - <<'PY'\nfrom pathlib import Path\nprint(1)\nPY")).toBe(
      "a Python script",
    );
    // As the row of a finished step has it: in one line.
    expect(name("python3 - <<'PY' from pathlib import Path import re p=Path('a')")).toBe(
      "a Python script",
    );
    expect(name('cd app && node --input-type=module -e "console.log(1)"')).toBe("a Node.js script");
    expect(name("python -c 'print(1)'")).toBe("a Python script");
    expect(name("bash <<'EOF'\necho a\nEOF")).toBe("a shell script");
    expect(name("psql shop <<SQL\nselect 1;\nSQL")).toBe("a database query");
    expect(name("cat > src/notes.md <<'EOF'\n# Notes\nEOF")).toBe(
      "a command that writes src/notes.md",
    );
    expect(name("tee config.json <<EOF\n{}\nEOF")).toBe("a command that writes config.json");
    expect(name("kubectl apply -f - <<EOF\na: 1\nEOF")).toBe("kubectl apply");
  });

  it("also behind other options, other words and in other spellings", () => {
    for (const command of [
      "timeout 60 python3 -c 'print(1)'",
      "sudo -u www python3 -c 'print(1)'",
      "python3 -X utf8 -c 'print(1)'",
      'C:\\Python\\python.exe -c "print(1)"',
      "cat <<EOF | python3 -\nprint(1)\nEOF",
      `timeout 60 python3 -c "${"print(1); ".repeat(20)}"`,
    ])
      expect(name(command), command).toBe("a Python script");
    for (const command of ["node --require ./x.js -e 'x()'", "node --eval='x()'"])
      expect(name(command), command).toBe("a Node.js script");
    expect(name("deno eval 'x()'")).toBe("a Deno script");
    expect(name("for i in 1 2 3; do echo $i; done")).toBe("a shell script");
  });

  it("what comes after a document is what runs", () => {
    expect(name("cat > a.py <<'PY'\nprint(1)\nPY\npython3 a.py")).toBe("python3 a.py");
    expect(name("cat > a.py <<'PY' print(1) PY python3 a.py")).toBe("python3 a.py");
    expect(commandWords("cat > a.test.js <<'JS'\nx\nJS\nnpm test")).toMatchObject({
      name: "npm test",
      tests: true,
    });
    expect(name("git commit -F - <<EOF\nFix it\nEOF")).toBe("git commit");
  });

  it("a wrapped command is the command, and a file of code is no code", () => {
    expect(name('bash -lc "npm test"')).toBe("npm test");
    expect(name("python3 scripts/train.py -c fast")).toBe("python3 scripts/train.py -c fast");
    expect(name(`bash -c '${"echo one two three; ".repeat(8)}'`)).toBe("echo");
  });

  it("a long line is named by what it runs", () => {
    const long = " --option-with-a-long-name=and-a-long-value-behind-it";
    expect(name(`npm ci${long} && npm run build${long}`)).toBe("npm ci and npm run build");
    expect(
      name(`cd /a/b && git fetch${long}; make all${long} && docker compose up${long} && ls${long}`),
    ).toBe("git fetch, make all and 2 more commands");
    expect(name(`ffmpeg -i in.mp4${long} out.mp4`)).toBe("ffmpeg");
    expect(name(`FOO=1 sudo ./scripts/release.sh${long}`)).toBe("release.sh");
    expect(name(`for f in *.ts; do echo "$f"; cat "$f" | wc -l; done; echo ready and done`)).toBe(
      "a shell script",
    );
    expect(name(`echo "${"never closed ".repeat(8)}`)).toBe("a long command");
    expect(name("")).toBe("a command");
  });

  it("knows a command that only runs tests, and whether its end is the end of the tests", () => {
    const is = (command: string): string => {
      const { tests, endsAsTests } = commandWords(command);
      return tests ? (endsAsTests ? "ends as they do" : "tests") : "no";
    };
    for (const command of [
      "npm test",
      "npm run test:unit -- login",
      "pnpm --filter @a/b test",
      "npx vitest run src/a.test.ts",
      "cd app && CI=1 pytest -q",
      "python3 -m pytest",
      "node --test",
      "cargo test",
      "uv run pytest",
      `npx vitest run ${"packages/cli/src/chat/tui/a.test.ts ".repeat(4)}`,
    ])
      expect(is(command), command).toBe("ends as they do");
    for (const command of [
      "npm test 2>&1 | tail -20",
      "npm test || true",
      "npm test; echo done | cat",
    ])
      expect(is(command), command).not.toBe("ends as they do");
    for (const command of [
      "npm install test",
      "git log",
      "npm run build && npm test",
      "cat test.ts",
      "echo test",
    ])
      expect(is(command), command).toBe("no");
  });
});
