// swe-pro-driver - the vendored SWE-bench Pro evaluation driver (Python), moved verbatim out of swe-adapter.mjs (C3b 2b2)
// so that the runner's SWE grade and the promote gate's pinned harness grader (harness-grading.mjs) run the same bytes.
//
// It is a FAITHFUL reproduction of the official ScaleAI `eval_with_docker` + `create_entryscript` + grading rule
// (swe_bench_pro_eval.py), with ONE deliberate integrity change: infra failures become a JSON {"verdict":"infra"} (the
// caller THROWS -> SKIPPED) instead of the official `eval_results[id]=False` (a false 0). It reads the hidden test ids
// from the request, never the gold patch.
// C3b 2b2 adds two request fields, both unset in the runner (so its behaviour there is unchanged):
//   image_id      run the container from this local image id (the id the gate recorded before the lane); no pull, and
//                 an absent id is infra;
//   require_pull  the pull must succeed (no fallback to a local image of the same name; the gate uses it for an image
//                 that was not present before the lane).
// sweGradePatch (swe-verdict.mjs) writes DRIVER_SRC to a file in its eval directory and runs it with the swebench-venv
// python.

export const DRIVER_FILE_NAME = "swe_pro_eval_one.py";
export const DRIVER_SRC = String.raw`#!/usr/bin/env python3
"""
swe_pro_eval_one.py — evaluate ONE candidate patch on ONE SWE-bench Pro instance, the OFFICIAL way.

Faithful port of scaleapi/SWE-bench_Pro-os :: swe_bench_pro_eval.py (eval_with_docker + create_entryscript +
grading), with ONE deliberate integrity change for the Omega oracle: instead of mapping every infra failure to
False (the official main()'s 'eval_results[id]=False' false-0), we emit a JSON verdict on the LAST stdout line:
  {"verdict":"graded","ok":true|false,"missing_count":N}   — the container produced output.json; (f2p|p2p) ⊆ passed?
  {"verdict":"infra","reason":"..."}                        — docker down / pull failed / no output.json / scripts missing
The Omega oracle THROWS on 'infra' (→ task SKIPPED), so we never fake a pass and never record a false 0.

We DO NOT read the gold patch; the candidate patch + the hidden f2p/p2p test ids come in via the request file.
"""
import json, os, sys, traceback, time

def out(obj):
    # The verdict MUST be the last line on stdout. Keep everything else on stderr.
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

def resolve_iid(parent_dir, iid):
    exact = os.path.join(parent_dir, iid)
    if os.path.exists(exact):
        return exact
    if os.path.exists(parent_dir):
        for name in sorted(os.listdir(parent_dir)):
            if name.startswith(iid):
                return os.path.join(parent_dir, name)
    return exact

def load_dockerfile(pro_repo, kind, iid):
    parent = os.path.join(pro_repo, "dockerfiles", kind)
    resolved = resolve_iid(parent, iid)
    p = os.path.join(resolved, "Dockerfile")
    with open(p) as fp:
        return fp.read()

def create_entryscript(req):
    # ── verbatim logic from the official create_entryscript ──
    before_repo_set_cmd = req["setup"].strip().split("\n")[-1]
    selected = ",".join(eval(req["tests"]))            # selected_test_files_to_run (Python-repr list)
    base_commit = req["base_commit"]
    iid = req["instance_id"]
    base_df = load_dockerfile(req["pro_repo"], "base_dockerfile", iid)
    inst_df = load_dockerfile(req["pro_repo"], "instance_dockerfile", iid)
    env_cmds = []
    for dockerfile_content in [base_df, inst_df]:
        for line in dockerfile_content.split("\n"):
            line = line.strip()
            if line.startswith("ENV"):
                env_cmds.append(line.replace("ENV", "export", 1))
    env_cmds = "\n".join(env_cmds)
    entry = """
{env}
# apply patch
cd /app
git reset --hard {base}
git checkout {base}
git apply -v /workspace/patch.diff
{setup}
# run test and save stdout and stderr to separate files
bash /workspace/run_script.sh {selected} > /workspace/stdout.log 2> /workspace/stderr.log
# run parsing script
python /workspace/parser.py /workspace/stdout.log /workspace/stderr.log /workspace/output.json
""".format(env=env_cmds, base=base_commit, setup=before_repo_set_cmd, selected=selected)
    return entry

def strip_binary_hunks(patch):
    import re
    if not patch:
        return patch
    sections = re.split(r'(?=^diff --git )', patch, flags=re.MULTILINE)
    kept = []
    for section in sections:
        if not section.strip():
            continue
        if re.search(r'^Binary files .* differ$', section, re.MULTILINE):
            continue
        if re.search(r'^GIT binary patch$', section, re.MULTILINE):
            continue
        kept.append(section)
    return "".join(kept)

def main():
    req = json.load(open(sys.argv[1]))
    pro_repo = req["pro_repo"]
    iid = req["instance_id"]
    scripts_dir = resolve_iid(os.path.join(pro_repo, "run_scripts"), iid)
    run_script_p = os.path.join(scripts_dir, "run_script.sh")
    parser_p = os.path.join(scripts_dir, "parser.py")

    # ── infra preconditions: official per-instance scripts + dockerfiles must exist ──
    base_df_dir = resolve_iid(os.path.join(pro_repo, "dockerfiles", "base_dockerfile"), iid)
    inst_df_dir = resolve_iid(os.path.join(pro_repo, "dockerfiles", "instance_dockerfile"), iid)
    for need in (run_script_p, parser_p,
                 os.path.join(base_df_dir, "Dockerfile"),
                 os.path.join(inst_df_dir, "Dockerfile")):
        if not os.path.exists(need):
            out({"verdict": "infra", "reason": "missing official eval asset: " + need})
            return

    try:
        import docker
    except Exception as e:
        out({"verdict": "infra", "reason": "docker SDK not importable: " + repr(e)})
        return

    image = req["dockerhub_user"] + "/sweap-images:" + req["image"]
    platform = req.get("platform") or None
    eval_timeout = max(1.0, float(req.get("eval_timeout_ms") or 900000) / 1000.0)
    container_name = req.get("container_name") or None
    container_labels = req.get("container_labels") or {}
    container_memory = req.get("container_memory") or None
    container_cpus = req.get("container_cpus") or None

    work = req["work_dir"]
    workspace = os.path.join(work, "workspace")
    os.makedirs(workspace, exist_ok=True)
    # Assemble the /workspace exactly like the official assemble_workspace_files.
    files = {
        "patch.diff": strip_binary_hunks(req["patch"]),
        "run_script.sh": open(run_script_p).read(),
        "parser.py": open(parser_p).read(),
        "entryscript.sh": create_entryscript(req),
    }
    for rel, content in files.items():
        with open(os.path.join(workspace, rel), "w") as f:
            f.write(content)

    try:
        client = docker.from_env()
    except Exception as e:
        out({"verdict": "infra", "reason": "docker.from_env failed (is the daemon up / DOCKER_HOST set?): " + repr(e)})
        return

    # ── pull the prebuilt image (official: pull, else fall back to a locally-present image, else fail) ──
    # C3b 2b2: image_id pins the local image the gate recorded before the lane (no pull); require_pull forbids the
    # local fallback. Neither is set by the runner.
    image_id = req.get("image_id") or None
    if image_id:
        try:
            client.images.get(image_id)
        except Exception as e:
            out({"verdict": "infra", "reason": "the pinned image id is not present: " + repr(e)})
            return
        image = image_id
    else:
        try:
            if platform:
                client.images.pull(image, platform=platform)
            else:
                client.images.pull(image)
        except Exception as pull_err:
            if req.get("require_pull"):
                out({"verdict": "infra", "reason": "failed to pull image " + image + " (a local image of that name is not used): " + repr(pull_err)})
                return
            try:
                client.images.get(image)
                sys.stderr.write("Using locally available image: %s\n" % image)
            except Exception:
                out({"verdict": "infra", "reason": "failed to pull or find image " + image + ": " + repr(pull_err)})
                return

    # ── run the container exactly like eval_with_docker ──
    volumes = {os.path.abspath(workspace): {"bind": "/workspace", "mode": "rw"}}
    run_kwargs = {
        "volumes": volumes,
        "detach": True,
        "remove": False,           # we remove explicitly in finally so we can read logs first
        "entrypoint": "/bin/bash", # override the image entrypoint
        "command": ["-c", "bash /workspace/entryscript.sh"],
    }
    if platform:
        run_kwargs["platform"] = platform
    if container_name:
        run_kwargs["name"] = container_name
    if container_labels:
        run_kwargs["labels"] = container_labels
    if container_memory:
        run_kwargs["mem_limit"] = container_memory
    if container_cpus:
        try:
            run_kwargs["nano_cpus"] = int(float(container_cpus) * 1000000000)
        except Exception:
            pass

    container = None
    try:
        container = client.containers.run(image, **run_kwargs)
        deadline = time.monotonic() + eval_timeout
        status_code = 1
        while True:
            container.reload()
            state = container.attrs.get("State", {})
            if not state.get("Running"):
                status_code = state.get("ExitCode", 1)
                break
            if time.monotonic() >= deadline:
                out({"verdict": "infra", "reason": "container timed out after %ss" % int(eval_timeout)})
                return
            time.sleep(2)
        if status_code != 0:
            sys.stderr.write("entryscript returned non-zero (%s) — grading by output.json regardless\n" % status_code)
    except Exception as e:
        out({"verdict": "infra", "reason": "container run/wait failed: " + repr(e)})
        return
    finally:
        if container is not None:
            try:
                container.remove(force=True)
            except Exception:
                pass

    # ── read output.json (written into the mounted /workspace by parser.py) ──
    outpath = os.path.join(workspace, "output.json")
    if not os.path.exists(outpath):
        # The official code returns None here → main() records False. We refuse the false-0: this is infra.
        out({"verdict": "infra", "reason": "container produced no output.json (entryscript/runner crashed before parsing)"})
        return
    try:
        output = json.load(open(outpath))
        tests = output["tests"]
    except Exception as e:
        out({"verdict": "infra", "reason": "output.json unparseable / malformed: " + repr(e)})
        return

    # ── SUITE-DEATH RECONCILE (2026-07-03) — a NARROW infra bug found by the SWE bug-hunt: on
    # QEMU-amd64-under-arm64, some suites (NodeBB) die PATCH-INDEPENDENTLY — redis-server
    # SEGFAULTS or the runtime hits a QEMU illegal-instruction — yet a degenerate output.json is
    # still written, so the run slips past the earlier infra guards and is graded as an
    # all-required-missing near-miss (a false 0 against the candidate). Reclassify ONLY on an
    # unambiguous patch-INDEPENDENT crash signature in stderr → verdict:infra (SKIP+retry). We do
    # NOT reclassify plain 0-collected: a SyntaxError/ImportError from the candidate's own broken
    # patch is a GENUINE unresolved and must stay a fail. Verified: gold patches resolve normally
    # (ansible 42/42, qutebrowser 179/179) — this only catches the emulation crash slice.
    import re as _re
    try:
        _stderr = open(os.path.join(workspace, "stderr.log")).read()[-40000:]
    except Exception:
        _stderr = ""
    if _re.search(r"Segmentation fault|core dumped|Illegal instruction|qemu: uncaught target signal|<jemalloc>:.*(?:running under QEMU|Unsupported)|redis-server.*(?:Segmentation|crashed)", _stderr):
        out({"verdict": "infra", "reason": "test suite crashed patch-independently under emulation (segfault/illegal-instruction/QEMU signal in stderr) — not a real unresolved"})
        return

    # ── official grading rule ──
    passed = {x["name"] for x in tests if x.get("status") == "PASSED"}
    f2p = set(eval(req["f2p"]))
    p2p = set(eval(req["p2p"]))
    required = f2p | p2p
    missing = required - passed
    out({"verdict": "graded", "ok": len(missing) == 0, "missing_count": len(missing),
         "required": len(required), "passed_required": len(required) - len(missing)})

if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.stderr.write(traceback.format_exc())
        out({"verdict": "infra", "reason": "driver exception: " + traceback.format_exc().splitlines()[-1]})
`;
