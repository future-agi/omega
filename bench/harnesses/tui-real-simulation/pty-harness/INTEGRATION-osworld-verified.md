# INTEGRATION — osworld-verified

Family: `osworld-verified` — GUI-desktop control (OSWorld-Verified, the 2025-07-28 verified
revision of the 369-example OSWorld benchmark, maintained in the official `xlang-ai/OSWorld`
repo; there is no separate verified repo).

## Honest status

- **Grading is deterministic and fully adapted.** Every task ships an official evaluator config
  (`evaluator.func` metric(s) × `evaluator.result` state getters × `evaluator.expected` reference
  getters, `conj` and/or, plus `postconfig` setup). `evaluateOsworldStateCheck` in
  `osworld-verified-evaluator.mjs` mirrors `DesktopEnv.evaluate()` from the pinned checkout
  bit-for-bit, and `officialMetricBridge` executes the OFFICIAL Python metric functions from the
  pinned source, unmodified.
- **The interface is the gap.** Tasks are performed on a full Ubuntu GUI desktop driven by
  computer-use mouse/keyboard. That interface is not wired into the PTY/TUI harness and cannot be
  provisioned in this environment, so **all 369 records are `runnable:false`** with reason:
  `needs GUI-desktop VM + computer-use interface (not yet wired into TUI harness)`.
- 27 of 369 tasks are official **infeasible** tasks: the expected behaviour is an explicit `FAIL`
  answer. The instruction text does not reveal infeasibility (leaking it would hand the agent the
  answer); the flag lives operator-side in `osworld.infeasible`.

## Retained files

| File | Role |
|---|---|
| `pty-harness/osworld-verified-corpus.mjs` | `buildOsworldTasks()` → 369 normalized records from the pinned checkout |
| `pty-harness/osworld-verified-evaluator.mjs` | official state-check reduction + official Python metric bridge + synthetic provider |
| `pty-harness/osworld-verified-corpus.test.mjs`, `pty-harness/osworld-verified-evaluator.test.mjs` | 23 tests (node --test), all passing |
| `pty-harness/source-locks/osworld-verified.lock.json` | repo/commit pin + test_all.json sha256 + per-file manifest sha256 |
| checkout: `research/repos/osworld` | `xlang-ai/OSWorld` @ `7a17d3abc86d524420ea4ec96752f84d245fea74` |
| venv: `~/.cache/omega/tui-real-simulation/osworld-metrics-venv` | python for the official metric bridge (general.py coverage) |

Record shape highlights: `id: osworld-verified-<task_id>`, `family: "osworld-verified"`,
`category: "gui-desktop"`, `runnable: false` + `runnableReason`, `turns` = GUI framing +
verbatim official instruction (never evaluator material), `osworld.evaluator` = complete official
evaluator config (operator-side, `oracle.redacted: true`), `publicMaterialSha256` excludes the
evaluator, `osworld.officialTaskSha256` is the full-file drift lock.

## 1) build-corpus-10k.mjs — import + call to add

```js
import { buildOsworldTasks } from "./pty-harness/osworld-verified-corpus.mjs";
// ... alongside the other family builders:
const osworldTasks = await buildOsworldTasks();  // 369 records, all runnable:false
allTasks.push(...osworldTasks);
```

No network needed: the builder reads the pinned local checkout (`research/repos/osworld`,
override with `TUI_SIM_OSWORLD_ROOT`) and fails loud on any sha256 drift against
`source-locks/osworld-verified.lock.json`.

## 2) batch-drive.mjs — oracle-chain branch + provisioning to add

Mirror the existing chain (`scoreWebArenaShoppingOracle` → `scoreTau2TelecomFixture` →
`evaluateSWEbenchEnvironment` → `evaluateTerminalBenchTask`):

```js
import {
  evaluateOsworldStateCheck,
} from "./osworld-verified-evaluator.mjs";

function isOsworldVerifiedTask(task) {
  return task?.family === "osworld-verified" && task?.osworld?.evaluator !== undefined;
}

// In the oracle chain:
if (isOsworldVerifiedTask(task)) {
  // No GUI-VM provider exists yet. Until it does, batch-drive must refuse to
  // schedule these tasks (see the select-batch predicate below). If one leaks
  // through, evaluateOsworldStateCheck without a provider returns an honest
  // pass:false with error "GUI-desktop VM interface not wired" — never a pass.
  evaluations.push(evaluateOsworldStateCheck({
    task,
    actionHistory: agentActionHistory,   // must surface FAIL answers for infeasible tasks
    provider: osworldVmProvider ?? undefined,
  }));
}
```

Provisioning branch (future, once the GUI VM lands): construct `osworldVmProvider` with
`{ runPostconfig, getResult, getExpected, runMetric: officialMetricBridge({...}).runMetric }`
backed by the live VM (section “GUI-VM interface work” below). Until then, add **no**
provisioning: the family is excluded at selection time.

## 3) select-batch.mjs — gradeability predicate

```js
/**
 * OSWorld-Verified records are blocked on the GUI-desktop VM + computer-use
 * interface; they carry runnable:false until that interface is wired.
 */
function osworldVerifiedTaskIsRunnable(task) {
  if (task?.family !== "osworld-verified") return true;
  return task.runnable === true;   // currently false for all 369 records
}
// ... in eligibleTasks filter, alongside the other predicates:
if (requireRunnable && !osworldVerifiedTaskIsRunnable(task)) return false;
```

