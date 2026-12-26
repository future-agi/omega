---
"@omega/cli": patch
---

Changed: more commands that publish, delete, change or send something elsewhere ask each time, in a trusted folder too: `rclone delete` and a `sync` into a store, `mvn deploy`, `gradle publish`, what creates or deletes in `aws`, `gcloud`, `az`, `doctl`, `hcloud` and `oci`, `stripe refunds create`, `twilio`, a message with `mail` or `sendmail`, `ansible-playbook`, `terraform import`, `manage.py flush` and `migrate`, `rails db:drop`, `prisma migrate reset`, `dbt run` and others. A program that Omega does not know asks when one of its first words is `deploy`, `publish`, `delete`, `send` or the like. A script of the project is judged like the same line that somebody types: `npm run db:reset` asks when it holds `dropdb shop`, also behind other scripts, in a Makefile, a justfile, a Taskfile, `composer.json` or `deno.json`, and around `npm version` and `npm install`. Dry runs, looking, copies from a store to here and tests that clear up after themselves do not ask.

Upgrade: nothing to do. An "always" that you saved earlier for exactly such a line still counts; `/permissions` shows it.
