#!/bin/sh
# Tutorial "Work with the terminal agent": the scratch project the terminal agent works in. The tests
# run this file with a parent directory as $1 (chat.ts, createProject). The page shows the lines
# between the step comments.
set -e
cd "$1"

# Step 1: a small project whose test fails.
mkdir -p greet/src && cd greet
printf 'export const greet = (name) => "Hello " + name;\n' > src/greet.mjs
printf '# greet\n' > README.md
cat > test.mjs <<'EOF'
import { greet } from "./src/greet.mjs";
const got = greet("Ada");
if (got !== "Hello, Ada!") {
  console.log(`FAIL greet("Ada") = ${got}`);
  process.exit(1);
}
console.log(`PASS greet("Ada") = ${got}`);
EOF
git init -q && git add . && git commit -q -m "greet: a failing test"
# End of step 1.