## 4) corpus-sources.lock.json fragment

```json
"osworld-verified": {
  "lock": "pty-harness/source-locks/osworld-verified.lock.json",
  "repository": "https://github.com/xlang-ai/OSWorld.git",
  "commit": "7a17d3abc86d524420ea4ec96752f84d245fea74",
  "checkout": "research/repos/osworld",
  "taskSet": {
    "path": "evaluation_examples/test_all.json",
    "sha256": "9ebc5187cbd727ef26c24626820076b102fff812863c640a67c467fea9542ab5"
  },
  "taskFilesManifestSha256": "9e8f327f0c38b14311a53d1afccee6ff89356a3153e7cb1a2e650235d9cb8513",
  "records": 369,
  "runtime": "osworld-verified-task-runtime/v1",
  "grading": "official per-task evaluator config via evaluateOsworldStateCheck (osworld-state-check/v1)",
  "blocked": "needs GUI-desktop VM + computer-use interface (not yet wired into TUI harness)"
}
```

## GUI-VM interface work needed to flip records runnable

Everything below is what the official harness (`desktop_env/`) provides and the TUI harness lacks:

1. **VM image + hypervisor.** An Ubuntu desktop guest with OSWorld's in-guest server preinstalled.
   Official paths: VMware/VirtualBox images fetched by `desktop_env.providers`, a Docker+KVM
   provider (`happysixd/osworld-docker`), or AWS AMIs (the verified leaderboard path). Per-task
   `snapshot` (e.g. `chrome`, `libreoffice_calc`) names a VM snapshot that must be restored before
   each episode — snapshot restore IS the isolation/reset mechanism (our container-lease analog).
   On this Apple-Silicon macOS host, nested x86 KVM/VMware is the hard blocker; AWS is the
   realistic route.
2. **In-guest control server (port 5000).** The official Flask server inside the VM executes
   commands (`/execute`), serves screenshots (`/screenshot`), the accessibility tree
   (`/accessibility`), file transfer (`/file`), and window management. Both task `config` setup
   steps and most evaluator getters speak to it.
3. **Setup controller.** Replay each task's `config` steps (types like `launch`, `download`,
   `open`, `activate_window`, `sleep`, `execute`, `chrome_open_tabs`, ...) before the agent
   starts, and `evaluator.postconfig` steps before grading — `provider.runPostconfig` maps to
   this. Some Chrome tasks also need the CDP socat bridge (port 9222→1337) that `config` sets up.
4. **Computer-use tool binding.** Expose screenshot + mouse/keyboard (official action space:
   `pyautogui` commands or the computer_13 action set) as a TUI-harness tool, plus `DONE`/`FAIL`
   terminal answers. The agent's final `FAIL` must be recorded in `actionHistory` because the
   official infeasible rule grades on it.
5. **Evaluator state getters.** Implement `provider.getResult`/`getExpected` for the 42 getter
   types used by the 369 tasks (`vm_command_line`, `vm_file`, `cache_file`, accessibility-tree,
   Chrome-CDP getters, app config files, ...). `rule` (the most common expected getter) is already
   implemented officially-faithfully in `officialRuleExpected`. Getters that download reference
   files (`cache_file`) need network + cache.
6. **Full metric-dependency venv.** The smoke venv covers `general.py`
   (pdfplumber, python-docx, rapidfuzz, lxml, cssselect, pyyaml, formulas, xmltodict, openpyxl,
   tldextract). The full 111-metric surface (compare_table, compare_pptx_files, image metrics, ...)
   needs the official `requirements.txt` environment (adds opencv, scikit-image, pandas, odfpy,
   python-pptx, mutagen, ...). `officialMetricBridge` loads each metric module by file path, so
   widening coverage is only a dependency install, not a code change.
7. **Flip the records.** Once 1–6 exist, set `runnable: true` in the builder (single constant),
   rebuild the corpus, and the select-batch predicate admits the family automatically.

## Smoke evidence (grader path — NOT an end-to-end agent run)

- `node osworld-verified-corpus.mjs` → `369 records (27 official-infeasible), 0 runnable`,
  corpus sha256 `8213e7a5aa20a6bf51e9873fe75387088b734d4629184c287544f9c13cc175a2`.
- `node osworld-verified-evaluator.mjs --smoke` on the real pinned task
  `chrome/030eeff7-b492-4218-b312-701ec99ee0cc` (enable Do-Not-Track, `exact_match` vs rule
  `expected:"true"`), with the OFFICIAL `general.py` `exact_match` executed via the metric bridge:
  known-good synthetic state → `pass=true score=1`; known-bad → `pass=false score=0`.
- Official infeasible task `os/4783cc41-c03c-4e1b-89b4-50658f642bd5`: `FAIL` answer →
  `pass=true`, non-`FAIL` → `pass=false`.
- `node --test osworld-verified-corpus.test.mjs osworld-verified-evaluator.test.mjs` →
  **23/23 pass, 0 skipped** (bridge test executed for real).

## Public-artifact safety

- Turn text = GUI framing + verbatim official instruction only; evaluator configs, getter types,
  metric names, and expected values never appear in model-visible text (tested).
- `oracle` is a redacted operator-side marker (`operatorSide:true, redacted:true`); public
  projections must drop `osworld.evaluator` exactly as they drop `swebench.testPatch`.
- Evaluation evidence carries `referenceValuesRedacted:true`, per-metric scores, and sha256
  digests of expected configs — never expected values (tested).
