# Function-string and JSON round-trip toys

The two scripts described here are scripted toy examples, not framework-source rewrite or running-society recovery demonstrations.
Integrated framework-source changes and society restarts are not exercised by these examples.

## self-improvement-demo.mjs

This scripted toy edits a string-held function and re-scores it against seven supplied Fibonacci cases.
The `recursivelySelfImprove` API requests model-generated function expressions and retains a candidate only when its executed case score exceeds the current score.
The artifact's write callback changes the `SOURCE` string; it does not edit Omega's framework files.
The initial `(n) => n` matches 3 of the 7 supplied cases (42.9%); the script measures that baseline and prints it alongside the measured final score.
The cases are visible in the script, not a held-out evaluation, and the model's final score is not guaranteed.
The generation counter is a plain number that the API increments once per retained candidate; the other metadata fields pass through unchanged.

## memory-archive-restore-demo.mjs

This is an in-process serialize and restore of handcrafted lesson objects.
Three plain member records receive predetermined strings in three scripted rounds; no agent tasks produce those strings.
The script writes JSON to a temporary file, reads it back in the same process, and compares hashes of the serialized content.
The original records remain in memory throughout; no society runtime, process restart, or crash recovery is exercised.
A separate square-function task then passes one reconstructed record as metadata to the same function-string API.
That task is unrelated to the handcrafted lessons and does not establish that they affected the generated function.

## Running the toys

Both scripts call a model provider and require `OPENAI_API_KEY` in the environment; neither loads an environment file.
Candidate expressions are evaluated with `eval` in the current process, not in a code sandbox; use a disposable isolated environment without sensitive files.

```sh
node examples/rsi/self-improvement-demo.mjs
node examples/rsi/memory-archive-restore-demo.mjs
```

The output regression tests replace the provider with fixed responses while using the built function-string engine; they do not call a live model or exercise society recovery.

```sh
node --test examples/rsi/demo-output.test.mjs
```
