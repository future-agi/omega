# What a yes covers
<!-- page: type=reference status=ready applies-to=cli,chat -->

This page says how an approval card of `omega chat` takes your answer, what a yes covers and for how long, and which commands run or ask whatever you answered. [Approvals and safety](approvals-and-safety.md) says when a card comes up.

## Answer a card

You can answer in words too. `yes`, `y` or `ok` and Enter allows the call this one time; `no` or `n` and Enter denies it. A yes in other words, such as `yes, please` or `sure`, is no answer yet: the card asks for `1` or Esc. Any other sentence and Enter denies the call and goes to Omega at once, so it can do what you wrote instead. What you type stands on the card, with what Enter will do; Backspace deletes it.

Enter with nothing typed takes the marked choice, which the last line of the card names. Only a file edit inside the folder opens on yes, because `/undo` takes it back; every other card opens on no. If you press Enter on a no that the card itself had marked, nothing has run yet: press `1` within four seconds to allow the call after all, or Enter to go on.

A sentence you were typing for the chat never answers a card:

- A card takes keys after about a third of a second, or 1.5 seconds when it comes up over another window such as `/model`. A key that came sooner is not used, and the card says so; press it again.
- Text that you were typing when the card came goes on into your message until you pause.
- A digit marks its answer at once and counts when nothing follows it for 0.7 seconds, so `1 more thing` is a sentence. With Enter it counts at once; any other key takes it back.
- The key that answered one card answers the next one only after 0.8 seconds.
- While a message you began stands in the message line, words do not answer; the digits and Esc do.
- Pasted text goes into your message, and a key that you hold down counts once.

In line mode, type `o` or `yes` and Enter to allow the call once, `s` where the question offers it for the session, and `d` or `no` to deny. A new or rewritten file is shown whole there, up to 200 changed lines, and `y` writes it. Of a longer one the question shows the first lines and says how many there are; `v` shows all of them and asks again. Any other line denies the call. A sentence goes to Omega next; if you had begun a message before the question came, the line goes back behind it.

## What a yes covers

| You said `2` on | It covers, in this chat | `3` keeps it |
| --- | --- | --- |
| A script or tool of the project, such as `npm test`, `pytest`, `make test` or `node app/cli.js` | The same script however it is written (`npm t`, `CI=1 npm test`, `npm test -- a.test.js`). In the folder on the card, and in the folders below it that the project's git tracks, as long as no other `package.json` or settings file lies there: the tests of another package ask once, with their own text. When the script's text or its settings file has changed, the next run asks once and shows both texts. What stands in a script file such as `app/cli.js`, in the tests or in `node_modules` can change without a question | Yes, on a computer that can hold commands inside the folder; it counts in a reduced directory too. Not for a script file |
| Any other command, and every command on Windows | Exactly the same line. Offered the second time the same line comes. Not for a git command that changes the repository | For `terminal_exec` in a trusted directory |
| An edit, a new file or a rename | All three, in the folder the card names, also through `touch`, `mkdir`, `cp`, `mv` and output into a new file | No |
| A search or a web page | Searches, and addresses that a search found, that you typed or that a page linked. An address Omega made up counts only on a site that you or a search named, and only until it has read something of yours | No |
| Any other tool | The same tool with the same arguments | In a trusted directory |

These ask each time, and the card says why:

| Among | Asked about each time |
| --- | --- |
| Commands | Lines that change the git repository, delete, publish, send code away, install packages, need administrator rights, reach another computer (`kubectl`, `ssh`, `docker`), lead outside the folder, name a file with secrets, or cannot be read to their end. A script whose text publishes, deploys or works on another computer (`npm run deploy`) |
| Edits | `AGENTS.md`, `CLAUDE.md`, hidden settings files, `node_modules`, and files directly in your home folder |
| Pages | An address in your own network, one with words of its own in the `query` field, and one that Omega made up after it had read something of yours |

A company rule, plan mode, hidden characters and input for the command come before every answer.

