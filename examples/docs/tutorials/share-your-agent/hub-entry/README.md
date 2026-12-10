# A translation team

## What it does

One translator agent per language translates the app's strings in parallel. A check the translators do not control refuses any translation that drops a `{placeholder}` such as `{count}`, and sends it back.

## Run it with no key

```bash
omega hub run translation-team
```

A scripted model plays the translators. Its first French draft drops `{count}`, so you see the check refuse it.

## How it works

`01-team.ts` holds the strings, the check, the split by language and the team. `02-no-key.ts` is the scripted model. `team.test.ts` runs the team and checks that it ends verified.

## Make it yours

Replace the strings, the languages and the check in `01-team.ts`, and the replies in `02-no-key.ts`. Then record the run again with `omega hub check translation-team --record`.
