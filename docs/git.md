# Git on this PC

`sandbox git` shows a project's changes, history, files and blame, stages files and single changes, and commits what is
staged, all on this PC and while a sandbox runs. (The web UI and menu pages for it come later; the shared core in
`src/app/features/git` already serves them.) Pushing is not part of this yet.

```
sandbox git                          the changed files (staged, changes, untracked, conflicts)
sandbox git state                    branch, what it follows, how far ahead or behind
sandbox git log [--ref all] [--path f] [--text t] [--author a] [--limit n]
sandbox git show <commit>            one commit with its files and changes
sandbox git diff <file> [--against staged|unstaged|untracked] [--commit id]
sandbox git cat <file> [--at commit] a file as it was (or --at worktree)
sandbox git blame <file> [--at commit]
sandbox git ls [folder] [--at commit]
sandbox git stage <files...> | --all       sandbox git unstage <files...> | --all
sandbox git stage-hunk <file> --old-start n --new-start n --header "@@ ... @@" [--unstage]
sandbox git message                  the message the commit starts with
sandbox git commit [-m "text"] [--identity id] [--remember]
sandbox git push [--force] [--confirm <branch>]
sandbox git identity list | add <id> <name> <email> | remove <id> | use <id>
```

Every command takes `--json`. Without `--workspace` they work on the folder you are in, which must be inside one of
your projects ([projects](projects.md)).

## What a commit does

- **No repo hooks run.** Husky, lint-staged and every other hook of the repository are skipped for commits made here:
  running them would execute the sandbox's code on this PC. Agents in the sandbox still run them when they commit
  there.
- **Signing follows your PC.** When your PC's own global or system git config has `commit.gpgsign` on, with
  `user.signingkey` (and `gpg.format`), the commit is signed with it, on this PC. The repository's own config is never
  read for that. Otherwise the commit is unsigned. `git identity list` says which.
- **Identity:** your PC's own `user.name` and `user.email`, or one you saved (`git identity add work "Name"
  me@work.example`, up to 20, in [settings](configuration.md#git-commits-and-push-from-this-pc)). `--remember` keeps the choice for the project.
  Without a git name and email on the PC (and no saved identity) the commit is refused; none is invented.
- **The message starts** with, in this order: the repository's `MERGE_MSG`, then `SQUASH_MSG`, then `COMMIT_EDITMSG`
  (only when it is newer than the last commit and different from its message: agents write their prepared message
  there), then `commit.template` (a file inside the project). `#` lines are dropped, as git does; no trailers are added.
- **Staging** is per file and per change (hunk). It writes the project's real index; if an agent is using git in the
  project at that moment the command says so and nothing is changed.
- The branch only moves from where it was: if an agent committed meanwhile you are told to refresh.

## What a push does
Push runs on this PC only, with your own git sign-in (credential helper), no repo hooks and no helper the project's
config names. Only https remotes work. `github.com` is allowed; any other host asks once ("push once" or "trust from
now on", which adds it to `git.trustedPushHosts`). `--force` is always `--force-with-lease` against what you last
fetched, so a remote that moved is never overwritten, and it needs the branch name typed exactly (capitals count; on
the command line `--confirm <branch>`).

## How it stays safe

The project folder, including `.git`, belongs to the sandbox, so git on this PC never reads its config, hooks or
attribute drivers. Every call runs in a folder this tool owns (`<storage>\git\projects\<id>\shadow.git`, a bare
repository with no config), which borrows the project's objects through `objects/info/alternates`. The branches, tags
and `HEAD` are copied by this tool's own code after checking each name and value (never by git). A `.git` file or an
alternates entry that points outside the project, or a link, is refused. Git runs by absolute path with hooks pointed
at an empty folder, no system or global config for reads, and only checked commit ids and relative paths as arguments;
everything it prints is cleaned of control characters and cut to a limit. The self-test `git` runs a repository set up
with hooks, an fsmonitor command, filter and textconv drivers, includes and helpers, and fails if anything runs.

Residual risk: git still parses the pack, index and commit-graph files the sandbox writes. Keep Git for Windows updated.
