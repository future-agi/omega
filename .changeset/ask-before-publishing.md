---
"@omega/cli": patch
---

Fixed: `omega chat` asks each time before a command that publishes something, that deploys or deletes on another computer, or that deletes data outside the project, such as `npm publish`, `terraform destroy`, `gh pr merge`, `vercel --prod`, `fly deploy` and `psql -c "drop table orders"`. This holds in a trusted folder too. An "always" that you saved earlier for exactly this line still counts; `/permissions` shows it and takes it back. `/approve npm publish` does not cover it and says so. A script of `package.json`, a Makefile target or a shell file that does one of these asks as well, so `npm run deploy` does. The programs and words are a fixed list, in the docs under "What a yes covers". On macOS and Windows `kill` and `pkill` ask too, unless the line started that process itself. Dry runs and commands that only read, such as `terraform plan` and `kubectl get`, still do not ask.