| What you do | What it ends |
| --- | --- |
| Close Omega, `/new`, `/clear context`, `/resume`, `/cd` or `/approve clear` | Every `2` |
| `/mode default` | The yes for edits |
| `/clear` in the full-screen interface, `/model`, `/trust` | Nothing |

An answer counts while the directory's trust and the shell's confinement are at least as good as when you gave it. A background task or a team member has answers of its own.

`/approve <prefix>` covers `terminal_exec` commands that begin with the prefix, in a trusted directory, until you close the chat. A saved exact command matches only itself: `npm install` does not cover `npm install other-pkg`. A rules file is HMAC-chained with a key under your Omega home, so one committed to a repository unlocks nothing.

## Lines that only look

While you are at the chat, a line that only shows something needs no card in any directory: `ls`, `cat`, `find` by name, `grep`, `git status`, `git diff`, `node --version` and the like, joined with `&&`, `;` or `|`. On Windows this rule is not there: in a reduced directory every command asks. Every option has to be on Omega's list and every path inside the folder, links followed. A file with secrets still asks: `.env` files, keys and certificates, `credentials.json`, service accounts, Terraform states, the folder `secrets`, and what programs sign in with, such as `.npmrc`, `.pgpass` or `.aws`.

In a directory that runs reduced, Omega changes two things when it runs them. Git starts none of the project's hooks, file monitor or pager, stays out of repositories inside the project, and leaves files with secrets out of the changes it shows (`git diff`, `git show`, `git log -p`). A search through whole folders leaves them out too and does not follow links.

## Git commands

A git command that changes the repository of the open folder asks first, and works after your yes: `add`, `commit`, `branch`, `tag`, `rm`, `mv`, `init`, `fetch` and `push`, `switch -c` and `checkout -b` for a new branch from where you are, and `restore` or `reset` for files, which takes an `add` back. So do `git config` for names, mail addresses and settings that start nothing, and `git remote add` with an ordinary address.

- Commands that put another version of the files into the folder are not in the chat yet: `switch` and `checkout` to another branch, `merge`, `rebase`, `cherry-pick`, `revert`, `pull`, `stash`, and `reset` to another commit. git writes over files that it ignores there, and your own `.env` is one of them. Run these in a terminal of your own; after `switch -c`, go back to `main` there too. The chat gets them next.
- For what can lose work, such as `git clean -f`, `git branch -D` or `git restore` of a changed file, the card says what is gone afterwards. These ask under full access too. The card of a push names the address it goes to, and every card says when a command goes to one that is no remote of the project.
- Each of these commands asks every time; no card offers them for the chat.
- A protected file stays out of git and as it is: `git add -A`, `git restore .` and `git clean` leave `.env` alone, and the result says so. Other files that hold secrets by their names, such as `prod.env`, `server.key` or a `.env` further down, are named on the card.
- Omega starts no hook of your project. Where there is one for a command, such as husky's `pre-commit` for `git commit`, the card says that the project's own checks do not run here, and so does the result. You decide: the command works without them. A command stays refused, and the answer says why, when the repository's own settings name a program for it, when git-lfs has to send large files from its hook, and when a push goes to a folder of this computer, where git would start the hooks of the other repository. Run those in a terminal of your own.
- A line may mix git with other commands, as in `npm test && git commit -am "…"`. The words of its git commands have to stand there as they are. A line with a variable or a loop around them is refused, and the model is told to write them out.
- Isolated commands cannot see your ssh keys, your ssh agent and saved sign-ins. There `fetch` and `push` fail for a repository that asks who you are, and the result says so. Run them in a terminal of your own, or start Omega with `OMEGA_SHELL_CONFINEMENT=off`.

## Commands that ask each time

In every directory, each command of this list asks: it publishes something, deploys or deletes on another computer, or deletes data outside the project.

