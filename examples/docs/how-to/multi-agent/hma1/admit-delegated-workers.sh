#!/bin/sh
# How-to "Admit delegated workers": the commands the page shows, in page order. The test runs this
# file from a project directory that holds worker.manifest.json, worker.sh and a git repository in
# repo/, with `omega` on PATH. The page includes the lines between the step comments.

# Step 2: admit the worker on a trial task.
omega delegated-work code-worker-admit worker.manifest.json \
  --task "Admission trial: say hello and change nothing." \
  --cwd repo --out kit.json

# Step 3: read the gates.
node -e 'for (const gate of require("./kit.json").gates) console.log(gate.id, gate.status)'

# Step 4: give real work only to an admitted worker.
node -e 'process.exit(require("./kit.json").ready ? 0 : 1)' &&
  omega delegated-work run --command /bin/sh --arg ../worker.sh \
    --task "Fix the typo in greet.sh: it prints Helo instead of Hello." \
    --cwd repo --capture-patch
