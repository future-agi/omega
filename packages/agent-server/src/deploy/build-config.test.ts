import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dockerfileLineProblem, namesSecret, parseBuildConfig, readBuildConfig } from "./build-config.js";

describe("omega.studio.json build", () => {
  it("takes a Node major, Debian packages and extra lines", () => {
    expect(parseBuildConfig({ node: 24, systemPackages: ["ffmpeg", "libvips42=8.14.1-3"], dockerfileLines: ["RUN ffmpeg -version", "ENV TZ=UTC"] }))
      .toEqual({ config: { node: 24, systemPackages: ["ffmpeg", "libvips42=8.14.1-3"], dockerfileLines: ["RUN ffmpeg -version", "ENV TZ=UTC"] }, problems: [] });
    expect(parseBuildConfig({ node: "22" }).config.node).toBe(22);
    expect(parseBuildConfig({})).toEqual({ config: { systemPackages: [], dockerfileLines: [] }, problems: [] });
  });

  it.each(["debian", "wolfi"])("accepts build.imageDistro %s", (imageDistro) => {
    expect(parseBuildConfig({ imageDistro })).toEqual({
      config: { systemPackages: [], dockerfileLines: [], imageDistro }, problems: []
    });
  });

  it.each(["alpine", "Wolfi", " wolfi ", 22, null, false, {}, []])("refuses an invalid build.imageDistro %j", (imageDistro) => {
    expect(parseBuildConfig({ imageDistro }).problems).toEqual([
      'omega.studio.json build.imageDistro must be "debian" or "wolfi".'
    ]);
  });

  it("accepts wolfi systemPackages, including pinned apk packages", () => {
    const systemPackages = ["jq", "curl=8.10.1-r0"];
    expect(parseBuildConfig({ imageDistro: "wolfi", systemPackages })).toEqual({
      config: { imageDistro: "wolfi", systemPackages, dockerfileLines: [] }, problems: []
    });
    expect(parseBuildConfig({ imageDistro: "wolfi", systemPackages: ["python3"] }).problems).toEqual([]);
    expect(parseBuildConfig({ imageDistro: "wolfi", systemPackages: [] }).problems).toEqual([]);
  });

  it.each(["a", "pkg_name", "pkg+name.sub-name=1.A+2_3~4-r0"])("accepts apk-specific package syntax %s", (name) => {
    expect(parseBuildConfig({ imageDistro: "wolfi", systemPackages: [name] }).problems).toEqual([]);
  });

  it.each(["Bad Name", "JQ", "-jq", "jq;id", "jq=", "jq=1:2", "jq>=1", "jq\ncurl", "jq=1/2"])("refuses invalid apk package %j with apk guidance", (name) => {
    expect(parseBuildConfig({ imageDistro: "wolfi", systemPackages: [name] }).problems).toEqual([
      `omega.studio.json build.systemPackages[0] is not an apk package name (${name.length} chars; for example jq or jq=1.7.1-r0).`
    ]);
  });

  it.each([undefined, "debian"])("preserves Debian validation and messages for distro %s", (imageDistro) => {
    for (const name of ["a", "pkg_name", "jq=1_2"]) {
      expect(parseBuildConfig({ imageDistro, systemPackages: [name] }).problems).toEqual([
        `omega.studio.json build.systemPackages[0] is not a Debian package name (${name.length} chars; for example ffmpeg or libvips42=8.14.1-3).`
      ]);
    }
    expect(parseBuildConfig({ imageDistro, systemPackages: ["jq=1:2"] }).problems).toEqual([]);
  });

  it("keeps Debian systemPackages unchanged with an explicit or absent imageDistro", () => {
    const build = { systemPackages: ["python3", "libvips42=8.14.1-3"] };
    const implicit = parseBuildConfig(build);
    expect(implicit.problems).toEqual([]);
    expect(parseBuildConfig({ ...build, imageDistro: "debian" })).toEqual({
      config: { ...implicit.config, imageDistro: "debian" }, problems: []
    });
  });

  it("reports every problem at once, naming the field", () => {
    const { problems } = parseBuildConfig({ node: 18, systemPackages: ["Bad Name", "jq", "jq"], dockerfileLines: "RUN x", cache: true });
    expect(problems).toEqual([
      "omega.studio.json build has unknown field cache (it takes node, systemPackages, dockerfileLines, command, install, imageDistro).",
      "omega.studio.json build.node is 18; a deployment runs Node 22 or 24 (Omega needs Node 22.18 or later).",
      "omega.studio.json build.systemPackages[0] is not a Debian package name (8 chars; for example ffmpeg or libvips42=8.14.1-3).",
      "omega.studio.json build.systemPackages lists jq twice.",
      "omega.studio.json build.dockerfileLines must be a list of non-empty strings."
    ]);
    expect(parseBuildConfig(["RUN x"]).problems).toEqual(["omega.studio.json build must be an object."]);
  });

  it("keeps build.command as exec argv without trimming or shell expansion", () => {
    const command = ["npm", "run", "build", "--", " spaced argument ", "$HOME", "*.ts", "&&"];
    expect(parseBuildConfig({ command }))
      .toEqual({ config: { systemPackages: [], dockerfileLines: [], command }, problems: [] });
  });

  it("accepts build.command at the argument count and length boundaries", () => {
    for (const command of [["x"], ["x".repeat(4096), ...Array.from({ length: 63 }, () => "x")]]) {
      expect(parseBuildConfig({ command }))
        .toEqual({ config: { systemPackages: [], dockerfileLines: [], command }, problems: [] });
    }
  });

  it.each([
    { label: "an empty array", command: [], problem: " has 0 items; it must have 1 to 64." },
    { label: "a string", command: "npm run build", problem: " must be a list of strings." },
    { label: "null", command: null, problem: " must be a list of strings." },
    { label: "an object", command: {}, problem: " must be a list of strings." },
    { label: "a non-string element", command: ["npm", 1], problem: " must be a list of strings." },
    { label: "65 arguments", command: Array.from({ length: 65 }, () => "x"), problem: " has 65 items; it must have 1 to 64." },
    { label: "an empty executable", command: [""], problem: "[0] must be 1 to 4096 characters without NUL or newlines." },
    { label: "an empty argument", command: ["npm", ""], problem: "[1] must be 1 to 4096 characters without NUL or newlines." },
    { label: "an oversized argument", command: ["npm", "x".repeat(4097)], problem: "[1] must be 1 to 4096 characters without NUL or newlines." },
    { label: "NUL", command: ["npm", "build\0suffix"], problem: "[1] must be 1 to 4096 characters without NUL or newlines." },
    { label: "a newline", command: ["npm", "build\nsuffix"], problem: "[1] must be 1 to 4096 characters without NUL or newlines." },
    { label: "a carriage return", command: ["npm", "build\rsuffix"], problem: "[1] must be 1 to 4096 characters without NUL or newlines." },
    { label: "an option as the executable", command: ["--version"], problem: '[0] may not start with "-".' }
  ])("refuses build.command with $label", ({ command, problem }) => {
    expect(parseBuildConfig({ command }).problems).toEqual([`omega.studio.json build.command${problem}`]);
  });

  it("refuses a secret-shaped build.command argument with deploy-time secret guidance", () => {
    const argument = `--key=sk-${"a".repeat(24)}`;
    expect(parseBuildConfig({ command: ["npm", "run", "build", argument] }).problems).toEqual([
      "omega.studio.json build.command[3]: it holds what looks like an API key (sk-...). An image layer is readable by anyone who can pull the image; pass secrets at deploy time with --secret NAME."
    ]);
  });

  it("keeps build.install as exec argv without trimming or shell expansion", () => {
    const install = ["npm", "install", "--", " spaced argument ", "$HOME", "*.tgz", "&&"];
    expect(parseBuildConfig({ install }))
      .toEqual({ config: { systemPackages: [], dockerfileLines: [], install }, problems: [] });
  });

  it("accepts build.install at the argument count and length boundaries", () => {
    for (const install of [["x"], ["x".repeat(4096), ...Array.from({ length: 63 }, () => "x")]]) {
      expect(parseBuildConfig({ install }))
        .toEqual({ config: { systemPackages: [], dockerfileLines: [], install }, problems: [] });
    }
  });

  it.each([
    { label: "an empty array", install: [], problem: " has 0 items; it must have 1 to 64." },
    { label: "a string", install: "npm install", problem: " must be a list of strings." },
    { label: "null", install: null, problem: " must be a list of strings." },
    { label: "an object", install: {}, problem: " must be a list of strings." },
    { label: "a non-string element", install: ["npm", 1], problem: " must be a list of strings." },
    { label: "65 arguments", install: Array.from({ length: 65 }, () => "x"), problem: " has 65 items; it must have 1 to 64." },
    { label: "an empty executable", install: [""], problem: "[0] must be 1 to 4096 characters without NUL or newlines." },
    { label: "an empty argument", install: ["npm", ""], problem: "[1] must be 1 to 4096 characters without NUL or newlines." },
    { label: "an oversized argument", install: ["npm", "x".repeat(4097)], problem: "[1] must be 1 to 4096 characters without NUL or newlines." },
    { label: "NUL", install: ["npm", "install\0suffix"], problem: "[1] must be 1 to 4096 characters without NUL or newlines." },
    { label: "a newline", install: ["npm", "install\nsuffix"], problem: "[1] must be 1 to 4096 characters without NUL or newlines." },
    { label: "a carriage return", install: ["npm", "install\rsuffix"], problem: "[1] must be 1 to 4096 characters without NUL or newlines." },
    { label: "an option as the executable", install: ["--version"], problem: '[0] may not start with "-".' }
  ])("refuses build.install with $label", ({ install, problem }) => {
    expect(parseBuildConfig({ install }).problems).toEqual([`omega.studio.json build.install${problem}`]);
  });

  it("refuses a secret-shaped build.install argument with deploy-time secret guidance", () => {
    const argument = `--key=sk-${"a".repeat(24)}`;
    expect(parseBuildConfig({ install: ["npm", "install", argument] }).problems).toEqual([
      "omega.studio.json build.install[2]: it holds what looks like an API key (sk-...). An image layer is readable by anyone who can pull the image; pass secrets at deploy time with --secret NAME."
    ]);
  });

  it("refuses a line that starts another image or changes how omega serve starts", () => {
    expect(dockerfileLineProblem("FROM python:3.12")).toContain("FROM would start another image");
    expect(dockerfileLineProblem("from python:3.12 AS py")).toContain("FROM would start another image");
    for (const line of ["ENTRYPOINT [\"sh\"]", "CMD [\"x\"]", "USER root", "HEALTHCHECK NONE", "SHELL [\"bash\", \"-c\"]", "ONBUILD RUN x", "VOLUME /x", "STOPSIGNAL SIGKILL"]) {
      expect(dockerfileLineProblem(line), line).toMatch(/would change how the image starts or runs `omega serve`; a line may use RUN, ENV, ARG, LABEL, WORKDIR, ADD, COPY, EXPOSE\.$/);
    }
    expect(dockerfileLineProblem("RUN apt-get update && \\")).toContain("may not end with a backslash");
    expect(dockerfileLineProblem("RUN a\nFROM b")).toContain("one instruction on one line");
    expect(dockerfileLineProblem("COPY ./src /srv/src")).toContain("COPY may only copy from another image");
    expect(dockerfileLineProblem("COPY --from=ghcr.io/astral-sh/uv:0.5 /uv /bin/uv")).toBeUndefined();
    expect(dockerfileLineProblem("COPY --chmod=755 --from=ghcr.io/astral-sh/uv:0.5 /uv /bin/uv")).toBeUndefined();
    expect(dockerfileLineProblem("RUN pip install --no-cache-dir numpy==2.1.0")).toBeUndefined();
    // ADD is held to what COPY is: nothing from the build context, only a URL or a git repository.
    for (const line of ["ADD . /x", "ADD --chown=node ./src /srv/src", 'ADD ["./a", "/b"]', "add ./x.tgz /x", "ADD https://example.com/x.tgz ./local /x"]) {
      expect(dockerfileLineProblem(line), line).toBe("ADD may only fetch a URL or a git repository (ADD https://... /dest): the project's files reach the image in its bundle.");
    }
    expect(dockerfileLineProblem("ADD --checksum=sha256:24454f830cdb571e2c4ad15481119c43b3cafd48dd869a9b2945d1036d1dc68d https://example.com/x.tgz /x")).toBeUndefined();
    expect(dockerfileLineProblem("ADD git@github.com:a/b.git /x")).toBeUndefined();
  });

  it("refuses a heredoc, which would swallow the instructions the deploy writes after the line", () => {
    // The verifier's bypass: the body ran to the generator's own `USER node`, so the npm stage and USER were lost.
    for (const line of ['RUN cat <<"USER node" > /tmp/x', "RUN cat <<EOF > /tmp/x", "RUN <<-EOF", "COPY <<'EOF' /tmp/x", "ADD <<EOF /x", "run bash <<END"]) {
      expect(dockerfileLineProblem(line), line).toBe("a line may not use a heredoc (<<): its body would take in the instructions the deploy writes after it. Join the commands into one RUN with &&.");
    }
    expect(parseBuildConfig({ dockerfileLines: ['RUN cat <<"USER node" > /tmp/x'] }).problems).toEqual([
      "omega.studio.json build.dockerfileLines[0]: a line may not use a heredoc (<<): its body would take in the instructions the deploy writes after it. Join the commands into one RUN with &&."
    ]);
    expect(dockerfileLineProblem("RUN printf 'a\\nb' > /tmp/x && cat /tmp/x")).toBeUndefined();
  });

  it("refuses secret values, by name and by shape, and the names the deployment sets itself", () => {
    expect(dockerfileLineProblem("ENV OPENAI_API_KEY=abc")).toContain("pass it at deploy time with --secret OPENAI_API_KEY");
    expect(dockerfileLineProblem("ARG HF_TOKEN=abc")).toContain("--secret HF_TOKEN");
    expect(dockerfileLineProblem("ENV DB_PASSWORD secret-value")).toContain("--secret DB_PASSWORD");
    expect(dockerfileLineProblem('LABEL client_secret="x"')).toContain("--secret client_secret");
    expect(dockerfileLineProblem("RUN curl -H 'Authorization: Bearer sk-proj-abcdefghijklmnopqrstuvwxyz0123' https://x")).toContain("looks like an API key");
    expect(dockerfileLineProblem("RUN git clone https://user:hunter2@example.org/repo.git")).toContain("a URL with a password in it");
    expect(dockerfileLineProblem("ENV AWS=AKIAABCDEFGHIJKLMNOP")).toContain("an AWS access key id");
    expect(dockerfileLineProblem("ENV OMEGA_SERVE_TOKEN=x")).toContain("is set by the deployment itself");
    // PROXY-DEPLOY-ENV-NAMES-REFUSED: the platform's proxy names, in any case, and the host-configuration names are never an image setting.
    for (const name of ["HTTPS_PROXY", "https_proxy", "Https_Proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "ALL_PROXY", "all_proxy",
      "OMEGA_BRIDGE_CHILD_UID", "OMEGA_BRIDGE_POSTGRES_ADMIN_URI_PATH", "OMEGA_BRIDGE_PLATFORM_PROVISIONED", "OMEGA_LAYOUT_H_CHILD_IDENTITY"]) {
      expect(dockerfileLineProblem(`ENV ${name}=http://x.internal:1`) ?? "no problem", name).toContain(`${name} is set by the deployment itself`);
      expect(dockerfileLineProblem(`ENV ${name} value`) ?? "no problem", name).toContain(`${name} is set by the deployment itself`);
    }
    expect(dockerfileLineProblem("ENV PROXY_NOTE=1")).toBeUndefined();
    // An empty value declares a build argument without baking one in; a name that only contains TOKEN is not a secret.
    expect(dockerfileLineProblem("ARG HF_TOKEN")).toBeUndefined();
    expect(dockerfileLineProblem("ENV TOKENIZERS_PARALLELISM=false")).toBeUndefined();
    expect(dockerfileLineProblem('LABEL org.opencontainers.image.authors="Future AGI"')).toBeUndefined();
    expect(namesSecret("OPENAI_API_KEY")).toBe(true);
    expect(namesSecret("MONKEY")).toBe(false);
    // PASS is a secret part (PG_PASS, SMTP_PASS); a bare ..._KEY is not (CACHE_KEY), so the name check is best-effort.
    expect(dockerfileLineProblem("ENV PG_PASS=hunter2")).toContain("--secret PG_PASS");
    expect(namesSecret("BYPASS_CACHE")).toBe(false);
    expect(dockerfileLineProblem("ENV CACHE_KEY=v2")).toBeUndefined();
  });

  it("reads an ENV line the way Docker does: the old form keeps every = in its value, and a name that is not plain is refused", () => {
    const reserved = (line: string): string => dockerfileLineProblem(line) ?? "no problem";
    // The old `ENV NAME value` form: the first word has no =, so the rest of the line is the value, = included.
    expect(reserved("ENV HTTPS_PROXY http://x?a=b")).toContain("HTTPS_PROXY is set by the deployment itself");
    expect(reserved("ENV OMEGA_BRIDGE_TOKEN a=b")).toContain("OMEGA_BRIDGE_TOKEN is set by the deployment itself");
    expect(reserved("ENV https_proxy http://x?a=b&c=d")).toContain("https_proxy is set by the deployment itself");
    // A name with a quote, a backslash, a $ expansion, a dot or a dash is not an environment variable name.
    for (const line of ['ENV "HTTPS_PROXY"=http://x', "ENV 'HTTPS_PROXY'=http://x", "ENV HTTPS\\_PROXY=http://x", "ENV ${P}ROXY=http://x", "ENV $NAME=x", "ENV A.B=1", "ENV A-B=1", 'ENV "HTTPS_PROXY" http://x']) {
      expect(reserved(line), line).toContain("is not an environment variable name");
    }
    // Ordinary old-form and = form lines still pass.
    for (const line of ["ENV TZ UTC", "ENV GREETING hello world a=b", "ENV TZ=UTC", 'ENV A=1 B="x y" C=\'z\'', "ENV URL=http://x?a=b", "ARG HF_TOKEN", "ARG MODE=fast", 'LABEL org.opencontainers.image.authors="Future AGI"', "LABEL version 1.0"]) {
      expect(reserved(line), line).toBe("no problem");
    }
    // A secret name in the old form with an = in its value is still refused as a secret.
    expect(reserved("ENV DB_PASSWORD a=b")).toContain("--secret DB_PASSWORD");
  });

  it("reads the key from omega.studio.json, and nothing when the project has none", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-build-config-"));
    try {
      expect(readBuildConfig(root)).toMatchObject({ present: false, problems: [] });
      await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [] }));
      expect(readBuildConfig(root)).toMatchObject({ present: false });
      await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], build: { systemPackages: ["jq"] } }));
      expect(readBuildConfig(root)).toEqual({ config: { systemPackages: ["jq"], dockerfileLines: [] }, problems: [], present: true });
      const command = ["npm", "run", "build"];
      await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], build: { command } }));
      expect(readBuildConfig(root)).toEqual({ config: { systemPackages: [], dockerfileLines: [], command }, problems: [], present: true });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe("omega.studio.json build: long command items", () => {
  it("checks 64 install items of 4,096 scheme characters in linear time", () => {
    const install = Array.from({ length: 64 }, () => "a".repeat(4096));
    const begun = performance.now();
    parseBuildConfig({ install });
    expect(performance.now() - begun).toBeLessThan(250);
  });

  it("refuses an install item over the length bound without scanning it", () => {
    const install = Array.from({ length: 64 }, () => "a".repeat(8192));
    const begun = performance.now();
    const { problems } = parseBuildConfig({ install });
    expect(performance.now() - begun).toBeLessThan(250);
    expect(problems.some((problem) => problem.includes("must be 1 to 4096 characters"))).toBe(true);
    expect(problems.some((problem) => problem.includes("a URL with a password in it"))).toBe(false);
  });

  it("still refuses a URL with a long user or a long password in it", () => {
    const longUser = `https://${"u".repeat(129)}:secret@example.org/x`;
    const longPassword = `https://user:${"p".repeat(1024)}@example.org/x`;
    const longScheme = `${"a".repeat(40)}://user:secret@example.org/x`;
    for (const item of [longUser, longPassword, longScheme]) {
      const { problems } = parseBuildConfig({ install: ["npm", item] });
      expect(problems.some((problem) => problem.includes("a URL with a password in it")), item.slice(0, 20)).toBe(true);
    }
  });
});