| Program | Asks each time |
| --- | --- |
| `npm`, `pnpm`, `yarn`, `bun`, `cargo`, `gem`, `twine`, `uv`, `poetry` | `publish`, `unpublish`, `push`, `upload`, `yank` |
| `docker`, `podman` | `push`, `build --push`, `system prune`, `volume prune`, `volume rm`, `compose down -v`, changes on another Docker host |
| `psql`, `mysql`, `mongosh`, `redis-cli`, `dropdb` | `drop`, `truncate`, `flushall`, `flushdb`, on another host also `delete from` and `update` |
| `gh` | `repo delete` and `archive`, `pr merge` and `close`, `workflow run`, `release create`, `upload`, `edit` and `delete`, `gist create`, a repository made public, `api` with `PUT` or `DELETE` |
| `terraform`, `tofu`, `kubectl`, `helm`, `pulumi` | `apply`, `destroy`, `delete`, `install`, `upgrade`, `uninstall`, `up` |
| `vercel`, `netlify`, `fly`, `heroku`, `railway`, `wrangler`, `firebase`, `supabase` | a deploy to production, `destroy`, `db push` |

The card offers this one time only, and `/approve` does not cover it. An "always" that you saved earlier for exactly this line still counts; `/permissions` shows it and takes it back. Dry runs and commands that only read, such as `terraform plan`, do not ask. On macOS and Windows `kill`, `pkill` and `killall` ask as well, unless the line started that process itself. Omega also reads the scripts that a line starts from `package.json`, a Makefile or a shell file: `npm run deploy` asks when the script is `vercel --prod`. The list is not complete, and what a program does by itself, such as `node deploy.js`, Omega does not see. In full access, and where nobody can answer, these commands run as before.

## Commands and protected names

[The sandbox](sandbox-and-safety.md#the-sandbox) lists the protected paths.

A command in which a protected name only stands runs:

- one that leaves it out, such as `grep -rn TODO . --exclude-dir=.git` or `find . -name .git -prune -o -type f -print`
- one that lists names or tests one, such as `ls *`, `find . -name '.env*'` or `[ -f .env ]`
- one that prints it or searches for it, such as `echo .env >> .gitignore`, and a commit message, the text of a pull request, the name of a test or a comment

Leaving a path out never makes a command stricter: it is judged as the same command without that option. Where the output goes to a program that may open the names, as in `ls | xargs cat`, a protected one is refused as before.

Some commands ask first, and run without a question under full access:

- one that creates or changes a file under a name that is protected in any folder, such as `cp config packages/api/.ssh/config`
- one that has a program load such a file, such as `docker build --secret id=key,src=packages/api/.ssh/id .`: that program can read the file and may show its values

Name the file directly in these. A line that reaches it through a variable, a loop or `bash -c`, or with `install` or `rsync`, is refused. The `.env` at the root of the workspace stays refused in both, apart from `docker build --secret`.

Where commands run without a kernel sandbox, a line can ask too when a variable in it makes its program start or load something else that the line does not show. A program that runs your project's code anyway is not affected: `PATH=node_modules/.bin:$PATH eslint .` runs as before. With another folder of your project in front of `PATH`, any program asks. In a kernel sandbox these lines run without a question.

<details><summary>Source</summary>

What a command line is, and why some lines are asked about each time: `packages/cli/src/chat/yes-kinds.ts`, with the closed lists in `packages/cli/src/chat/command-families.ts` and `packages/cli/src/chat/looking-commands.ts`. The answers of a chat: `packages/cli/src/chat/session-tool-approvals.ts`. Edits: `packages/cli/src/chat/edit-yes.ts`. Searches and pages: `packages/cli/src/chat/web-yes.ts` and `packages/cli/src/chat/card-facts.ts`. What Omega changes in a line that runs on an answer: `packages/cli/src/chat/changed-run.ts`. The rule store, its key and its fail-closed checks: `packages/cli/src/chat/approval-rules.ts:9-26`; how a script is written in it: `packages/cli/src/chat/kept-families.ts`. Git commands: tested in `packages/core/src/sandbox-git-work.test.ts`.

</details>
