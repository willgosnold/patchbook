# Changelog

The hand-written part of each release's notes. GitHub's generated notes list the pull requests. This file says what a user needs to know. The release workflow puts a release's section at the top of its GitHub release notes, and refuses to release a tag `vX.Y.Z` until this file has a `## X.Y.Z` section. A pre-release such as `vX.Y.Z-dev.N` needs no section.

## Unreleased

### Read before you upgrade

These changes can break a script, a hook or a teammate on an older version:

- `init --output-from` without `--output-to` is a usage error, and so is an empty argument such as `scaffold ""`, `sync ""` or `clone <url> ""`. Both exit 2 and used to exit 0. `record ""` and `config <name> ""` still work. `init --vendor` without `--output-to` is a usage error too, and exits 2 where it used to exit 1, with the same explanation (#264, #265, #435).
- A repo whose output or vendor folder has a name that Windows or macOS opens as `.patchbook`, such as `PATCHB~1` or `.patchbook:x`, now fails `build` and `status` with `is inside .patchbook`. Rename the folder before you upgrade (#386, #166).
- `clone`, `init` and `track` refuse two kinds of upstream URL that git accepts, because patchbook can't tell them apart from a misplaced password: an scp-style URL with an `@` in its path, such as `git@host:a@b`, and an `ssh://` URL with a `:` before an `@` in its path (#225, #250).
- In `check` JSON, an upstream's entry can hold a new `refused` field, also when patchbook can't reach the upstream. Its `head` is then the pinned commit, or `""` when nothing is pinned. The JSON stays at version 2 (#211, #414).
- `check` exits 0, not 10, when an upstream moved only files the build leaves out, such as files that would land in a vendored copy. Its entry says `"moved": false` while `head` and `pinned` differ. `sync` still pins such a commit when asked (#56).
- The store keeps pin refs under `refs/patchbook/pins/`, not `refs/pins/`. Refs under `refs/pins/` from older versions still protect their commits (#79).
- An edit to a copy of an edited copy now records as a `file` line that patchbook 0.0.4 reports as `gone`, so 0.0.4's `status` and `build` refuse it. Upgrade everyone who commits to the repo together (#376).
- Messages write format characters, such as U+202E or a zero-width joiner, as escapes in more places. A `status` problem line, a failed model's error text and the `--flag=value` hint write them as `\u` escapes, and a quoted CHANGE.md path writes their UTF-8 bytes as `\ooo`. A failed model's error text is now in double quotes, as in `claude failed: "…"` (#271, #269).
- In a fork, `upstream --since HEAD` and `upstream --since <branch>` read the upstream's history, so they fail when the upstream can't be reached. A branch the upstream doesn't have still resolves in the fork (#263).
- A project `check` hook that returns a problem with a missing or wrongly typed field is refused, such as a `similarity` that isn't a number from 0 to 1 (#220).
- A fetch that finds the store's `shallow.lock` held now waits for it, for up to 20 minutes, instead of failing at once. A `shallow.lock` older than 10 minutes is refused as left by a git that crashed (#61).

### Passwords in a malformed upstream URL stay out of messages and `config.toml`

`clone`, `init` and `track` refuse a URL that patchbook can't split into user and host the way git does when it could hold a password, such as `u:pass@host:path`, `https:/u:pass@host/x` or `http:///u:pass@host/x`. They also refuse an ssh URL with text in its port or host, such as `ssh://u@host:pass/path`. Before, git printed the password in its error, or patchbook stored the URL in `config.toml`. The error hides the password. The argument parser hides it too when it echoes a mistyped argument. A web URL with an `@` after `?` or `#` is still refused, and the message now names its real host (#225, #250).

### A renamed or copied edited copy keeps following upstream

After `git mv` of a copy that has its own edit, `record` writes `move <old> -> <new>` and keeps the copy's `file` edit, so later upstream changes still reach the renamed file. Before, it recorded a delete and an add, and the file stopped following upstream. An edit made in the same commit goes into the copy's existing `file` edit (#373).

An edit to a copy of an edited copy records as its own `file` edit, built from the upstream file with both copies' edits. Before, `record` wrote `replace`, which froze the copy, or put the edit into the first copy's change when that copy was deleted in the same commit. If the first copy's edit changes later, the second copy doesn't pick it up. It still gets every upstream change (#376).

### Repos that share a store no longer break each other's runs

Two patchbook commands that fetch the same upstream at the same time, such as scheduled updates in several repos, used to fail on git's `shallow.lock`. The second now waits for the first. A `shallow.lock` older than 10 minutes, left by a git that crashed, gets a refusal that names the file (#61).

A failed `sync`, `init` or `track` could delete the store's ref for a commit that another repo or worktree had pinned in the meantime, and `git gc` could then prune that commit. Now a run holds its new commit under a ref of its own until it succeeds, and no run deletes a pin ref (#79).

A failed `init` or `track` leaves no trace. It prints only the error, with no `pinned …` or `installed a pre-commit hook` line for a step it then undid. It no longer reinstalls a pre-commit hook you had removed, or leaves a store ref for a pin it never kept (#201, #370, #371, #372).

### `check` reports every upstream when it refuses one

When `check` refused one upstream, for example a head that holds a path git reads as `.git`, it stopped and printed no JSON. Now it prints the refusal on stderr, reports every upstream, gives the refused one a `refused` field with the message, and exits 1 (#211).

An upstream that `check` can't reach, because `git ls-remote` or `git fetch` fails, no longer hides the others either. Its entry has `refused` with git's error, and the message names the upstream, as in `upstream beta: git ls-remote "…" refs/heads/main failed:`. `sync`, `status` and `upstream` name it the same way when they can't read an upstream's head or fetch from it. When `ls-remote` fails, the entry keeps the pinned commit as `head` and says `"moved": false`. When only the fetch fails, `head` is the real head and `moved` says whether it differs from the pin (#414).

### Upstream file names patchbook can't carry are refused cleanly

An upstream file whose name isn't UTF-8 crashed `clone`, `init`, `track`, `check`, `sync` and `upstream` with a TypeError. Now they refuse it and name the upstream and the file, with each byte that isn't UTF-8 written as `\ooo`. Patchbook keeps paths in text files under `.patchbook/`, so it can't carry such a name. `check` still reports every other upstream (#215).

`clone` checks the upstream's tree before checkout, so a path git reads as `.git` gets patchbook's own refusal instead of git's `invalid path` error. A refused `clone` no longer leaves a half-made folder behind (#96).

### `clone` makes the folders above its destination

`patchbook clone <url> new/folder/fork`, where `new/folder` didn't exist, crashed with `ENOENT: posix_spawn 'git'`, which blamed git for a missing folder. Now `clone` makes the missing folders, as `git clone` does. If the clone then fails, it removes the folders it made and leaves alone those that were there before. A destination under a file is refused with the file named, where it used to crash with `ENOTDIR` (#431).

### Every name Windows or a Mac reads as `.patchbook` is refused

Patchbook now refuses every name that Windows or macOS opens as `.patchbook`, wherever it already refused `.patchbook` itself. That covers names with code points that HFS+ ignores, the short names `PATCHB~1` to `PATCHB~4`, and vendor folders with a trailing dot or space or a stream suffix such as `.patchbook:x`. Before, such a vendored copy or change edit could land inside the patchbook's own folder on those systems (#386, #166).

In a fork, `check` and `sync` refuse a pin with a folder such as `.PATCHBOOK/` even while upstream still matches the pin. Before, `sync` said `Nothing to do.` (#205). The commit hook and `build` no longer delete a file such as `.PATCHBOOK/x.md` that an older `build.lock` still lists. They refuse and name it. The refusal says `is in HEAD` for a tracked file instead of `is new`, and names upstream's path when the fork follows an upstream folder (#168, #206). The refusals of a vendor folder or an upstream path read as `.patchbook` escape invisible characters in the name (#412).

### `status` reports what `build` would refuse

- `status` and `build` refuse a vendored copy that holds a git repo of its own with the message `sync` gives, not an `EISDIR` stack trace (#92).
- A missing placeholder `file`, such as one in a submodule that a checkout removed, is refused by name, with how to restore it (#344).
- `status` reports an output path that `build` refuses because a link or file on its path leads outside the output folder. It used to say there were no problems (#362).
- A `.patchbook/hooks.ts` that is a link to nothing is an error that names it. It used to turn the hooks off without a word (#174).
- The commit hook refuses a commit that stages the output folder itself as a file, before it calls the model (#181).
- A problem from a `check` hook must carry its kind's fields with the right types. A `similarity` that isn't a number from 0 to 1 is refused with a message that names the field, where it used to crash `status --json` (#220).

### `sync` writes the same conflict markers on every machine

`sync` runs `git merge-file` without the user's git config, so it always writes the two-way style (`<<<<<<< ours`, `=======`, `>>>>>>> upstream`). Before, `merge.conflictStyle` or a `GIT_*` variable could add a `||||||| base` section to a conflicted change (#236).

`sync` no longer puts back a link out of the repo from an interrupted sync's `old/` folder. When the journal holds such a link and upstream doesn't ship it at the pin, recovery stops before it changes anything, names the link, and says to put back what you need and then delete the journal (#301).

### `upstream` refuses empty options and reads `--diff` paths literally

`upstream` refuses an empty `--export` or `--since` with exit 2. Before, it printed the file list (#261). `upstream <path> --diff` reads the path literally, so `docs*` no longer matches `docs2/` (#76). For an upstream kept in the store, `--since <tag>` and `--since HEAD` now work (#263).

### `init` explains its refusals

`init` against a repo that shares no commit with `--upstream` says so and points to `--output-to`, instead of a git error with no reason (#369). The refusal for a leftover `series` or `retired.md` names every leftover file, and says to run `patchbook build` once `config.toml` is restored (#203).

`init` warns and completes when it can't add patchbook to a hook manager's script, such as a read-only `.husky/pre-commit`, and prints the lines to add. `patchbook hook install` prints the same warning and exits 1 (#175).

### Intents with no model

`patchbook intent` with no model, or with a model that fails, says how to write each intent by hand. A change gets `patchbook intent <change> --intent "<yours>"`, and block entries get the lines to edit in their entries file. It used to say `Pass --intent`, which it refuses for block entries (#354). With no model, `record` writes the intent of an updated block entry whose intent was empty and labels it `intent (by patchbook):`. It used to leave the intent empty and say the entry was updated (#349). The help for `intent.provider` and `intent.timeout` no longer says a missing or failed model leaves the intent empty (#352).

### Hook status matches what `hook install` writes

`patchbook hook status` and the `status` warning no longer say a lefthook or pre-commit config calls patchbook when it only echoes or mentions the call. They use the same rule as `hook install`, which no longer tells you to add `patchbook hook run` to a hook that already runs it. A vendor folder whose name holds `*` or `[` no longer matches sibling files when patchbook looks for the `.gitignore` rule that hides it. An `upstream.lock` that isn't UTF-8 gets an error message instead of a crash (#353, #277, #134).

### Clearer messages

- A JSON file under `.patchbook/` or a model reply that isn't valid JSON gets patchbook's own message with a line and column, as in `.patchbook/strings.json isn't JSON: line 1, column 26: "NaN" is not a JSON value.` Text that ends before an object, list or string closes is reported as possibly cut short (#221, #229).
- `sync`, `init`, `track` and the left-out notice say `1 upstream file` and `1 conflict`. A vendored copy that differs from its pin names the files the pin lacks and says to move or delete them. For an edit, it says to make the change in the output and run `patchbook sync <name>`. The refusal for a merged upstream shows each commit subject whole, and a pin ref that can't be written is warned about once per command (#213, #204, #56).
- `track --path` naming a file says it is a file and names the folder to pass. The hook's refusal of a `.patchbook` that is a link says how to skip the hook once. The `may be stale` note for a block entry no longer says the intent was for a change (#230, #183, #356).
- The `blockTerms` error says what the hook returned (#277), and the advice for removing a vendored copy says to stage `.patchbook/config.toml` (#134).
- A command piped into a reader that stops early, such as `patchbook status | head -1`, used to print an `EPIPE` stack trace and exit 1. Now it drops the output nobody reads and exits with the command's own code (#306).

## 0.0.4

### Update skill waits on its own open pull request and fixes T3 runs

Daily runs of `patchbook-update` and `patchbook-sync-pr.sh` used to open a fresh branch and pull request every day while an earlier update pull request was still waiting for a decision. Step 1 now checks for an open pull request labeled `patchbook-update` or on a `patchbook/upstream-` branch (or an unmerged `patchbook/upstream-` remote branch when `gh` is unavailable), leaves the thread active, and stops with `patchbook-update: needs you: <url> is still open` without syncing or making a worktree. Step 6 labels new update pull requests `patchbook-update` and falls back cleanly if labeling fails (#390, #194).

T3 runs of the update skill now settle the thread on a no-op instead of archiving mid-turn (which aborted the stream before the status line printed and marked the run failed), launch the `delegate_task` reviewer with `mode: "async"` instead of `mode: "wait"` (which T3 caps at 45 seconds), pass absolute `$RUN_WT` paths to the reviewer, guard `git -C "$MAIN_CHECKOUT" pull --ff-only`, and use plain `git add -A` because `patchbook sync` now puts `.patchbook/last-sync.json` in `.patchbook/.gitignore` (#212, #222, #199, #234, #393).

### `sync` catches up stale bases, skips superseded edits, lists conflict paths, and recovers binary edits

When a live `file` edit had a `base` copy behind the current pin, `status` told you to run `sync` while `patchbook sync` returned `Nothing to do.` because the pin had not moved. `sync` now checks live `file` edits even when the upstream tree matches the pin and merges any stale edit through its journal (#377).

A `file` edit on an upstream path that a later `replace` or `delete` superseded (and that no `copy` or `move` still reads) is now skipped by `sync`, `status`, and `build`, matching how copy-destination edits work (#378). `sync` now lists each conflicted path and change under its summary line (#375), and upstream binary changes to a `file` edit now update `base` and keep `ours` with a warning showing how to take upstream's file with `patchbook record`, instead of trapping `status` in an unrecoverable stale loop (#374, #396).

### Inherited upstream conflict markers pass `status` and `build`, and bare CRLF markers are caught

An unchanged upstream file whose own text quotes merge conflict markers used to fail `patchbook status` and `patchbook build` with `conflict marker in the output`. Output checks now compare against the upstream or `base` reference file, so markers that upstream already holds pass while newly introduced markers still fail (#360, #266). The conflict-marker pattern also matches bare CRLF lines (`<<<<<<<\r` and `>>>>>>>\r`), closing a gap in `status`, `build`, and the commit hook (#361, #395).

### Commit hook ignores stray untracked files in `changes/` and handles bad UTF-8 in lock history

An untracked file such as `.DS_Store` inside `.patchbook/changes/` or `.patchbook/blocks/` used to block every hooked commit. The hook now filters untracked files under those folders to files the build reads (`CHANGE.md`, `base/**/*.pb`, `ours/**/*.pb`, and `.entries`), so stray files neither block commits nor get staged (#363). Reading historical pins from `git log` for `.patchbook/upstream.lock` now decodes leniently instead of crashing with a `TypeError` when an older commit held invalid UTF-8 (#364, #394).

### A failed track can be retried, and a missing change copy gets a message

When `patchbook track` failed after its sync, such as when `.patchbook/config.toml` couldn't be written, it left the new upstream's pin in `upstream.lock` and its vendored copy behind. Running it again with another URL was then refused, because the vendored copy it left behind was in the way. Now a failed track puts the lock, the vendored copy and the config back as they were, and the same name can be tracked again.

`patchbook sync` used to stop with a stack trace when a change's `base/<file>.pb` or `ours/<file>.pb` was missing. Now it fails with a `patchbook:` message that names each change, file and missing copy, both copies when both are gone, and changes nothing. Restore the copies, or remove the edit from the change, and sync again (#10).

### An edited copy keeps following upstream

Copy an upstream file, commit so `record` writes `copy skills/a -> skills/b`, then edit `skills/b/SKILL.md` and commit. `record` and the commit hook used to write `replace skills/b/SKILL.md`, a frozen copy, so `skills/b` missed every later upstream change to `skills/a`, and `status` said nothing. Now they write `file skills/b/SKILL.md`, a file edit on the copy's own path whose base is upstream's `skills/a/SKILL.md`. `sync` merges upstream's changes to `skills/a` into it. An upstream change that overlaps your edit is a conflict, which `sync` reports and `status`, `build` and the commit hook refuse, as for any file edit. `skills/a` still builds from upstream, without your edit. The file edit applies where the `replace` did in the series, so a later hand-written `copy` or `move` of `skills/b` still builds your edit, and `record` writes it only into the change with the `copy` or a later one. An edited rename of a file that a copy still builds from is now `move` plus a `file` edit on the new path, where it was `delete` plus `add`. Once a copy has its own file edit, an edit to its source is a `file` edit as well, where it was a `replace`. Deleting the edited copy takes its file edit out of the change and records a `delete`, unless a later copy or move reads it, when the edit stays. An edited copy that isn't text, or whose source upstream makes binary, keeps your bytes and builds, as the `replace` did, since `sync` merges only text. `sync` then moves its base to upstream's file, lists it in `replacedUpstreamChanged` and says on stderr that it kept yours. To take upstream's file instead, write it over the copy and run `patchbook record`. A copy's file edit now needs its base copy, and `status` and `build` refuse and name the change and the missing copy when it is gone, where the `replace` built the frozen copy without one. A copy recorded as a `replace` before this release stays one (#317).

### A partial commit can't move the upstream pin without its vendored copy

`git commit -- note.txt .patchbook/upstream.lock` after a `patchbook sync` used to commit the new pin and leave the vendored copy at the old one, and a clone's `status` then failed with `vendor/extra (tree ...) differs from the pin`. The hook now refuses that commit before it records or builds anything, and names the upstream, the lock and the vendor folder. Add the lock and the folder to the paths you name, or run `git add` on the lock, and on the file it points to when it is a link, and make a full commit, where the hook stages the pinned copy. When the lock is a link to a file in the repo, name that file too. When git doesn't know a path yet, such as the folder of a first vendoring, the message says to `git add` it first, since `git commit -- <path>` fails on a path git doesn't know. A refused commit leaves HEAD, your index and your working files as they were. A partial commit that doesn't move the pin, such as one that only names `note.txt`, is not refused by this check, including when HEAD's lock is a link that leads out of the repo. A copy that differs from the pin still gets the message that it differs from the pin. The message for an unstaged `upstream.lock` gives the same advice. It names the lock, the file a linked lock points to, the copies, and any other unstaged build input, where it said that naming the lock alone was enough (#227).

### Resolve change conflicts before committing

After a conflicted `patchbook sync`, the commit hook now refuses the commit and names the change's `ours/<file>.pb` to resolve. Previously it warned and committed the conflict markers. The check covers every change, including a copy hidden by a later edit, and patched paragraph entries. Resolve the markers in the named file, stage it, and commit again. A refused commit leaves HEAD, the index and the working files unchanged. If recording staged output would introduce markers, the hook restores that recording, refuses the commit and names the staged file to fix (#276).

Markers that upstream itself holds don't stop a commit. For a copy that the last sync reported as conflicted in `.patchbook/last-sync.json`, the hook refuses while the copy holds a conflict block, from a `<<<<<<<` line through the next `>>>>>>>` line, that its base copy holds fewer times. So it catches the conflict even when upstream's file holds marker text of its own. That holds only until the sync is committed, meaning HEAD's `upstream.lock` pins the report's `to` commit for that upstream. Once you have resolved the copy and committed, a later edit inside upstream's literal block commits as before. For any other copy, or for every copy when `last-sync.json` is missing or can't be read, it refuses only when the copy holds more marker lines than its base copy. A HEAD with no commit, no `upstream.lock`, an `upstream.lock` that is a link or doesn't parse, or no entry for that upstream pins nothing, so a listed copy gets the block rule. It refuses a paragraph entry whose patched text holds more marker lines than its upstream text.

### `status` reports unrecorded output and stray entries in `changes/`

`status` said "no problems" while `build` refused output files that were edited, added or deleted by hand since the last build, including a paragraph edit that `record` skipped. Now `status` lists each one as `unrecorded <path>` and exits 1, and `status --json` carries the same problems. Run `patchbook record` to keep the edits, or edit the block entries when `record` skips the paragraph. An output that is only behind the patchbook stays a note and exits 0 (#255).

`status` also reports every entry in `.patchbook/changes/` that the series doesn't list and that holds no `CHANGE.md`: an ours-only or empty folder, a plain file, a dotfile or a bad name. Its wording matches `record`'s. Only `status` changes. `record`, `build`, `skill install` and the commit hook treat these entries as before, so an ignored `.DS_Store` in `changes/` doesn't block a record or a commit (#106).

### A failed model call no longer leaves new paragraph entries without an intent

When the model failed, `record` and the commit hook wrote a new paragraph entry with an empty intent. `status` reported the entry as a problem, and `build` refused until you ran `patchbook intent`. Now patchbook writes the entry's intent from the paragraph edit and labels it `intent (by patchbook):` in the entries file, as it does for a change, so the build goes ahead:

```
$ PATCHBOOK_PROVIDER=none patchbook record
entry    dup.md [79aeaf7ba450] added
entry    dup.md [230d8358dc8e] added
intent   by patchbook for dup.md [79aeaf7ba450], dup.md [230d8358dc8e] (intent.provider is none). To replace them, run `patchbook intent` or edit their lines to `intent: <yours>`
$ patchbook status
note      dup.md [79aeaf7ba450]: patchbook wrote its intent from the paragraph edit. To replace it, run `patchbook intent` or edit its line to `intent: <yours>`
note      dup.md [230d8358dc8e]: patchbook wrote its intent from the paragraph edit. To replace it, run `patchbook intent` or edit its line to `intent: <yours>`
4 edits apply at up 123ec94; no problems
```

The intent names the start of upstream's paragraph and says whether the edit rewrote or deleted it, as in `Rewrites the paragraph that starts "body" in dup.md.`, so descriptions can coincide, as when paragraphs of one file start alike, and the hash in each entry's label tells the paragraphs apart. `patchbook intent` replaces it through the model, or you can rewrite the line as `intent: ...`. A later record that edits the same paragraph with no model writes it again, unless you give an intent with `--intent` or `PATCHBOOK_INTENT`, which replaces it as it fills an empty one. An entry whose intent someone wrote keeps its intent. An entry that already has an empty intent still keeps it empty after a failed model call (#349) (#331).

### Hook manager lines paste into your existing config

`patchbook hook install` prints the lines to add to a lefthook or pre-commit config. Pasted as printed, they broke some configs: a four-space lefthook YAML, pre-commit's own `sample-config` layout with items at column 0, and lefthook JSON where another hook holds the `commands` all failed to validate. It now reads the config, writes the lines in its indent, and says where they go: at the end of the file, directly below a line, or as the first member of a JSON object with its comma. Patchbook also runs first in lefthook when another command has priority 1 or the hook uses `jobs`. The `post-merge`, `post-checkout` and `post-rewrite` lines for lefthook and pre-commit are now a command or a hook in the config, not shell to paste into a script. Patchbook recognizes its own hook, whatever the entry is named, when it is the lines it printed or a bare `patchbook hook run` that nothing skips or limits to some files. In lefthook the bare call may end in `|| exit 1` or `|| true`. In pre-commit the hook must run at the commit stage, set on the hook or inherited from `default_stages`, and have no `args`, which pre-commit adds to the entry and patchbook rejects. Text that only mentions the call, such as an `echo`, gets the lines printed, and so does an unrelated entry named `patchbook`, which is named in the by-hand merge instead of leaving you with nothing. The pre-commit entry has `stages: [commit]` so it records on a commit and not after a merge. That spelling works on every pre-commit version, but pre-commit 4 warns on each commit that `commit` is a deprecated stage name. From pre-commit 3.2 you can silence the warning by writing `stages: [pre-commit]`, which pre-commit 3.1 and older reject (#126).

### `--path .` names the upstream root

`patchbook init --path .` and `patchbook track --path .` failed with git's raw `rev-parse` text. Now `.`, `./` and `./sub/` mean the upstream root or `sub`, so `--path .` is the same as leaving `--path` out, and `.` never becomes the upstream's name. A path that climbs out with `..` is refused before anything is written, with `--path "../x" must name a folder inside the upstream, not one that climbs out with ..` (#233).

### Messages no longer print an upstream remote's password

With an upstream remote like `https://user:pw@example.com/x.git`, commands that reach the remote, such as `check` and `sync`, printed `user:pw@` in the remote's label, in git's error output and in config errors. These messages now drop the user name and password from the URL, as other messages already did (#214).

### `record --intent` fills an empty paragraph-entry intent

`record --intent` said a paragraph entry was `updated` but left its intent empty, so `status` reported the entry and `build` refused. Now `--intent` fills an empty intent as it does for a new entry. An intent that someone wrote stays as it was (#254).

### Skip checkout builds when the inputs stay the same

The post-checkout hook now compares the old and new commits before it rebuilds. It skips the build when `.patchbook` and configured placeholder files are unchanged, including placeholder files inside the output. Missing revisions, custom build hooks, vendored upstreams and linked inputs still trigger a build. Existing patchbook-owned checkout hooks and hook-manager snippets are upgraded when hooks are installed (#338).

### Branches that each record a change merge without a conflict

Two branches that each recorded a change conflicted in `.patchbook/series` and `.patchbook/build.lock`, even when the changes touched unrelated files, because every record and build writes both files. `init` and `clone` now write `.patchbook/.gitattributes`, which tells git to merge `series` and `build.lock` with its built-in `union` driver, so a merge keeps both sides' lines and needs no git config. `build` adds the file to a fork that lacks it, and the next commit stages it. After the merge, run `patchbook build`: the unioned `build.lock` can list a path twice until it rewrites the lock (#334).

```
$ git merge b2
Auto-merging .patchbook/build.lock
Auto-merging .patchbook/series
Merge made by the 'ort' strategy.
```

### A conflicted `build.lock` or `series` is reported

`status` said "no problems" when only `build.lock` had conflict markers, because every marker line was read as a lock entry (`<<<<<<< HEAD` as a path `HEAD`, `=======` as an empty path), and `build` read the same lock without a word. A marker is no longer an entry. `status` reports it, and `build` rewrites the lock:

```
$ patchbook status
conflict  build.lock: has merge conflict markers; run `patchbook build` to rewrite it
```

In `series`, `status` reports one conflict instead of an invalid change name for each marker line, and `build` and the commit hook refuse until you keep both sides' names:

```
conflict  series: has a merge conflict; keep both sides' change names, then run `patchbook build`
```

(#334)

### A plain `git pull`, `git checkout` or `git rebase` rebuilds the output

Patchbook installed only a pre-commit hook. After a pull, a branch checkout or a rebase brought in changed `.patchbook` data, the built files stayed as they were until the next commit or `patchbook build`, and `status` said nothing. Now `clone`, `init`, `build` and `hook install` also install `post-merge`, `post-checkout` and `post-rewrite` hooks that run `patchbook hook build`. It rebuilds the output and `build.lock`, quietly unless a file changed. `post-checkout` builds for a branch checkout, not `git checkout -- <file>`, and `post-rewrite` for a rebase, not an amend. `PATCHBOOK_HOOK=0 git pull` skips them once, and `hook.enabled` turns them off. Husky and Vite+ get the lines in their `post-*` scripts, and lefthook, the pre-commit framework or a hook of your own get the lines to add, as for pre-commit. Git ignores a post hook's exit code, so a build that can't run, such as one that finds problems or hand edits it won't overwrite, says why and leaves the git command done (part 1 of #303).

```
$ git pull
patchbook: rebuilt 1 file from extra a86baa4, up 3635d41
```

`status` also notes an output that is behind the patchbook, which covers a commit, a sync or a merge that skipped the hooks:

```
$ patchbook status
note      the output is behind the patchbook: skills/x/SKILL.md differs from a build. Run `patchbook build`.
2 edits apply at extra a86baa4, up 3635d41; no problems
```

## 0.0.3

### A new change gets its intent instead of going to `pending`

When a record started a new change, the model had to put the intent under the name it had just chosen for the change. It often put it under the changed paths instead, as on a rename or a commit that touched many files. `record` then couldn't use the reply, put the edits in a change called `pending` with an empty intent, and `build` refused until you ran `patchbook intent`. Now the reply has its own field for the new change's intent, so the model has no key to guess. Replaying real prompts, a one-file rename went from 10 of 10 replies unusable to 0 of 10 (#319).

### The model sees a rename or a copy as one

The intent for a recorded `move` was written from a diff that showed the new path as an added file, listed twice, and never named the old path. A `copy` showed as a whole new file. So the intent described a new skill instead of the rename or where the files came from. Now the model sees the edit line, such as `move skills/a -> skills/a2` or `copy extra/skills/x -> skills/x`, and only what you changed in the file, diffed against the moved file (#320).

### Status and build count every edit

`status` and `build` printed `<n> edits apply`, and `status --json` reported `applied`, but the count left out `add`, `replace`, `delete`, `move` and `copy` edits. A change that vendored a skill with a `copy` edit reported 0. Now the count includes every edit that applies, once, however many outputs it reaches, and a later edit that deletes, replaces or moves its file doesn't undo it: a block entry in a file that a `copy` also writes elsewhere is one edit. A `copy` or `move` of a folder is one edit, as `CHANGE.md` lists it (#321).

### Record names the change and writes its intent when the model can't

When the model failed, as with a reply patchbook can't use, a timeout, no `claude` or `codex` CLI, or `intent.provider = none`, `record` and the commit hook put the edits in a change called `pending` with an empty intent. `status` reported it as a problem, and `build` and the hook's build refused until you ran `patchbook intent`. Now patchbook names the change from its edits and writes an intent that says what they do, so the build goes ahead:

```
$ PATCHBOOK_PROVIDER=none git commit -qm "rename a"
rename-skills-a-to-skills-a2: Renames skills/a to skills/a2. Edits skills/a/SKILL.md.
move     skills/a -> skills/a2
file     a2/SKILL.md
intent   by patchbook for rename-skills-a-to-skills-a2 (intent.provider is none). To replace it, run `patchbook intent rename-skills-a-to-skills-a2` or edit its line to `intent: <yours>`
```

`CHANGE.md` labels that line `intent (by patchbook):`, and `status` lists the change as a note, not a problem. To replace the intent, run `patchbook intent <name>`, or rewrite the line as `intent: ...`. While the model fails, the edits always go to a new change or the one you name, never to an existing change the model would have picked. A new block entry still gets an empty intent, and `build` refuses until `patchbook intent` fills it. A `pending` change that 0.0.1 recorded keeps its name, and its intent stays empty until you fill it or a later record adds to that change.

## 0.0.2

### Record writes a copy for a file copied from upstream

When you copied a file from an upstream into the output, such as a skill from a second upstream tracked at `extra/`, `record` and the commit hook wrote an `add` edit with a frozen copy of the file. The file then never changed with upstream, and `status` reported no problems. Now a new file that builds exactly as an upstream file builds is recorded as a `copy` edit, so `sync` and `build` bring in upstream's changes to it. If you copy a whole folder into a new folder, the edit copies the folder, and a file upstream adds to it later ships too (#307).

```
$ git commit -m "ship x"
ship-extra-s-x: Ship extra's x skill.
copy     extra/skills/x -> skills/x
```

A copy you edit before it is recorded, as when you copy a file and edit it in the same commit, is still recorded as an `add`.

Changes recorded with 0.0.1 keep their `add` lines, so those files still don't follow upstream. To redo one, move the file out of the output and run `patchbook record`, which removes the `add` line and its copy. Then move the file back and run `patchbook record <change>`, which writes a `copy` edit into that change.

### Record writes a move for a renamed file

When you renamed an output file or folder with `git mv`, `record` and the commit hook wrote a `delete` of the old path and an `add` of the new one, with a frozen copy. The renamed file then never changed with upstream, and `status` reported no problems. Now a rename is recorded as a `move` edit, so `sync` and `build` bring in upstream's changes to the renamed file. If you also edited the file, as when you change the `name:` line of a renamed skill, the edit is recorded after the move as a `file` edit or as block entries, and `sync` merges upstream's changes into it (#308).

```
$ git mv skills/a skills/a2
$ sed -i 's/^name: a$/name: a2/' skills/a2/SKILL.md
$ git commit -am "rename a"
ship-a-as-a2: Ship a as a2.
move     skills/a -> skills/a2
file     a2/SKILL.md
```

A rename is still recorded as a `delete` and an `add` when the old and new versions keep, in order, less than half of the non-blank lines of the longer one, or when its edit can't be recorded on the moved file, as in a file whose copy uses placeholders. Renames recorded with 0.0.1 keep their `delete` and `add` lines.

### Intents cover every file in a large record

The model was given the diff cut at 40,000 characters, with no list of paths, so on a large record it never saw the later files and the intent named only the first ones. Now the prompt lists every changed path first, and each file's diff gets its own share of the budget. A long record loses detail in its diffs, never whole files (#309).

### An edit that joins an existing change rewrites its intent

When an edit went to a file an existing change or block entry already owned, the change kept its old intent, which then no longer described it. Now `record` rewrites that intent from the change's whole diff, in the same single model call it already makes. If you gave the intent yourself (`--intent` or `PATCHBOOK_INTENT`), or no model answers, the old intent stays and `record` prints a line naming it:

```
intent   may be stale: <change> (<why>)
```

(#310)

`record` also no longer writes two blank lines after an entry with an empty patched side (#311).

## 0.0.1

The first release.

Install it with `npm install -g @patchbook/cli`. The command it installs is `patchbook`. The package is scoped because npm refused the plain name `patchbook` as too close to an existing package.

### Patchbook checks your config when it loads it

Some configs would build once and then break `status`, `build` or the next commit, so patchbook refuses them when it loads the config. The message names the folder and says what to change. If `init`, `clone` or `track` fails, it writes nothing.

- A `vendor` folder that is its upstream's output folder, holds that output, or sits inside it. The same applies to a `vendor` folder that holds another upstream's output, or holds or sits inside another upstream's `vendor` folder.
- A `mount` at or inside `.patchbook` or `.git`, a `mount` given as an absolute path, or one whose `..` climbs out of the repo. Mounts are normalised, so `./lib` and `x/../lib` both mean `lib`.
- An `[output] to` that is any of these: the repo root; outside the repo; inside `.patchbook`; holding or inside a vendored copy; a link; under a link inside the repo; under a file; or containing a `.git` segment in any case.

If you see one of these messages, change the named `vendor`, `mount` or `[output] to` in `.patchbook/config.toml` as it says, then run `patchbook build`.

### Sync reports a conflict instead of guessing where a paragraph goes

`git merge-file` can misplace a `file` edit once upstream moves paragraphs around. This happens when a file holds the same paragraph more than once, and when the fork deleted a paragraph that upstream then moved. In these cases `sync` reports a **conflict** rather than a clean merge, and `status` and `build` refuse until you resolve it:

- an edit to one copy of a paragraph that the merge would put on another copy or leave out;
- a copy the fork deleted that the merge would bring back;
- a copy the fork inserted that the merge would drop because upstream moved another copy to the same spot;
- a paragraph the fork deleted from any file that the merge would bring back because upstream moved it.

Sync names the file on stderr, and `.patchbook/changes/<change>/ours/<file>.pb` holds both texts between conflict markers. Edit it so the file reads as you mean it, then run `patchbook build`. Sometimes the merge sync refuses would have been right. Sync refuses rather than guess (#286, #294).
