import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openFolder } from "./looking-commands.js";
import { extractionsOf } from "./written-over.js";

let root = "";
const write = (name: string, text = "x\n"): void => {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), text);
};
const git = (...args: string[]): string =>
  execFileSync("git", ["-C", root, "-c", "user.name=n", "-c", "user.email=a@b.c", ...args], {
    encoding: "utf8",
  });
const run = (line: string): string =>
  execFileSync("bash", ["-c", line], { cwd: root, encoding: "utf8" });

/** One tar file from its parts, as `tar` writes it. */
function tar(...files: readonly (readonly [name: string, type?: string, text?: string])[]): Buffer {
  const parts = files.flatMap(([name, type = "0", text = "z\n"]) => {
    const size = type === "0" || type === "L" || type === "x" ? Buffer.byteLength(text) : 0;
    const head = Buffer.alloc(512);
    head.write(name, 0);
    head.write("0000644\0", 100);
    head.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
    head.write("00000000000\0        ", 136);
    head.write(type, 156);
    head.write("ustar\0" + "00", 257);
    const sum = head.reduce((all, byte) => all + byte, 0);
    head.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    const body = Buffer.alloc(Math.ceil(size / 512) * 512);
    if (size > 0) body.write(text);
    return [head, body];
  });
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-over-")));
  git("init", "-q");
  write("same.txt");
  write("changed.txt");
  write(".gitignore", "dist/\n*.sqlite\n.env\n");
  git("add", "-A");
  git("commit", "-qm", "one");
  write("changed.txt", "mine\n");
  write("new.txt", "mine\n");
  write("dist/app.js", "built\n");
  write("dev.sqlite", "rows\n");
  write(".env", "A=1\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Why it is asked about; "nothing" when nothing can be lost, "other" when the line is none of these commands. */
const losesOf = async (
  line: string,
  env: NodeJS.ProcessEnv = {},
  lookMs?: number,
): Promise<string> => {
  const found = await extractionsOf(openFolder(root)!, line, ".", env, lookMs);
  return found === undefined ? "other" : (found.all.find(({ loses }) => loses)?.loses ?? "nothing");
};
const OVER = (files: string): string => `this writes over ${files}, which git cannot give back`;

describe("tar", () => {
  it.each<[string, readonly string[], string]>([
    ["a file as git has it", ["same.txt"], "nothing"],
    ["a file that is not there", ["fresh.txt", "deep/er.txt"], "nothing"],
    ["a file that git ignores", ["dist/app.js"], "nothing"],
    ["a changed file", ["same.txt", "changed.txt"], OVER("changed.txt")],
    ["a file git does not know", ["./new.txt"], OVER("new.txt")],
    ["a protected file, also when it is ignored", [".env"], OVER(".env")],
    ["a database, also when it is ignored", ["dev.sqlite"], OVER("dev.sqlite")],
    [
      "four of them",
      ["changed.txt", "new.txt", ".env", "dev.sqlite"],
      OVER("changed.txt, new.txt, .env and 1 more"),
    ],
  ])("%s", async (_what, names, loses) => {
    writeFileSync(
      path.join(root, "same.tgz"),
      gzipSync(tar(...names.map((name) => [name] as const))),
    );
    writeFileSync(path.join(root, "same.tar"), tar(...names.map((name) => [name] as const)));
    for (const line of [
      "tar xzf same.tgz",
      "tar -xvzf same.tgz",
      "tar --extract --file=same.tar",
      "timeout 5 tar xf same.tar",
    ])
      expect(await losesOf(line), line).toBe(loses);
  });

  it("where it goes to decides", async () => {
    writeFileSync(path.join(root, "a.tar"), tar(["pack/new.txt"], ["pack/changed.txt"]));
    mkdirSync(path.join(root, "empty"));
    for (const line of [
      "tar xf a.tar -C empty",
      "tar -C fresh -xf a.tar",
      "tar xf a.tar",
      "cd empty && tar xf ../a.tar",
    ])
      expect(await losesOf(line), line).toBe("nothing");
    expect(await losesOf("tar xf a.tar --strip-components=1")).toBe(OVER("new.txt, changed.txt"));
    write("sub/pack/new.txt");
    expect(await losesOf("cd sub && tar xf ../a.tar")).toBe(OVER("sub/pack/new.txt"));
    expect(await losesOf("tar xf a.tar -C sub")).toBe(OVER("sub/pack/new.txt"));
  });

  it("reads long names", async () => {
    const long = `${"d/".repeat(60)}new.txt`;
    write(long);
    writeFileSync(path.join(root, "long.tar"), tar(["././@LongLink", "L", `${long}\0`], ["d/cut"]));
    expect(await losesOf("tar xf long.tar")).toBe(OVER(long));
    const record = (text: string): string => {
      let length = text.length + 2;
      while (`${length} ${text}`.length !== length) length += 1;
      return `${length} ${text}`;
    };
    writeFileSync(path.join(root, "pax.tar"), tar(["x", "x", record("path=new.txt\n")], ["other"]));
    expect(await losesOf("tar xf pax.tar")).toBe(OVER("new.txt"));
  });

  it("agrees with what tar itself writes", async () => {
    write("in/new.txt", "theirs\n");
    write("in/deep/a.txt");
    run("tar czf real.tgz -C in . && tar cf real.tar -C in new.txt deep");
    for (const line of ["tar xzf real.tgz", "tar xf real.tar"]) {
      write("new.txt", "mine\n");
      rmSync(path.join(root, "deep"), { recursive: true, force: true });
      expect(await losesOf(line), line).toBe(OVER("new.txt"));
      run(line);
      expect(readFileSync(path.join(root, "new.txt"), "utf8")).toBe("theirs\n");
    }
  });

  it("asks when it cannot see the files, and says why; not for a new or an empty folder", async () => {
    writeFileSync(path.join(root, "a.tar"), tar(["same.txt"]));
    writeFileSync(path.join(root, "up.tar"), tar(["../out.txt"]));
    writeFileSync(path.join(root, "link.tar"), tar(["l", "2"], ["l/new.txt"]));
    writeFileSync(path.join(root, "a:b.tar"), tar(["same.txt"]));
    const alone = Buffer.concat([tar(["same.txt"]).subarray(0, 1536), tar(["new.txt"])]);
    writeFileSync(path.join(root, "alone.tar"), alone);
    writeFileSync(path.join(root, "bad.tar"), "no archive\n");
    for (const [line, why] of [
      ["cat a.tar | tar x", "its files come through a pipe"],
      ["tar xf - < a.tar", "the line has a part that Omega does not read"],
      ["tar xf gone.tar", "gone.tar is not there yet"],
      ["tar xf bad.tar", "its archive is packed in a way that Omega does not read"],
      ["tar xf up.tar", "its archive holds a name that leads elsewhere"],
      ["tar xf link.tar", "its archive is packed in a way that Omega does not read"],
      ["tar xf alone.tar", "its archive is packed in a way that Omega does not read"],
      ["tar xf a:b.tar", "it has an option or a word that Omega does not know here"],
      ["tar xf a.tar -P -C fresh", "it has an option or a word that Omega does not know here"],
      ["cp up.tar a.tar && tar xf a.tar", "a command in front of it can change what it finds"],
      ["export TAR_OPTIONS=-P; tar xf a.tar", "a variable changes what it does"],
      ["tar xf a.tar --to-command=sh", "it has an option or a word that Omega does not know here"],
      ["tar xf a.tar same.txt", "it has an option or a word that Omega does not know here"],
      ["tar xf a.tar -C one -C two", "it has an option or a word that Omega does not know here"],
      ["TAR_OPTIONS=-P tar xf a.tar", "a variable changes what it does"],
      ["time TAR_OPTIONS=-P tar xf a.tar", "a variable changes what it does"],
      ["for f in *.tar; do tar xf $f; done", "the line has a part that Omega does not read"],
    ] as const)
      expect(await losesOf(line), line).toBe(
        `Omega cannot see which files tar writes over: ${why}`,
      );
    expect(await losesOf("tar xf a.tar", { TAR_OPTIONS: "-P" })).toContain(
      "a variable changes what it does",
    );
    expect(await losesOf("cat a.tar | tar x -C fresh")).toBe("nothing");
    expect(await losesOf("cp up.tar b.tar && tar xf b.tar -C fresh")).toBe("nothing");
    expect(await losesOf("mv dist fresh && tar xf a.tar -C fresh")).toContain(
      "a command in front of it",
    );
    expect(await losesOf("mkdir -p fresh; ls; cd fresh && tar xf ../a.tar")).toBe("nothing");
    expect(await losesOf("tar xf gone.tar -C fresh")).toBe("nothing");
  });

  it("counts a file that stands where a folder has to be", async () => {
    writeFileSync(path.join(root, "a.tar"), tar(["new.txt/deep/a.txt"]));
    writeFileSync(path.join(root, "b.tar"), tar(["new.txt/", "5"]));
    for (const line of ["tar xf a.tar", "tar xf b.tar"])
      expect(await losesOf(line), line).toBe(OVER("new.txt"));
  });

  it("asks nothing for what writes over nothing", async () => {
    writeFileSync(path.join(root, "a.tar"), tar(["new.txt"]));
    for (const line of ["tar xkf a.tar", "tar xOf a.tar", "tar xf a.tar --skip-old-files"])
      expect(await losesOf(line), line).toBe("nothing");
    for (const line of ["tar tf a.tar", "tar --list -f a.tar", "tar tf a.tar | head -3"])
      expect(await losesOf(line), line).toBe("nothing");
    for (const line of ["tar czf b.tgz new.txt", "npm run tar", "echo tar", "ls a.tar"])
      expect(await losesOf(line), line).toBe("other");
  });

  it("looks at no archive outside the folder, and at no protected one", async () => {
    const outside = `${root}-out.tar`;
    writeFileSync(outside, tar(["same.txt"]));
    symlinkSync(outside, path.join(root, "l.tar"));
    write("secrets/a.tar");
    for (const line of [`tar xf ${outside}`, "tar xf l.tar", "tar xf secrets/a.tar"])
      expect(await losesOf(line), line).toContain("it cannot read ");
    rmSync(outside);
  });
});

/** The archive with one of its heads changed, and the sum over that head made right again. */
function changed(archive: Buffer, block: number, change: (head: Buffer) => void): Buffer {
  const copy = Buffer.from(archive);
  const head = copy.subarray(block * 512, (block + 1) * 512);
  change(head);
  head.fill(" ", 148, 156);
  const sum = head.reduce((all, byte) => all + byte, 0);
  head.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return copy;
}

describe("an archive that programs read in different ways is not read", () => {
  const plain = tar(["same.txt"]);
  const path2 = "16 path=new.txt\n";
  it.each<[string, Buffer]>([
    ["a size with a sign behind it", changed(plain, 0, (head) => head.write("0000002000x\0", 124))],
    ["a size with an 8", changed(plain, 0, (head) => head.write("00000020008\0", 124))],
    ["a size in another form", changed(plain, 0, (head) => head.writeUInt8(0x80, 124))],
    ["no size", changed(plain, 0, (head) => head.fill(0, 124, 136))],
    ["another sign for its form", changed(plain, 0, (head) => head.write("ustar  1", 257))],
    ["no sign for its form", changed(plain, 0, (head) => head.fill(0, 257, 265))],
    [
      "a folder with a size",
      changed(tar(["d/", "5"], ["a"]), 0, (head) => head.write("00000001000\0", 124)),
    ],
    ["a file named as a folder, with a size", tar(["d/", "0", "text"])],
    ["a size beside the head", tar(["x", "x", "12 size=512\n"], ["same.txt"])],
    [
      "a size for all files",
      changed(tar(["x", "x", "12 size=512\n"], ["same.txt"]), 0, (head) => head.write("g", 156)),
    ],
    ["a link beside a file", changed(plain, 0, (head) => head.write("new.txt", 157))],
    ["another set of letters", tar(["x", "x", "21 hdrcharset=BINARY\n"], ["same.txt"])],
    ["two names of one kind", tar(["x", "x", path2], ["x", "x", "12 mtime=10\n"], ["same.txt"])],
    ["two names of two kinds", tar(["x", "L", "same.txt\0"], ["x", "x", path2], ["same.txt"])],
    ["two names in one block", tar(["x", "x", `${path2}17 path=same.txt\n`], ["same.txt"])],
  ])("%s", async (_what, archive) => {
    writeFileSync(path.join(root, "a.tar"), archive);
    expect(await losesOf("tar xf a.tar")).toContain("packed in a way that Omega does not read");
  });

  it("nor is a name with signs that some leave out, or with parts that some do not count", async () => {
    for (const name of ["same\u0001.txt", "same\t.txt", "same.txt\u007f"]) {
      writeFileSync(path.join(root, "a.tar"), tar([name]));
      expect(await losesOf("tar xf a.tar"), JSON.stringify(name)).toContain(
        "a name that Omega does not read",
      );
    }
    for (const name of ["./pack/same.txt", "pack//same.txt", "pack/./same.txt"]) {
      writeFileSync(path.join(root, "a.tar"), tar([name]));
      expect(await losesOf("tar xf a.tar"), name).toBe("nothing");
      expect(await losesOf("tar xf a.tar --strip-components=1"), name).toContain(
        "a name that Omega does not read",
      );
    }
  });

  it("the usual ones still are", async () => {
    writeFileSync(path.join(root, "a.tar"), tar(["x", "x", "12 mtime=10\n"], ["new.txt"]));
    expect(await losesOf("tar xf a.tar")).toBe(OVER("new.txt"));
    write("in/new.txt", "theirs\n");
    for (const form of ["gnu", "ustar", "pax"]) {
      run(
        `tar --format=${form} -cf ${form}.tar -C in new.txt || tar -cf ${form}.tar -C in new.txt`,
      );
      expect(await losesOf(`tar xf ${form}.tar`), form).toBe(OVER("new.txt"));
    }
    git("add", "same.txt");
    git("archive", "--prefix=pack/", "-o", "git.tar", "HEAD");
    expect(await losesOf("tar xf git.tar --strip-components=1")).toContain("changed.txt");
  });
});

it("does not read a file that is packed and a plain head at once", async () => {
  const both = Buffer.concat([gzipSync(tar(["same.txt"])), Buffer.alloc(512)]);
  both.write("ustar", 257);
  writeFileSync(path.join(root, "a.tar"), both);
  expect(await losesOf("tar xf a.tar")).toContain("packed in a way that Omega does not read");
});

describe("a file that steers Omega or starts by itself", () => {
  it.each([
    "AGENTS.md",
    "package.json",
    ".husky/pre-commit",
    ".git/hooks/pre-commit",
    "node_modules/.bin/x",
    "dist/CLAUDE.md",
  ])("%s is asked about, new or old, whichever program writes it", async (name) => {
    write(`from/${name}`);
    writeFileSync(path.join(root, "a.tar"), tar([name]));
    write("a.diff", `--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+y\n`);
    for (const line of ["rsync -a from/ .", "tar xf a.tar", "patch -p1 < a.diff"])
      expect(await losesOf(line), line).toMatch(/^(?:this writes |Omega cannot see which files )/);
    if (name.includes("/")) return;
    write("a.txt");
    expect(await losesOf(`rsync a.txt ${name}`)).toBe(`this writes ${name}`);
    mkdirSync(path.join(root, "empty"));
    expect(await losesOf(`rsync a.txt empty/${name}`)).toBe(`this writes empty/${name}`);
    expect(await losesOf(`patch ${name} a.diff`)).toBe(`this writes ${name}`);
  });

  it("not in a folder that comes with it", async () => {
    writeFileSync(
      path.join(root, "a.tar"),
      tar(["pack/package.json"], ["pack/AGENTS.md"], ["pack/.github/x.yml"]),
    );
    expect(await losesOf("tar xf a.tar")).toBe("nothing");
    expect(await losesOf("tar xf a.tar -C fresh")).toBe("nothing");
    expect(await losesOf("tar xf a.tar -C .husky")).toBe("this writes .husky");
    mkdirSync(path.join(root, "pack"));
    write("pack/old.txt");
    expect(await losesOf("tar xf a.tar")).toBe("this writes pack/package.json");
  });
});

it("a project of ten thousand files is looked through, and not for longer than the time it has", async () => {
  const names = Array.from({ length: 10_000 }, (_, index) => `src/d${index % 100}/f${index}.js`);
  for (const name of names.slice(0, 300)) write(name);
  writeFileSync(path.join(root, "a.tar"), tar(...names.map((name) => [name, "0", ""] as const)));
  git("add", "src");
  expect(await losesOf("tar xf a.tar", {}, 30_000)).toBe("nothing");
  expect(await losesOf("tar xf a.tar", {}, 0)).toContain("it holds too much to look through");
}, 60_000);

it("counts each file of another repository in the folder, whatever git says about it here", async () => {
  write("vendor/lib/a.txt");
  write("vendor/lib/deep/b.txt");
  execFileSync("git", ["init", "-q", path.join(root, "vendor", "lib")]);
  writeFileSync(path.join(root, "a.tar"), tar(["vendor/lib/a.txt"], ["vendor/lib/deep/b.txt"]));
  expect(await losesOf("tar xf a.tar")).toBe(OVER("vendor/lib/a.txt, vendor/lib/deep/b.txt"));
  write("from/deep/b.txt");
  expect(await losesOf("rsync -a from/ vendor/lib/")).toBe(OVER("vendor/lib/deep/b.txt"));
  // The same where only a file leads to the other repository, as in a submodule.
  rmSync(path.join(root, "vendor", "lib", ".git"), { recursive: true, force: true });
  write("vendor/lib/.git", "gitdir: ../../.git/modules/lib\n");
  expect(await losesOf("tar xf a.tar")).toBe(OVER("vendor/lib/a.txt, vendor/lib/deep/b.txt"));
});

describe("unzip", () => {
  const zip = (name: string, files: Readonly<Record<string, string>>): void => {
    execFileSync("python3", [
      "-c",
      "import sys,json,zipfile\nz=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED)\nfor n,t in json.loads(sys.argv[2]).items(): z.writestr(n,t)\nz.close()",
      path.join(root, name),
      JSON.stringify(files),
    ]);
  };
  it("asks only with -o, and only for what would be lost", async () => {
    zip("a.zip", { "new.txt": "z", "same.txt": "z", "dist/app.js": "z" });
    zip("b.zip", { "same.txt": "z", "fresh/": "", "fresh/a.txt": "z" });
    expect(await losesOf("unzip -o a.zip")).toBe(OVER("new.txt"));
    expect(await losesOf("unzip -oq a.zip")).toBe(OVER("new.txt"));
    expect(await losesOf("unzip -o a")).toContain("a is not there yet");
    for (const line of [
      "unzip -o b.zip",
      "unzip a.zip",
      "unzip -n a.zip",
      "unzip -o a.zip -d fresh",
    ])
      expect(await losesOf(line), line).toBe("nothing");
    expect(await losesOf("unzip -l a.zip")).toBe("nothing");
    expect(await losesOf("unzip -o a.zip new.txt")).toContain("an option or a word");
  });

  it("asks without -o as well when something can answer for the person", async () => {
    zip("a.zip", { "new.txt": "z" });
    expect(await losesOf("echo A | unzip a.zip")).toBe(OVER("new.txt"));
    expect(await losesOf("yes | unzip a.zip")).toContain("a command in front of it can change");
    expect(await losesOf("yes | unzip -n a.zip")).toBe("nothing");
    expect(await losesOf("unzip a.zip <<< A")).toContain("a part that Omega does not read");
  });

  it("does not read a name that unzip writes in another way", async () => {
    for (const name of ["new.txt;1", "new\u0001.txt", "new.txt\t"]) {
      zip("a.zip", { [name]: "z" });
      expect(await losesOf("unzip -o a.zip"), JSON.stringify(name)).toContain(
        "a name that Omega does not read",
      );
    }
  });

  it("does not believe a zip whose two lists differ", async () => {
    zip("a.zip", { "same.txt": "z" });
    const text = readFileSync(path.join(root, "a.zip"));
    text.write("evil", text.indexOf("same.txt"));
    writeFileSync(path.join(root, "a.zip"), text);
    expect(await losesOf("unzip -o a.zip")).toContain("packed in a way");
  });
});

const patchOf = (name: string): string =>
  `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-x\n+--- a/new.txt\n`;
describe("patch", () => {
  it("reads the files that the patch names, from a file, a redirect and the line itself", async () => {
    for (const [name, loses] of [
      ["same.txt", "nothing"],
      ["changed.txt", OVER("changed.txt")],
    ] as const) {
      write("a.diff", patchOf(name));
      for (const line of [
        "patch -p1 < a.diff",
        "patch -p1 -i a.diff",
        `patch -p1 <<'EOF'\n${patchOf(name)}EOF`,
        `patch -p1 <<'EOF' && echo done\n${patchOf(name)}EOF\n`,
        "patch -p1 --dry-run < a.diff && patch -p1 < a.diff",
        `patch ${name} a.diff`,
      ])
        expect(await losesOf(line), line).toBe(loses);
    }
  });

  it("counts what it leaves beside the file, and asks for a form that it does not read", async () => {
    write("a.diff", patchOf("same.txt"));
    write("same.txt.orig");
    expect(await losesOf("patch -p1 < a.diff")).toBe(OVER("same.txt.orig"));
    rmSync(path.join(root, "same.txt.orig"));
    for (const text of [
      `Index: same.txt\n${patchOf("same.txt")}`,
      `${patchOf("same.txt")}1d\n`,
      `new file mode 120000\n${patchOf("same.txt")}`,
      "1c1\n< a\n---\n> b\n",
      "*** a\n--- b\n",
      `rename from a\nrename to b\n${patchOf("same.txt")}`,
      "1d\n.\nw\n",
      `--- a/../o\n+++ b/../o\n@@ -1 +1 @@\n-x\n+y\n`,
    ]) {
      write("b.diff", text);
      expect(await losesOf("patch -p1 < b.diff"), text).toContain("the patch has a ");
    }
    for (const name of ["new.txt (before)", "a//new.txt", "./new.txt"]) {
      write("b.diff", `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-x\n+y\n`);
      expect(await losesOf("patch -p1 < b.diff"), name).toContain(
        "a name that Omega does not read",
      );
    }
    const git = "diff --git a/new.txt b/new.txt\nindex 1..2 100644\n";
    for (const text of [
      `${git}@@ -1 +1 @@\n-x\n+y\n`,
      "+++ b/same.txt\n@@ -1 +1 @@\n-x\n+y\n",
      "--- a/same.txt\n@@ -1 +1 @@\n-x\n+y\n",
      `${git}${patchOf("same.txt")}`,
      `${patchOf("same.txt")}diff --git a/new.txt b/new.txt\ndeleted file mode 100644\n`,
    ]) {
      write("b.diff", text);
      expect(await losesOf("patch -p1 < b.diff"), text).toContain("which files it changes");
    }
    write(
      "b.diff",
      `${git}${patchOf("new.txt")}${patchOf("same.txt").slice(patchOf("same.txt").indexOf("@@"))}`,
    );
    expect(await losesOf("patch -p1 < b.diff")).toBe(OVER("new.txt"));
    write("b.diff", "--- new.txt\t(before)\n+++ new.txt\t(after)\n@@ -1 +1 @@\n-x\n+y\n");
    expect(await losesOf("patch -p0 < b.diff")).toBe(OVER("new.txt"));
    expect(await losesOf("patch -p3 < b.diff")).toContain("a name that Omega does not read");
    for (const line of ["patch -p1 -o out.txt < a.diff", "patch < a.diff"])
      expect(await losesOf(line), line).toContain("an option or a word");
    expect(await losesOf("git diff | patch -p1 -R")).toContain("come through a pipe");
    expect(await losesOf("patch -p1 --dry-run < a.diff")).toBe("nothing");
  });
});

describe("rsync and cpio", () => {
  it("reads the files below the source", async () => {
    write("from/new.txt");
    write("from/deep/a.txt");
    write("to/keep.txt");
    expect(await losesOf("rsync -a from/ to/")).toBe("nothing");
    expect(await losesOf("rsync -av from/ .")).toBe(OVER("new.txt"));
    expect(await losesOf("rsync -a from .")).toBe(OVER("from/new.txt, from/deep/a.txt"));
    expect(await losesOf("rsync -a from to/")).toBe("nothing");
    expect(await losesOf("rsync -a from/new.txt .")).toBe(OVER("new.txt"));
    expect(await losesOf("rsync -an from/ .")).toBe("nothing");
    for (const line of [
      "rsync -a --delete from/ to/",
      "rsync -a from/ host:to/",
      "rsync -aL from/ to/",
      "rsync -a from/ to/ --log-file=new.txt",
      "rsync -a from/ -n to/",
      "rsync -a from/ --dry-run to/",
      "rsync -a from/ to/ -n",
    ])
      expect(await losesOf(line), line).toContain("an option or a word");
  });

  it("is asked about as cp is where nothing is lost, and a dry run is not", async () => {
    write("a.txt");
    write("from/deep/b.txt");
    const makes = async (line: string) =>
      (await extractionsOf(openFolder(root)!, line, ".", {}))?.all.flatMap(
        ({ makes }) => makes ?? [],
      );
    expect(await makes("rsync a.txt b.txt")).toEqual([path.join(root, "b.txt")]);
    expect(await makes("rsync -a from/ to/")).toEqual([path.join(root, "to/deep/b.txt")]);
    expect(await makes("rsync -a --ignore-existing from/ to/")).toEqual([path.join(root, "to")]);
    write("a.diff", patchOf("same.txt"));
    expect((await makes("patch same.txt a.diff"))?.[0]).toBe(path.join(root, "same.txt"));
    for (const line of ["rsync -an from/ to/", "patch -p1 < a.diff", "rsync a.txt new.txt"])
      expect(await makes(line), line).toEqual([]);
  });

  it("takes nothing from outside, and no file with secrets", async () => {
    write("keys/server.key");
    write("to/keep.txt");
    expect(await losesOf("rsync -a keys/ to/")).toContain("it copies a file that holds secrets");
    expect(await losesOf("rsync -a keys/server.key to/")).toContain(
      "it names a file that holds secrets",
    );
    expect(await losesOf("rsync -a ../ to/")).toContain("it leads outside this folder");
  });

  it("does not read what cpio takes out", async () => {
    expect(await losesOf("cpio -idm")).toContain("Omega cannot see which files cpio writes over");
    expect(await losesOf("cpio -it")).toBe("other");
  });
});

describe("the same behind another program, and an archive in the place of a file", () => {
  it.each([
    ["echo a.tar | xargs tar -xf", "xargs"],
    ["ls *.tar | xargs -n1 tar xf", "xargs"],
    ["busybox tar -xf a.tar", "busybox"],
    ["ls *.tar | xargs -I '{}' tar xf '{}'", "xargs"],
    ["ls *.tar | xargs --some-option 3 tar xf", "xargs"],
    ["ls *.tar | xargs -P 2 setsid tar xf", "xargs"],
    ["stdbuf -oL tar -xf a.tar", "stdbuf"],
    ["find . -name a.tar -exec tar -xf '{}' +", "find"],
  ])("%s", async (line, starter) => {
    writeFileSync(path.join(root, "a.tar"), tar(["new.txt"]));
    expect(await losesOf(line)).toContain(`${starter} starts it`);
  });

  it("also where the line has a part that is not read", async () => {
    writeFileSync(path.join(root, "a.tar"), tar(["new.txt"]));
    for (const line of [
      "find . -name a.tar -exec tar -xf {} \\;",
      "for f in *.tar; do busybox tar -xf $f; done",
    ])
      expect(await losesOf(line), line).toContain("a part that Omega does not read");
  });

  it("not where such a program only shows or looks for a name", async () => {
    for (const line of [
      "ls *.tar | xargs -n1 tar tf",
      "find . -name tar",
      "find . -name '*.tar' | xargs ls -la",
      "busybox ls",
      "echo tar | xargs echo",
      "find . -name patch -print",
      "grep -rl tar src | xargs grep patch",
      "find . -name '*.ts' -exec grep -l tar '{}' +",
      "find src -exec grep -c unzip '{}' +",
      "rg -l foo | xargs -n1 sed -n 1,5p patch",
      "cat list | xargs echo tar x",
    ])
      expect(await losesOf(line), line).toBe("other");
  });

  it("tar that prints a file writes none", async () => {
    writeFileSync(path.join(root, "a.tar"), tar(["new.txt"]));
    for (const line of ["tar -xOf a.tar new.txt", "tar -x --to-stdout -f a.tar", "tar xOf a.tar"])
      expect(await losesOf(line), line).toBe("nothing");
  });

  it("an archive is written over a file as cp writes one", async () => {
    for (const line of [
      "tar -cf new.txt same.txt",
      "tar czf changed.txt same.txt",
      "tar --create --file=new.txt same.txt",
      "tar -c -f new.txt same.txt",
      "tar -rf new.txt same.txt",
    ])
      expect(await losesOf(line), line).toMatch(/this writes over (?:new|changed)\.txt/u);
    for (const line of [
      "tar -czf dist.tgz same.txt",
      "tar -czf dist/app.js same.txt",
      "tar -cf same.txt changed.txt",
      "tar -cf - same.txt | wc -c",
    ])
      expect(await losesOf(line), line).toBe("other");
    expect(await losesOf("tar -cf a.tar --remove-files new.txt")).toBe(
      "this deletes the files that go into the archive",
    );
  });
});

describe("what only looks like a look", () => {
  it("patch --dry-run with an option behind it", async () => {
    write("fix.diff", "--- a/same.txt\n+++ b/same.txt\n@@ -1 +1 @@\n-x\n+y\n");
    for (const line of [
      "patch --dry-run -p1 -o new.txt < fix.diff",
      "patch -p1 -o new.txt --dry-run < fix.diff",
      "patch --dry-run --output=new.txt -p1 -i fix.diff",
      "patch --dry-run --out new.txt -p1 -i fix.diff",
      "patch --dry-run -onew.txt -p1 -i fix.diff",
      "patch --dry-run -No new.txt -p1 -i fix.diff",
      "patch -D --dry-run -p1 -i fix.diff",
      "patch --ifdef --dry-run -p1 -i fix.diff",
      "patch -p1 -i fix.diff -- --dry-run",
    ])
      expect(await losesOf(line), line).toContain("an option or a word");
    for (const line of ["patch --dry-run -p1 < fix.diff", "patch -p1 --dry-run -i fix.diff"])
      expect(await losesOf(line), line).toBe("nothing");
  });

  it("what only shows something is no question", async () => {
    write("fix.diff", "--- a/new.txt\n+++ b/new.txt\n@@ -1 +1 @@\n-mine\n+y\n");
    writeFileSync(path.join(root, "a.tar"), tar(["new.txt"]));
    for (const line of [
      "tar --version",
      "tar --help",
      "tar --diff -f a.tar",
      "tar -df a.tar",
      "patch --dry-run --verbose -p1 -i fix.diff",
      "patch --dry-run -p1 -b -i fix.diff",
      "patch --check -p1 -i fix.diff",
      "patch -C -p1 -i fix.diff",
      "patch --help",
      ...[
        "-Np1",
        "-Rp1",
        "--strip=1",
        "-p1 -d out",
        "-p1 --directory=out",
        "-p1 -F3",
        "-p1 --fuzz=3",
      ]
        .concat([
          "-p1 -l",
          "-p1 --ignore-whitespace",
          "-p1 -t",
          "-p1 --batch",
          "-p1 -E",
          "-p1 --posix",
        ])
        .concat(["-p1 --no-backup-if-mismatch", "-p1 -o -", "-p1 -r new.txt", "-p1 -o-"])
        .map((options) => `patch --dry-run ${options} -i fix.diff`),
      "patch --dry-run -Np1 < fix.diff",
      "patch -Np1 --dry-run < fix.diff",
      "rsync --version",
      "rsync --list-only src/",
      "tar --show-defaults",
      "tar --test-label -f a.tar",
    ])
      expect(["nothing", "other"], line).toContain(await losesOf(line));
    // Without the dry run each of them would lose the file.
    expect(await losesOf("patch -p1 --verbose -i fix.diff")).toBe(OVER("new.txt"));
    expect(await losesOf("patch -p1 -b -i fix.diff")).toContain("an option or a word");
    expect(await losesOf("tar -xdf a.tar")).toContain("an option or a word");
  });

  it("a program of the project with the name of one of these", async () => {
    writeFileSync(path.join(root, "a.tar"), tar(["fresh.txt"]));
    for (const line of [
      "./tools/patch --dry-run -p1 -i fix.diff",
      "./tools/rsync -an dist/ out/",
      "tools/tar tf a.tar",
    ])
      expect(await losesOf(line), line).toContain("only has this name");
    for (const line of ["/usr/bin/tar -xf a.tar", "/bin/tar tf a.tar"])
      expect(await losesOf(line), line).toBe("nothing");
  });

  it("tar that starts a program or deletes, also with a short name", async () => {
    for (const line of [
      "tar --checkpoint=1 --checkpoint-action=exec=ls -tf a.tar",
      "tar -cf a.tar --checkpoint-act=exec=ls same.txt",
    ])
      expect(await losesOf(line), line).toBe("this has tar start another program");
    expect(await losesOf("tar -cf a.tar --remove-fil new.txt")).toBe(
      "this deletes the files that go into the archive",
    );
  });
});
