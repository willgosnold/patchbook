import { describe, expect } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { type Run, dedent, permissionTest, sh } from "../helpers";
import { read, tree, snapshot, ForkCase, forkTest, withHook, committedFiles } from "../e2e-fixtures.ts";

import { hookCommit, committed, porcelain, syncAndBuild, inHead, shoutThenSync, headMode, handChange, changeText, outputs, without, editedCopy, upstreamApp } from "./fork-shared.ts";

describe("ForkTest", () => {
  forkTest("commit drops the old name of a file a change follows across an upstream rename", (t) => {
    shoutThenSync(t, () => sh(["git", "mv", "app.txt", "renamed.txt"], { cwd: t.up.path }));
    const change = join(t.fork.path, ".patchbook/changes/shout");
    for (const copy of ["base", "ours"]) renameSync(join(change, copy, "app.txt.pb"), join(change, copy, "renamed.txt.pb"));
    writeFileSync(join(change, "CHANGE.md"), read(join(change, "CHANGE.md")).replaceAll("app.txt", "renamed.txt"));
    sh(["git", "add", "-A"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "repair shout"]);
    expect(inHead(t, "app.txt")).toBe("");
    expect(sh(["git", "show", "HEAD:renamed.txt"], { cwd: t.fork.path }).stdout).toContain("TWO");
    expect(porcelain(t)).toBe("");
    t.pb(["build"], { cwd: t.fork.path });
    expect(porcelain(t)).toBe("");
  });

  forkTest("commit takes a staged mode change and later commits leave it", (t) => {
    chmodSync(join(t.fork.path, "app.txt"), 0o755);
    sh(["git", "add", "app.txt"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "make app.txt executable"]);
    expect(headMode(t, "app.txt")).toBe("100755");
    t.fork.write("notes.txt", "notes\n");
    sh(["git", "add", "notes.txt"], { cwd: t.fork.path });
    const later = hookCommit(t, ["-m", "notes"]);
    expect(later.stderr).not.toContain("built from");
    expect(sh(["git", "show", "--summary", "--format=", "HEAD"], { cwd: t.fork.path }).stdout).not.toContain("app.txt");
    expect(headMode(t, "app.txt")).toBe("100755");
  });

  forkTest("commit records a staged file where upstream adds a program", (t) => {
    t.fork.write("new.sh", "mine\n");
    sh(["git", "add", "new.sh"], { cwd: t.fork.path });
    t.up.write("new.sh", "echo up\n", 0o755);
    t.up.commit("add new.sh");
    t.pb(["sync"], { cwd: t.fork.path });
    sh(["git", "add", ".patchbook"], { cwd: t.fork.path });
    const commit = hookCommit(t, ["-m", "take upstream"]);
    expect(commit.stderr).toContain("file     new.sh");
    expect(sh(["git", "show", "HEAD:new.sh"], { cwd: t.fork.path }).stdout).toBe("mine\n");
  });

  forkTest("commit refuses to build over an intent-to-add file", (t) => {
    t.fork.write("new.sh", "mine\n");
    sh(["git", "add", "-N", "new.sh"], { cwd: t.fork.path });
    t.up.write("new.sh", "echo up\n", 0o755);
    t.up.commit("add new.sh");
    t.pb(["sync"], { cwd: t.fork.path });
    sh(["git", "add", ".patchbook"], { cwd: t.fork.path });
    const commit = hookCommit(t, ["-m", "take upstream"], false);
    expect(commit.code).not.toBe(0);
    expect(commit.stderr).toContain("the build changes these files, which have changes you haven't staged:\n  new.sh");
    expect(t.fork.read("new.sh")).toBe("mine\n");
  });

  forkTest("commit takes a mode change from upstream", (t) => {
    t.up.write("app.txt", t.up.read("app.txt"), 0o755);
    t.up.commit("make app.txt executable");
    t.pb(["sync"], { cwd: t.fork.path });
    sh(["git", "add", ".patchbook"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "take upstream"]);
    expect(sh(["git", "ls-files", "-s", "app.txt"], { cwd: t.fork.path }).stdout).toStartWith("100755 ");
    expect(porcelain(t)).toBe("");
  });

  const lockOf = (t: ForkCase) => join(t.fork.path, ".patchbook/build.lock");

  permissionTest("failed commit leaves the patchbook as it found it", (t) => {
    const series = read(join(t.fork.path, ".patchbook/series"));
    const lock = read(lockOf(t));
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    sh(["git", "add", "app.txt"], { cwd: t.fork.path });
    chmodSync(lockOf(t), 0o444);
    const head = sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout;
    const commit = hookCommit(t, ["-m", "shout"], false);
    expect(commit.code).not.toBe(0);
    expect(sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout).toBe(head);
    expect(existsSync(join(t.fork.path, ".patchbook/changes/shout"))).toBe(false);
    expect(read(join(t.fork.path, ".patchbook/series"))).toBe(series);
    expect(read(lockOf(t))).toBe(lock);
    expect(porcelain(t)).toBe("M  app.txt\n");
  }, ForkCase);

  /** Replaces `.patchbook/<name>` with a committed link to a copy outside the repo, and returns what the copy holds. */
  const linkPatchbook = (t: ForkCase, name: string) => {
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("one", "ONE"));
    sh(["git", "add", "app.txt"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "shout one"]);
    const [inside, outside] = [join(t.fork.path, ".patchbook", name), join(t.tmp, `outside-${name.replaceAll("/", "-")}`)];
    if (!existsSync(inside)) t.fork.write(`.patchbook/${name}/keep`, "kept\n");
    renameSync(inside, outside);
    symlinkSync(outside, inside);
    sh(["git", "add", "-A"], { cwd: t.fork.path });
    sh(["git", "commit", "-q", "-m", `${name} is a link`], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "0" } });
    const held = () => sh(["find", outside, "-type", "f", "-exec", "cat", "{}", "+"], { cwd: t.tmp }).stdout;
    return { held, before: held() };
  };

  const shoutTwo = (t: ForkCase) => {
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    sh(["git", "add", "app.txt"], { cwd: t.fork.path });
    return hookCommit(t, ["-m", "shout"], false);
  };

  for (const name of ["series"]) {
    forkTest(`commit refuses a patchbook ${name} that is a link`, (t) => {
      const { held, before } = linkPatchbook(t, name);
      const commit = shoutTwo(t);
      expect(commit.code).not.toBe(0);
      expect(commit.stderr).toContain(`.patchbook/${name} is a link`);
      expect(commit.stderr).toContain("PATCHBOOK_HOOK=0");
      expect(held()).toBe(before);
      expect(porcelain(t)).toBe("M  app.txt\n");
    });
  }

  for (const [what, path] of [["change folder", "changes/shout"]] as const) {
    forkTest(`commit refuses a ${what} that is a link`, (t) => {
      const { held, before } = linkPatchbook(t, path);
      const commit = shoutTwo(t);
      expect(commit.code).not.toBe(0);
      expect(commit.stderr).toContain(`.patchbook/${path} is a link`);
      expect(commit.stderr).toContain("a copy of what it points to");
      expect(held()).toBe(before);
      expect(porcelain(t)).toBe("M  app.txt\n");
    });
  }

  for (const name of ["upstream.lock"]) {
    forkTest(`commit goes through a patchbook ${name} that is a link`, (t) => {
      const { held, before } = linkPatchbook(t, name);
      expect(shoutTwo(t).code).toBe(0);
      expect(committed(t)).toContain("app.txt");
      expect(held()).toBe(before);
      expect(porcelain(t)).toBe("");
    });
  }

  /** Commits the `shout` change, then plants `link` in its `ours` copy, pointing at `outside` (made here, holding `keep.txt`). */
  const plantInShout = (t: ForkCase, link: string, file: boolean) => {
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("one", "ONE"));
    sh(["git", "add", "app.txt"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "shout one"]);
    const outside = join(t.tmp, "outside");
    if (file) writeFileSync(outside, "keep\n");
    else t.fork.write("../outside/keep.txt", "keep\n");
    symlinkSync(outside, join(t.fork.path, ".patchbook/changes/shout/ours", link));
    sh(["git", "add", "-A"], { cwd: t.fork.path });
    sh(["git", "commit", "-q", "-m", "plant a link"], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "0" } });
    return outside;
  };

  for (const [what, target] of [["the changes folder", "../.."]] as const) {
    forkTest(`commit refuses a recorded folder link to ${what}`, (t) => {
      plantInShout(t, "d.pb", false);
      const link = join(t.fork.path, ".patchbook/changes/shout/ours/d.pb");
      unlinkSync(link);
      t.fork.write("kept/keep.txt", "keep\n");
      symlinkSync(target, link);
      sh(["git", "add", "-A"], { cwd: t.fork.path });
      sh(["git", "commit", "-q", "-m", "point the link into the repo"], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "0" } });
      const before = readdirSync(link);
      t.fork.write("d.pb/x", "payload\n");
      sh(["git", "add", "d.pb/x"], { cwd: t.fork.path });
      const commit = hookCommit(t, ["-m", "add d.pb/x"], false);
      expect(commit.code).not.toBe(0);
      expect(commit.stderr).toContain(".patchbook/changes/shout/ours/d.pb is a link");
      expect(readdirSync(link)).toEqual(before);
      expect(porcelain(t)).toBe("A  d.pb/x\n");
    });
  }

  forkTest("commit refuses to build a copy read through a link copy", (t) => {
    const outside = plantInShout(t, "s.pb", false);
    writeFileSync(join(outside, "key.pb"), "secret\n");
    t.fork.write(".patchbook/changes/shout/CHANGE.md", t.fork.read(".patchbook/changes/shout/CHANGE.md") + "- add s.pb/key\n");
    sh(["git", "add", "-A"], { cwd: t.fork.path });
    sh(["git", "commit", "-q", "-m", "add a copy under the link"], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "0" } });
    const commit = shoutTwo(t);
    expect(commit.code).not.toBe(0);
    expect(commit.stderr).toContain(".patchbook/changes/shout/ours/s.pb is a link, and the copy of s.pb/key sits under it");
    expect(existsSync(join(t.fork.path, "s.pb"))).toBe(false);
    expect(porcelain(t)).toBe("M  app.txt\n");
  });

  forkTest("commit replaces a recorded symlink without changing its target", (t) => {
    const outside = plantInShout(t, "note.txt.pb", true);
    t.fork.write("note.txt", "payload\n");
    sh(["git", "add", "note.txt"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "add note.txt"]);
    expect(read(outside)).toBe("keep\n");
    expect(committed(t)).toContain("note.txt");
    expect(porcelain(t)).toBe("");
  });

  const commitWithoutHook = (t: ForkCase, message: string) => {
    sh(["git", "add", "-A"], { cwd: t.fork.path });
    sh(["git", "commit", "-q", "-m", message], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "0" } });
  };

  const refusesLink = (out: Run, link: string) => {
    expect(out.stderr).toContain(`${link} is a link`);
    expect(out.stderr).toContain("replace the link with a copy of what it points to");
  };

  /** Links `.patchbook/blocks/app.txt.entries` to a file outside the repo, which holds an entry that patches app.txt to OUTSIDE when `patched` is set. */
  const linkEntries = (t: ForkCase, patched: boolean) => {
    const block = t.fork.read("app.txt").replace(/\n$/, "");
    const hash = createHash("sha256").update(block).digest("hex").slice(0, 12);
    const outside = join(t.tmp, "outside.entries");
    writeFileSync(outside, patched ? `=== entry ${hash}\nkind: policy\nrules: \nintent: Planted.\n--- upstream\n${block}\n--- patched\nOUTSIDE\n` : "");
    mkdirSync(join(t.fork.path, ".patchbook/blocks"));
    symlinkSync(outside, join(t.fork.path, ".patchbook/blocks/app.txt.entries"));
    commitWithoutHook(t, "link the entries");
    return outside;
  };

  forkTest("record refuses a linked entries file", (t) => {
    const outside = linkEntries(t, true);
    const before = read(outside);
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    refusesLink(t.pb(["record", "--intent", "Shout two."], { cwd: t.fork.path, code: 1 }), ".patchbook/blocks/app.txt.entries");
    expect(read(outside)).toBe(before);
  });

  forkTest("scaffold refuses a linked entries file", (t) => {
    const outside = linkEntries(t, false);
    appendFileSync(join(t.fork.path, ".patchbook/config.toml"), '\n[[check]]\npattern = "two"\n');
    commitWithoutHook(t, "check two");
    refusesLink(t.pb(["scaffold"], { cwd: t.fork.path, code: 1 }), ".patchbook/blocks/app.txt.entries");
    expect(read(outside)).toBe("");
  });

  for (const [what, path] of [["side folder", "changes/shout/ours"]] as const) {
    forkTest(`record refuses a ${what} that is a link`, (t) => {
      const { held, before } = linkPatchbook(t, path);
      t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
      refusesLink(t.pb(["record", "--intent", "Shout two."], { cwd: t.fork.path, code: 1 }), `.patchbook/${path}`);
      expect(held()).toBe(before);
    });
  }

  forkTest("record refuses a series that is a link", (t) => {
    const { held, before } = linkPatchbook(t, "series");
    t.fork.write("new.txt", "new\n");
    refusesLink(t.pb(["record", "add-new", "--intent", "Add new.txt."], { cwd: t.fork.path, code: 1 }), ".patchbook/series");
    expect(held()).toBe(before);
    expect(existsSync(join(t.fork.path, ".patchbook/changes/add-new"))).toBe(false);
  });

  forkTest("build refuses a build.lock that is a link", (t) => {
    const outside = join(t.tmp, "outside.lock");
    writeFileSync(outside, "kept\n");
    rmSync(join(t.fork.path, ".patchbook/build.lock"));
    symlinkSync(outside, join(t.fork.path, ".patchbook/build.lock"));
    commitWithoutHook(t, "build.lock is a link");
    refusesLink(t.pb(["build", "--force"], { cwd: t.fork.path, code: 1 }), ".patchbook/build.lock");
    expect(read(outside)).toBe("kept\n");
  });

  for (const [what, file] of [["a link", ".patchbook/terms.json"]] as const) {
    forkTest(`build refuses a placeholder file outside the repo through ${what}`, (t) => {
      writeFileSync(join(t.tmp, "outside.json"), '{"secret": "OUTSIDE"}\n');
      if (what === "a link") symlinkSync(join(t.tmp, "outside.json"), join(t.fork.path, file));
      t.fork.write("note.md", "{{term:secret}}\n");
      t.pb(["record", "--intent", "Add a note."], { cwd: t.fork.path });
      appendFileSync(join(t.fork.path, ".patchbook/config.toml"), `\n[placeholders.term]\nfile = "${file}"\n`);
      commitWithoutHook(t, "a placeholder file outside the repo");
      const out = t.pb(["build", "--force"], { cwd: t.fork.path, code: 1 });
      expect(out.stderr).toContain(`[placeholders.term] file "${file}" is outside the repo`);
      expect(t.fork.read("note.md")).not.toContain("OUTSIDE");
    });
  }

  for (const [where, target] of [["into the patchbook", ".patchbook"]] as const) {
    forkTest(`commit refuses an output folder replaced by a link ${where}`, (t) => {
      renameSync(join(t.fork.path, "docs"), join(t.fork.path, "docs.bak"));
      symlinkSync(target, join(t.fork.path, "docs"));
      sh(["git", "add", "-A"], { cwd: t.fork.path });
      const before = { files: tree(t.fork.path), staged: porcelain(t) };
      const commit = hookCommit(t, ["--allow-empty", "-m", "link docs"], false);
      expect(commit.code).not.toBe(0);
      expect(commit.stderr).toContain("docs is a link");
      expect(commit.stderr).toContain("docs/guide.md");
      expect(commit.stderr).not.toContain("fatal");
      expect(tree(t.fork.path)).toEqual(before.files);
      expect(porcelain(t)).toBe(before.staged);
    });
  }

  forkTest("commit ignores an output folder replaced by a link that is not staged", (t) => {
    renameSync(join(t.fork.path, "docs"), join(t.fork.path, "docs.bak"));
    symlinkSync("docs.bak", join(t.fork.path, "docs"));
    hookCommit(t, ["--allow-empty", "-m", "nothing staged"]);
    expect(inHead(t, "docs")).toBe("docs/guide.md\n");
  });

  const FOLDER_TO_FILE = "can't record a folder turned into a file";

  forkTest("record refuses an output folder replaced by a file", (t) => {
    rmSync(join(t.fork.path, "docs"), { recursive: true });
    t.fork.write("docs", "x\n");
    const before = tree(t.fork.path);
    const out = t.pb(["record", "--intent", "Make docs a file."], { cwd: t.fork.path, code: 1 });
    expect(out.stderr).toContain("docs is a file now");
    expect(out.stderr).toContain("docs/guide.md");
    expect(out.stderr).toContain(FOLDER_TO_FILE);
    expect(out.stderr).not.toContain("PATCHBOOK_HOOK");
    expect(tree(t.fork.path)).toEqual(before);
    expect(t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout).toContain("unrecorded docs:");
  });

  forkTest("record takes a folder that upstream turned into a file", (t) => {
    t.up.write("deep/er/one.txt", "one\n");
    t.up.commit("add a nested folder");
    t.pb(["sync"], { cwd: t.fork.path });
    t.pb(["build"], { cwd: t.fork.path });
    rmSync(join(t.up.path, "deep/er"), { recursive: true });
    t.up.write("deep/er", "now a file\n");
    t.up.commit("deep/er is a file");
    t.pb(["sync"], { cwd: t.fork.path });
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    const out = t.pb(["record", "--intent", "Shout two."], { cwd: t.fork.path });
    expect(out.stderr).not.toContain(FOLDER_TO_FILE);
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
  });

  permissionTest("failed commit puts back the lock it rebuilt when nothing was recorded", (t) => {
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("five", "FIVE"));
    t.up.commit("shout five");
    t.pb(["sync"], { cwd: t.fork.path });
    sh(["git", "add", ".patchbook"], { cwd: t.fork.path });
    const lock = read(lockOf(t));
    sh(["git", "write-tree"], { cwd: t.fork.path });
    const objects = join(t.fork.path, ".git/objects");
    const dirs = () => sh(["find", objects, "-type", "d"], { cwd: t.tmp }).stdout.split("\n").filter(Boolean);
    for (const d of dirs()) chmodSync(d, 0o555);
    try {
      expect(hookCommit(t, ["-m", "take upstream"], false).code).not.toBe(0);
    } finally {
      for (const d of dirs()) chmodSync(d, 0o755);
    }
    expect(read(lockOf(t))).toBe(lock);
    expect(t.fork.read("app.txt")).not.toContain("FIVE");
  }, ForkCase);

  const unguardedHook = `#!/bin/sh
# Installed by patchbook v2. On each commit, it records hand edits to the build output in the
# patchbook, rebuilds, and stages both. Skip it once with: PATCHBOOK_HOOK=0 git commit
[ "$PATCHBOOK_HOOK" = 0 ] && exit 0
if command -v patchbook >/dev/null; then exec patchbook hook run; fi
echo "patchbook isn't installed, so this commit doesn't record hand edits." >&2
`;

  forkTest("hook without the patchbook check is rewritten", (t) => {
    const hook = join(t.fork.path, ".git/hooks/pre-commit");
    writeFileSync(hook, unguardedHook, { mode: 0o755 });
    expect(t.pb(["status", "--json"], { cwd: t.fork.path }).stderr).not.toContain("is another tool's hook");
    expect(read(hook)).toBe(unguardedHook);
    expect(t.pb(["hook", "install"], { cwd: t.fork.path }).stderr).toContain("updated");
    expect(read(hook)).toContain(".patchbook/config.toml");
    expect(read(hook)).not.toBe(unguardedHook);
    expect(t.pb(["hook", "install"], { cwd: t.fork.path }).stderr).toBe("");
  });

  forkTest("hook someone added lines to is left alone, and gets the lines to add only once it stops calling patchbook", (t) => {
    const hook = join(t.fork.path, ".git/hooks/pre-commit");
    const edited = unguardedHook + "other-tool --check || exit $?\n";
    writeFileSync(hook, edited, { mode: 0o755 });
    expect(t.pb(["build"], { cwd: t.fork.path }).stderr).not.toContain("patchbook:");
    expect(t.pb(["status", "--json"], { cwd: t.fork.path }).stderr).not.toContain("patchbook:");
    expect(read(hook)).toBe(edited);
    expect(t.pb(["hook", "install"], { cwd: t.fork.path }).stderr).not.toContain("patchbook hook run");
    expect(read(hook)).toBe(edited);
    writeFileSync(hook, "#!/bin/sh\nother-tool --check || exit $?\n", { mode: 0o755 });
    expect(t.pb(["hook", "install"], { cwd: t.fork.path }).stderr).toContain("is another tool's hook; add `patchbook hook run`");
  });

  forkTest("a core.hooksPath elsewhere gets the lines to add", (t) => {
    sh(["git", "config", "core.hooksPath", ".githooks"], { cwd: t.fork.path });
    const install = t.pb(["hook", "install"], { cwd: t.fork.path }).stderr;
    expect(install).toContain(".githooks/pre-commit");
    expect(install).toContain("patchbook hook run");
    expect(existsSync(join(t.fork.path, ".githooks"))).toBe(false);
    Object.assign(t.env, { PATCHBOOK_HOOK: "1" });
    expect(t.pb(["status"], { cwd: t.fork.path }).stderr).toContain(".githooks/pre-commit");
    t.fork.write(".githooks/pre-commit", "patchbook hook run || exit 1\n", 0o755);
    const added = t.pb(["status"], { cwd: t.fork.path, code: 1 });
    expect(added.stdout).toContain("unrecorded .githooks/pre-commit");
    expect(added.stderr).not.toContain(".githooks/pre-commit");
  });

  forkTest("a setting comes from the default, the user config, the project config, then the environment, in that order", (t) => {
    const project = join(t.fork.path, ".patchbook/config.toml");
    writeFileSync(project, "# my settings\n" + read(project));
    expect(t.config(["intent.provider"])).toMatch(/"claude" .*default/);
    t.config(["intent.provider", "codex"]);
    t.config(["intent.model", "gpt-6-sol"]);
    expect(t.config(["intent.model"])).toMatch(/"gpt-6-sol" .*user/);
    // The project picks another provider, so the user's codex model doesn't apply.
    t.config(["--project", "intent.provider", "claude"]);
    expect(t.config(["intent.provider"])).toMatch(/"claude" .*project/);
    expect(t.config(["intent.model"])).toMatch(/"claude-haiku-5-5" .*default/);
    expect(read(project)).toContain("# my settings");
    // An env var beats both.
    expect(t.config(["intent.provider"], { PATCHBOOK_PROVIDER: "codex" })).toMatch(/"codex" .*env/);
    t.config(["--project", "--unset", "intent.provider"]);
    expect(t.config(["intent.model"])).toContain('"gpt-6-sol"');
    expect(t.pb(["config", "--project", "store.path", "/x"], { cwd: t.fork.path, code: 1 }).stderr)
      .toContain("can only be set in the user config");
  });

  forkTest("config changes a dotted key or inline table in place", (t) => {
    const project = join(t.fork.path, ".patchbook/config.toml");
    const original = read(project);
    for (const on of ["hook.enabled = true"]) {
      const before = original.replaceAll('layout = "fork"\n', `layout = "fork"\n${on}\n`);
      writeFileSync(project, before);
      t.config(["--project", "hook.enabled", "false"]);
      expect(t.config(["hook.enabled"], { PATCHBOOK_HOOK: "" })).toMatch(/false .*project/);
      expect(read(project)).toBe(before.replaceAll(on, on.replaceAll("true", "false")));
    }
  });

  forkTest("config refuses to edit a setting whose section is not a table", (t) => {
    const project = join(t.fork.path, ".patchbook/config.toml");
    const before = read(project).replaceAll('layout = "fork"\n', 'layout = "fork"\nhook = true\n');
    writeFileSync(project, before);
    expect(t.pb(["config", "--project", "hook.enabled", "false"], { cwd: t.fork.path, code: 1 }).stderr)
      .toContain("hook in the config must be a table, as in [hook]");
    expect(read(project)).toBe(before);
  });

  forkTest("config set and unset keep the rest of a commented file", (t) => {
    const user = join(t.tmp, "config/patchbook/config.toml");
    mkdirSync(join(t.tmp, "config/patchbook"), { recursive: true });
    const before = dedent(`
      # my patchbook settings
      [start]
      # agents I install for, by machine
      by_host = [
        ["laptop", "claude-code"],
        ["server", "codex"],
      ]
      agents = ["claude-code"] # for now

      [intent]
      model = "claude-haiku-5-5"
    `);
    writeFileSync(user, before);
    t.config(["start.agents", "codex"]);
    expect(t.config(["start.agents"])).toMatch(/\["codex"\] .*user/);
    expect(read(user)).toBe(before.replaceAll('agents = ["claude-code"] # for now', 'agents = ["codex"] # for now'));
    t.config(["--unset", "start.agents"]);
    expect(t.config(["start.agents"])).toMatch(/\["claude-code", "codex"\] .*default/);
    expect(read(user)).toBe(before.replaceAll('agents = ["claude-code"] # for now\n', ""));
  });

  forkTest("config replaces a value that spans lines", (t) => {
    const user = join(t.tmp, "config/patchbook/config.toml");
    mkdirSync(join(t.tmp, "config/patchbook"), { recursive: true });
    writeFileSync(user, '[start]\nagents = [\n  "claude-code",\n  "codex",\n]\n');
    t.config(["start.agents", "codex"]);
    expect(t.config(["start.agents"])).toMatch(/\["codex"\] .*user/);
    expect(Bun.TOML.parse(read(user))).toEqual({ start: { agents: ["codex"] } });
  });

  forkTest("config unset refuses rather than drop a comment", (t) => {
    const user = join(t.tmp, "config/patchbook/config.toml");
    mkdirSync(join(t.tmp, "config/patchbook"), { recursive: true });
    const before = "[hook]\n# about enabled\nenabled.x = 1\n";
    writeFileSync(user, before);
    const out = t.pb(["config", "--unset", "hook.enabled"], { cwd: t.fork.path, code: 1 });
    expect(out.stderr).toContain(`can't change hook.enabled in ${user} safely: the TOML library would drop the comment "# about enabled"`);
    expect(read(user)).toBe(before);
  });

  forkTest("a config with an integer too big for Bun says so in either scope", (t) => {
    const user = join(t.tmp, "config/patchbook/config.toml");
    const project = join(realpathSync(t.fork.path), ".patchbook/config.toml");
    mkdirSync(join(t.tmp, "config/patchbook"), { recursive: true });
    const big = "[other]\nbig = 9007199254740993\n";
    writeFileSync(user, big);
    for (const args of [["config", "intent.model", "x"], ["config", "--unset", "start.agents"], ["config", "intent.model"]]) {
      const out = t.pb(args, { cwd: t.fork.path, code: 1 });
      expect(out.stderr).toContain(`${user} holds an integer`);
      expect(out.stderr).toContain("Bun can't represent");
      expect(out.stderr).not.toContain("isn't valid TOML");
    }
    expect(read(user)).toBe(big);
    unlinkSync(user);
    const before = read(project);
    writeFileSync(project, before + big);
    for (const args of [["config", "--project", "hook.enabled", "false"], ["config", "--project", "--unset", "hook.enabled"], ["status"], ["build"]]) {
      const out = t.pb(args, { cwd: t.fork.path, code: 1 });
      expect(out.stderr).toContain(`${project} holds an integer`);
      expect(out.stderr).toContain("Bun can't represent");
      expect(out.stderr).not.toContain("isn't valid TOML");
    }
    expect(read(project)).toBe(before + big);
  });

  forkTest("config starts a user config that does not exist", (t) => {
    const user = join(t.tmp, "config/patchbook/config.toml");
    t.config(["--unset", "start.agents"]);
    expect(existsSync(user)).toBe(false);
    t.config(["start.agents", "codex"]);
    expect(read(user)).toBe('[start]\nagents = ["codex"]\n');
    expect(t.config(["start.agents"])).toMatch(/\["codex"\] .*user/);
  });

  forkTest("config writes the user config inside a book that fails to load", (t) => {
    const user = join(t.tmp, "config/patchbook/config.toml");
    const config = join(t.fork.path, ".patchbook/config.toml");
    writeFileSync(config, read(config).replaceAll('layout = "fork"', 'layout = "bogus"'));
    const broken = t.pb(["status"], { cwd: t.fork.path, code: 1 }).stderr;
    expect(broken).toContain("bogus");
    expect(t.pb(["config", "intent.model", "fake-x"], { cwd: t.fork.path }).stdout).toContain("intent.model");
    expect((Bun.TOML.parse(read(user)) as { intent: { model: string } }).intent.model).toBe("fake-x");
    t.pb(["config", "--unset", "intent.model"], { cwd: t.fork.path });
    expect(read(user)).not.toContain("fake-x");
    for (const args of [["config"], ["config", "intent.model"], ["config", "--project", "intent.model", "p-x"]]) {
      const out = t.pb(args, { cwd: t.fork.path, code: 1 });
      expect(out.stderr).toBe(broken);
    }
    expect(read(config)).not.toContain("p-x");
  });

  forkTest("a user config that is not TOML is named in the error", (t) => {
    const user = join(t.tmp, "config/patchbook/config.toml");
    mkdirSync(join(t.tmp, "config/patchbook"), { recursive: true });
    writeFileSync(user, "start.agents = [\n");
    for (const args of [["config"], ["config", "intent.model"], ["config", "intent.model", "x"]]) {
      const out = t.pb(args, { cwd: t.fork.path, code: 1 });
      expect(out.stderr).toContain(`${user} isn't valid TOML`);
      expect(out.stderr).not.toContain("SyntaxError");
      expect(out.stderr).not.toContain("    at ");
    }
    expect(read(user)).toBe("start.agents = [\n");
  });

  forkTest("a commit records nothing while hook.enabled is false in the project config", (t) => {
    t.config(["--project", "hook.enabled", "false"]);
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    sh(["git", "commit", "-qam", "shout"], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "" } });
    expect(existsSync(join(t.fork.path, ".patchbook/changes/shout"))).toBe(false);
  });

  forkTest("build refuses to overwrite hand edits", (t) => {
    t.recordFeature();
    t.fork.write("app.txt", "hand edit\n");
    t.pb(["build"], { cwd: t.fork.path, code: 1 });
    t.pb(["build", "--force"], { cwd: t.fork.path });
    expect(t.fork.read("app.txt")).toContain("TWO");
  });

  forkTest("record deleting the output of a replace moves the deletion into the new change", (t) => {
    handChange(t, "rep", "Replace the guide.", ["replace docs/guide.md"], { "docs/guide.md": "replaced\n" });
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("docs/guide.md")).toBe("replaced\n");
    const before = outputs(t);
    t.fork.rm("docs/guide.md");
    const out = t.pb(["record", "dropguide", "--intent", "Drop the guide."], { cwd: t.fork.path });
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
    expect(outputs(t)).toEqual(without(before, "docs/guide.md"));
    expect(changeText(t, "rep")).not.toContain("replace");
    expect(changeText(t, "rep")).toContain("intent: Replace the guide.");
    expect(existsSync(join(t.fork.path, ".patchbook/changes/rep/ours/docs/guide.md.pb"))).toBe(false);
    expect(changeText(t, "dropguide")).toContain("intent: Drop the guide.");
    expect(changeText(t, "dropguide")).toContain("- delete docs/guide.md");
    expect(read(join(t.fork.path, ".patchbook/series"))).toBe("rep\ndropguide\n");
    expect(out.stdout).toBe("delete   docs/guide.md (replace removed from rep)\n");
  });

  forkTest("status and build count add, replace, copy, move and delete edits, a folder copy as one", (t) => {
    handChange(t, "all", "Every kind.", [
      "add notes/n.txt",
      "replace docs/guide.md",
      "copy docs -> manual/docs",
      "move bin -> tools",
      "delete app.txt",
    ], { "notes/n.txt": "new\n", "docs/guide.md": "mine\n" });
    const status = t.pb(["status", "--json"], { cwd: t.fork.path });
    expect(JSON.parse(status.stdout)).toMatchObject({ applied: 5, problems: [] });
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("5 edits apply");
    expect(t.pb(["build"], { cwd: t.fork.path }).stdout).toContain("with 5 edits");
  });

  forkTest("status does not count a structure edit that does not apply", (t) => {
    handChange(t, "gone", "Gone.", ["delete missing.txt", "copy missing -> there"]);
    const status = t.pb(["status"], { cwd: t.fork.path, code: 1 });
    expect(status.stdout).toContain("0 edits apply");
  });

  forkTest("record unadd that empties the named change saves it and keeps it", (t) => {
    t.fork.write("extra.txt", "ours\n");
    t.pb(["record", "ch", "--intent", "Add extra."], { cwd: t.fork.path });
    t.pb(["build"], { cwd: t.fork.path });
    const before = outputs(t);
    t.fork.rm("extra.txt");
    const out = t.pb(["record", "ch"], { cwd: t.fork.path });
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
    expect(outputs(t)).toEqual(without(before, "extra.txt"));
    expect(changeText(t, "ch")).toBe("# ch\n\nintent: Add extra.\n\nedits:\n");
    expect(existsSync(join(t.fork.path, ".patchbook/changes/ch/ours/extra.txt.pb"))).toBe(false);
    expect(read(join(t.fork.path, ".patchbook/series"))).toBe("ch\n");
    expect(out.stdout).toBe("unadd    extra.txt (from ch)\n");
  });

  // What deleting the output of a move or a copy does, for upstream's file and for a file a change added.
  const MOVES: { name: string; edit: string; added: boolean; gone: string }[] = [
    { name: "record deleting the destination of a move of an upstream file", edit: "move docs/guide.md -> manual/guide.md", added: false, gone: "manual/guide.md" },
    { name: "record deleting the source of a copy of an upstream file", edit: "copy docs/guide.md -> manual/guide.md", added: false, gone: "docs/guide.md" },
  ];
  for (const { name, edit, added, gone } of MOVES) {
    forkTest(name, (t) => {
      if (added) handChange(t, "addn", "Add n.", ["add notes/n.txt"], { "notes/n.txt": "new\n" });
      handChange(t, "mv", "Move or copy it.", [edit]);
      t.pb(["build"], { cwd: t.fork.path });
      const before = outputs(t);
      expect(before[gone]).toBeDefined();
      t.fork.rm(gone);
      const out = t.pb(["record", "dropit", "--intent", "Drop it."], { cwd: t.fork.path });
      expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
      t.pb(["build"], { cwd: t.fork.path });
      expect(outputs(t)).toEqual(without(before, gone));
      expect(changeText(t, "dropit")).toContain(`- delete ${gone}`);
      expect(changeText(t, "mv")).toContain(`- ${edit}`);
      if (added) expect(changeText(t, "addn")).toContain("- add notes/n.txt");
      expect(out.stdout).toBe(`delete   ${gone}\n`);
    });
  }

  // #28: identical paragraphs, CRLF files, and edits to the outputs of a copy.
  const DUP = "# Title\n\nExample:\n\nfirst body\n\nExample:\n\nsecond body\n";
  const upstreamFile = (t: ForkCase, path: string, text: string): void => {
    writeFileSync(join(t.up.path, path), text);
    t.up.commit(`add ${path}`);
    syncAndBuild(t);
  };
  const keepEntry = (t: ForkCase, rel: string, hash: string, text: string): void => {
    mkdirSync(join(t.fork.path, ".patchbook/blocks"), { recursive: true });
    writeFileSync(join(t.fork.path, `.patchbook/blocks/${rel}.entries`),
      `=== entry ${hash}\nkind: keep\nrules: \nintent: Keep it.\n--- upstream\n${text}\n--- patched\n${text}\n`);
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("entries");
  };

  forkTest("commit records an edit to one of two identical paragraphs", (t) => {
    upstreamFile(t, "dup.md", DUP);
    keepEntry(t, "dup.md", "79aeaf7ba450", "# Title");
    const edited = DUP.replaceAll("Example:\n\nsecond", "Example 2:\n\nsecond");
    writeFileSync(join(t.fork.path, "dup.md"), edited);
    sh(["git", "add", "dup.md"], { cwd: t.fork.path });
    const commit = sh(["git", "commit", "-qm", "number it"], { cwd: t.fork.path, env: { ...withHook(t), PATCHBOOK_INTENT: "Number the second example." } });
    expect(commit.stdout + commit.stderr).toContain("entry    dup.md [872887e563e7 2 of 2 between 9eae27830b75] added\n");
    expect(committedFiles(t.fork)).toContain(".patchbook/blocks/dup.md.entries");
    expect(read(join(t.fork.path, ".patchbook/blocks/dup.md.entries"))).toContain(
      "=== entry 872887e563e7 2 of 2 between 9eae27830b75\nkind: policy\nrules: \nintent: Number the second example.\n--- upstream\nExample:\n--- patched\nExample 2:\n");
    expect(t.pb(["blocks", "dup.md"], { cwd: t.fork.path }).stdout).toContain("=== line 3 [872887e563e7 1 of 2 between 4734623e8873]\nExample:\n\n=== line 5");
    expect(t.pb(["blocks", "dup.md"], { cwd: t.fork.path }).stdout).toContain("=== line 7 [872887e563e7 2 of 2 between 9eae27830b75]\nExample:\n\n=== line 9");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("dup.md")).toBe(edited);
  });

  const SAS = "# Title\n\nOne.\n\nTwo.\n\nS\n\nA\n\nS\n\nB\n\nS\n";
  const editMiddleS = (t: ForkCase): void => {
    upstreamFile(t, "r.md", SAS);
    keepEntry(t, "r.md", "79aeaf7ba450", "# Title");
    writeFileSync(join(t.fork.path, "r.md"), SAS.replaceAll("A\n\nS\n\nB", "A\n\nX\n\nB"));
    expect(t.pb(["record", "x", "--intent", "Say X between A and B."], { cwd: t.fork.path }).stdout).toStartWith("entry    r.md [8de0b3c47f11 2 of 3");
    t.fork.commit("x");
  };

  forkTest("an occurrence entry orphans when upstream moves what lies around it", (t) => {
    editMiddleS(t);
    t.up.write("r.md", "# Title\n\nOne.\n\nTwo.\n\nS\n\nA\n\nB\n\nS\n\nS\n");
    t.up.commit("move an S after B");
    t.pb(["sync"], { cwd: t.fork.path });
    expect(t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout).toContain("orphan    r.md [8de0b3c47f11 2 of 3");
    t.pb(["build"], { cwd: t.fork.path, code: 1 });
    expect(t.fork.read("r.md")).toBe(SAS.replaceAll("A\n\nS\n\nB", "A\n\nX\n\nB"));
  });

  forkTest("an occurrence entry still applies when upstream reorders paragraphs away from it", (t) => {
    editMiddleS(t);
    t.up.write("r.md", SAS.replaceAll("One.\n\nTwo.", "Two.\n\nOne."));
    t.up.commit("swap one and two");
    t.pb(["sync"], { cwd: t.fork.path });
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("r.md")).toBe("# Title\n\nTwo.\n\nOne.\n\nS\n\nA\n\nX\n\nB\n\nS\n");
  });

  // #283: a file edit to one of several identical paragraphs.
  const fileEditMiddleS = (t: ForkCase): void => {
    upstreamFile(t, "r.md", SAS);
    writeFileSync(join(t.fork.path, "r.md"), SAS.replaceAll("A\n\nS\n\nB", "A\n\nX\n\nB"));
    expect(t.pb(["record", "x", "--intent", "Say X between A and B."], { cwd: t.fork.path }).stdout).toBe("file     r.md\n");
    t.fork.commit("x");
  };

  forkTest("sync refuses a file edit to a repeated paragraph once upstream moves what lies around it", (t) => {
    fileEditMiddleS(t);
    t.up.write("r.md", SAS.replaceAll("A\n\nS\n\nB", "B\n\nS\n\nA"));
    t.up.commit("swap A and B");
    const sync = t.pb(["sync"], { cwd: t.fork.path });
    expect(sync.stdout).toContain("0 of ours merged cleanly, 1 conflict");
    expect(sync.stderr).toContain("patchbook: r.md (change x): the edit is to a paragraph the file repeats, and upstream moved what lies "
      + "around it, so sync can't tell which copy the edit is for and didn't merge it. .patchbook/changes/x/ours/r.md.pb holds our text "
      + "and upstream's between conflict markers. Resolve them with the edit on the copy you mean, then run patchbook build.\n");
    expect(read(join(t.fork.path, ".patchbook/changes/x/ours/r.md.pb")))
      .toBe("# Title\n\nOne.\n\nTwo.\n\nS\n\n<<<<<<< ours\nA\n\nX\n\nB\n=======\nB\n\nS\n\nA\n>>>>>>> upstream\n\nS\n");
    expect(t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout).toContain("conflict  r.md: ours has conflict markers\n");
    t.pb(["build"], { cwd: t.fork.path, code: 1 });
    expect(t.fork.read("r.md")).toBe(SAS.replaceAll("A\n\nS\n\nB", "A\n\nX\n\nB"));
  });

  forkTest("sync merges a file edit to a repeated paragraph when upstream reorders paragraphs away from it", (t) => {
    fileEditMiddleS(t);
    t.up.write("r.md", SAS.replaceAll("One.\n\nTwo.", "Two.\n\nOne."));
    t.up.commit("swap one and two");
    expect(t.pb(["sync"], { cwd: t.fork.path }).stdout).toContain("1 of ours merged cleanly, 0 conflicts");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("r.md")).toBe("# Title\n\nTwo.\n\nOne.\n\nS\n\nA\n\nX\n\nB\n\nS\n");
  });

  forkTest("scaffold writes one entry for identical paragraphs", (t) => {
    upstreamFile(t, "dup.md", DUP);
    const config = join(t.fork.path, ".patchbook/config.toml");
    writeFileSync(config, read(config) + "\n[[check]]\nname = \"example\"\nfiles = [\"dup.md\"]\npattern = 'Example'\n");
    expect(t.pb(["scaffold"], { cwd: t.fork.path }).stdout).toBe("scaffolded 1 entries in 1 files\n");
    expect(read(join(t.fork.path, ".patchbook/blocks/dup.md.entries")))
      .toBe("=== entry 872887e563e7\nkind: translation\nrules: \nintent: \n--- upstream\nExample:\n--- patched\nExample:\n");
    const status = t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout;
    expect(status).toContain("invalid   dup.md:3 [872887e563e7]: it has no intent; fill it with `patchbook intent`\n");
    expect(status).toContain("invalid   dup.md:7 [872887e563e7]: it has no intent; fill it with `patchbook intent`\n");
  });

  const twoEntries = (t: ForkCase, intents: readonly [string, string]): { file: string; labels: string[] } => {
    upstreamFile(t, "dup.md", "# Title\n\nExample one:\n\nbody\n\nExample two:\n");
    const config = join(t.fork.path, ".patchbook/config.toml");
    writeFileSync(config, read(config) + "\n[[check]]\nname = \"example\"\nfiles = [\"dup.md\"]\npattern = 'Example'\n");
    t.pb(["scaffold"], { cwd: t.fork.path });
    const file = join(t.fork.path, ".patchbook/blocks/dup.md.entries");
    const hashes = Array.from(read(file).matchAll(/^=== entry (\w+)/gm), (m) => m[1]!);
    let at = 0;
    writeFileSync(file, read(file).replaceAll("kind: translation", "kind: policy").replaceAll("intent: \n", () => `intent: ${intents[at++]}\n`));
    t.fork.write("dup.md", t.fork.read("dup.md").replaceAll("Example", "Sample"));
    return { file, labels: hashes.map((h) => `dup.md [${h}]`) };
  };
  const modelReplying = (t: ForkCase, reply: object): void => {
    writeFileSync(join(t.tmp, "bin/claude"), `#!/bin/sh\ncat > /dev/null\ncat <<'REPLY'\n${JSON.stringify(reply)}\nREPLY\n`, { mode: 0o755 });
  };

  forkTest("record gives each empty block entry its own model intent", (t) => {
    const { file, labels } = twoEntries(t, ["", ""]);
    modelReplying(t, { change: "x", intent: "Shared.", intents: { [labels[0]!]: "First paragraph.", [labels[1]!]: "Second paragraph." } });
    t.pb(["record"], { cwd: t.fork.path });
    const entries = read(file);
    expect(entries).toContain("intent: First paragraph.\n");
    expect(entries).toContain("intent: Second paragraph.\n");
    expect(entries).not.toContain("Shared.");
  });

  forkTest("record --intent fills each empty block entry beside a new file and keeps the others", (t) => {
    const { file } = twoEntries(t, ["", "Keep this one."]);
    t.fork.write("newfile.txt", "new\n");
    const recorded = t.pb(["record", "mychange", "--intent", "Rename and add."], { cwd: t.fork.path }).stdout;
    expect(recorded).not.toContain("not used");
    const entries = read(file);
    expect(entries.match(/intent: Rename and add\.\n/g)).toHaveLength(1);
    expect(entries).toContain("intent: Keep this one.\n");
  });

  const patchedEntry = (t: ForkCase, rel: string, text: string, kind: "policy" | "keep", hash = "0850995b29fd"): void => {
    mkdirSync(dirname(join(t.fork.path, `.patchbook/blocks/${rel}`)), { recursive: true });
    writeFileSync(join(t.fork.path, `.patchbook/blocks/${rel}.entries`),
      `=== entry ${hash}\nkind: ${kind}\nrules: \nintent: Reword it.\n--- upstream\n${text}\n--- patched\n${kind === "keep" ? text : "the guide"}\n`);
  };
  const applies = (t: ForkCase, n: number): void => {
    expect(JSON.parse(t.pb(["status", "--json"], { cwd: t.fork.path }).stdout)).toMatchObject({ applied: n, problems: [] });
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain(`${n} edits apply`);
    expect(t.pb(["build"], { cwd: t.fork.path }).stdout).toContain(`with ${n} edits`);
  };

  forkTest("status counts a block entry once when a copy gives its file a second output", (t) => {
    patchedEntry(t, "docs/guide.md", "a guide", "policy");
    handChange(t, "copy-guide", "Copy the guide.", ["copy docs/guide.md -> manual/guide.md"]);
    applies(t, 2);
    expect([t.fork.read("docs/guide.md"), t.fork.read("manual/guide.md")]).toEqual(["the guide\n", "the guide\n"]);
  });

  forkTest("record records an edit to a CRLF file with block entries", (t) => {
    const crlf = "---\r\nname: crlf\r\n---\r\n# Title\r\n\r\nBody one.\r\n\r\nBody two.\r\n";
    upstreamFile(t, "crlf.md", crlf);
    expect(t.pb(["blocks", "crlf.md"], { cwd: t.fork.path }).stdout).toBe("=== line 1 [39eb3e2cacd1]\n---\nname: crlf\n---\n\n"
      + "=== line 4 [79aeaf7ba450]\n# Title\n\n=== line 6 [c9317c857871]\nBody one.\n\n=== line 8 [adeb0bde4698]\nBody two.\n\n");
    keepEntry(t, "crlf.md", "c9317c857871", "Body one.");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    const edited = crlf.replaceAll("Body two.", "Body dos.");
    writeFileSync(join(t.fork.path, "crlf.md"), edited);
    expect(t.pb(["record", "spanish", "--intent", "Say the second body in Spanish."], { cwd: t.fork.path }).stdout)
      .toBe("entry    crlf.md [adeb0bde4698] added\n");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("crlf.md")).toBe(edited);
  });

  forkTest("record refuses a delete into a change before the copy that makes the file", (t) => {
    handChange(t, "first", "Add a first file.", ["add first.txt"], { "first.txt": "first\n" });
    handChange(t, "second", "Copy the guide.", ["copy docs/guide.md -> docs/guide2.md"]);
    t.pb(["build"], { cwd: t.fork.path });
    const first = changeText(t, "first");
    t.fork.rm("docs/guide2.md");
    expect(t.pb(["record", "first"], { cwd: t.fork.path, code: 1 }).stderr).toContain("patchbook: can't record into first:\n"
      + "  delete docs/guide2.md: copy docs/guide.md -> docs/guide2.md in second, later in the series, has to come before it\n"
      + "Record into second or a change after it, or into a new change.\n");
    expect(changeText(t, "first")).toBe(first);
    writeFileSync(join(t.tmp, "bin/claude"), `#!/bin/sh\ncat > ${t.tmp}/prompt.txt\necho '{"change": "first", "intent": "Add a first file."}'\n`);
    expect(t.pb(["record"], { cwd: t.fork.path }).stdout).toBe("first-2: Add a first file.\ndelete   docs/guide2.md\n");
    expect(read(join(t.tmp, "prompt.txt"))).toContain("second: Copy the guide.");
    expect(read(join(t.tmp, "prompt.txt"))).not.toContain("first: Add a first file.");
    expect(changeText(t, "first")).toBe(first);
    expect(changeText(t, "first-2")).toContain("- delete docs/guide2.md\n");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
    expect(existsSync(join(t.fork.path, "docs/guide2.md"))).toBe(false);
  });

  forkTest("record of a copy that a finish hook rewrites fails and saves nothing", (t) => {
    writeFileSync(join(t.fork.path, ".patchbook/hooks.ts"), dedent(`
      export const finish = (out: Map<string, { data: Uint8Array; mode: number }>) => {
        const guide = out.get("manual/guide.md");
        if (guide) out.set("manual/guide.md", { ...guide, data: new TextEncoder().encode("rewritten\\n") });
      };
    `));
    t.pb(["build"], { cwd: t.fork.path });
    const before = snapshot(join(t.fork.path, ".patchbook"));
    t.fork.write("manual/guide.md", "a guide\n");
    expect(t.pb(["record", "--intent", "Copy the guide."], { cwd: t.fork.path, code: 1 }).stderr)
      .toBe("patchbook: can't record copy docs -> manual: the build would differ from manual/guide.md on disk, for example because a finish hook rewrites it\n");
    expect(snapshot(join(t.fork.path, ".patchbook"))).toEqual(before);
  });

  forkTest("recording an edit to the source of an upstream copy replaces only that output", (t) => {
    handChange(t, "second", "Copy the guide.", ["copy docs/guide.md -> docs/guide2.md"]);
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.write("docs/guide.md", "a copied guide\n");
    const disk = outputs(t);
    expect(t.pb(["record", "copyedit", "--intent", "Change one guide."], { cwd: t.fork.path }).stdout).toBe("replace  docs/guide.md\n");
    expect(changeText(t, "copyedit")).toBe("# copyedit\n\nintent: Change one guide.\n\nedits:\n- replace docs/guide.md\n");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
    expect(outputs(t)).toEqual(disk);
  });

  forkTest("recording an edit to the destination of an upstream copy records a file edit there that follows upstream", (t) => {
    editedCopy(t);
    expect(changeText(t, "copyedit")).toBe("# copyedit\n\nintent: Shout six in the copy.\n\nedits:\n- file app2.txt\n");
    expect(read(join(t.fork.path, ".patchbook/changes/copyedit/base/app2.txt.pb"))).toBe(t.up.read("app.txt"));
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    upstreamApp(t, "one", "ONE");
    expect(t.pb(["sync"], { cwd: t.fork.path }).stdout).toContain("1 of ours merged cleanly, 0 conflicts, 0 gone.");
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("app2.txt")).toBe(t.up.read("app.txt").replace("six", "SIX"));
    expect(t.fork.read("app.txt")).toBe(t.up.read("app.txt"));
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
  });

  for (const [lost, sides] of [["both", ["base", "ours"]]] as const) {
    forkTest(`status and build name the change and the ${lost} copy of an edited copy that is missing`, (t) => {
      editedCopy(t);
      for (const side of sides) rmSync(join(t.fork.path, `.patchbook/changes/copyedit/${side}/app2.txt.pb`));
      const detail = `its ${sides.join(" and ")} ${sides.length > 1 ? "copies are" : "copy is"} missing`;
      const status = t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout;
      expect(status).toContain(`invalid   changes/copyedit file app2.txt: ${detail}\n`);
      expect(t.pb(["build"], { cwd: t.fork.path, code: 1 }).stderr).toContain(`invalid   changes/copyedit file app2.txt: ${detail}\n`);
      const problems = JSON.parse(t.pb(["status", "--json"], { cwd: t.fork.path, code: 1 }).stdout).problems;
      expect(problems).toContainEqual({ problem: "invalid", file: "changes/copyedit", edit: "file app2.txt", detail });
    });
  }

  forkTest("status names the change and the edit of an edited copy whose base differs from its source", (t) => {
    editedCopy(t);
    writeFileSync(join(t.fork.path, ".patchbook/changes/copyedit/base/app2.txt.pb"), "not the source\n");
    const detail = "its base differs from upstream at the pin; run sync";
    expect(t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout).toContain(`stale     changes/copyedit file app2.txt: ${detail}\n`);
    const problems = JSON.parse(t.pb(["status", "--json"], { cwd: t.fork.path, code: 1 }).stdout).problems;
    expect(problems).toContainEqual({ problem: "stale", file: "changes/copyedit", edit: "file app2.txt", detail });
  });

  forkTest("sync reports a conflict in an edited copy when upstream edits the same line, and the build refuses until it is resolved", (t) => {
    editedCopy(t);
    upstreamApp(t, "six", "6");
    expect(t.pb(["sync"], { cwd: t.fork.path }).stdout).toContain("0 of ours merged cleanly, 1 conflict, 0 gone.");
    const before = outputs(t);
    expect(t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout).toContain("conflict  app2.txt: ours has conflict markers");
    t.pb(["build"], { cwd: t.fork.path, code: 1 });
    expect(outputs(t)).toEqual(before);
    const ours = join(t.fork.path, ".patchbook/changes/copyedit/ours/app2.txt.pb");
    expect(read(ours)).toContain("<<<<<<< ours\nSIX\n=======\n6\n>>>>>>> upstream\n");
    writeFileSync(ours, t.up.read("app.txt").replace("6", "SIX"));
    t.pb(["build"], { cwd: t.fork.path });
    expect([t.fork.read("app.txt"), t.fork.read("app2.txt")]).toEqual([t.up.read("app.txt"), t.up.read("app.txt").replace("6", "SIX")]);
  });

  forkTest("record updates an edited copy in its change, and deleting the copy drops the file edit", (t) => {
    editedCopy(t);
    t.fork.write("app2.txt", t.fork.read("app2.txt").replace("two", "TWO"));
    expect(t.pb(["record", "copyedit", "--intent", "Shout two and six in the copy."], { cwd: t.fork.path }).stdout).toBe("file     app2.txt\n");
    expect(changeText(t, "copyedit")).toBe("# copyedit\n\nintent: Shout two and six in the copy.\n\nedits:\n- file app2.txt\n");
    const copy = (side: string) => join(t.fork.path, `.patchbook/changes/copyedit/${side}/app2.txt.pb`);
    expect([read(copy("base")), read(copy("ours"))]).toEqual([t.up.read("app.txt"), t.up.read("app.txt").replace("two", "TWO").replace("six", "SIX")]);
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.rm("app2.txt");
    expect(t.pb(["record", "dropcopy", "--intent", "Drop the copy."], { cwd: t.fork.path }).stdout).toBe("delete   app2.txt (file edit removed from copyedit)\n");
    expect(changeText(t, "copyedit")).toBe("# copyedit\n\nintent: Shout two and six in the copy.\n\nedits:\n");
    expect([existsSync(copy("base")), existsSync(copy("ours"))]).toEqual([false, false]);
    expect(changeText(t, "dropcopy")).toContain("- delete app2.txt");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
    expect(existsSync(join(t.fork.path, "app2.txt"))).toBe(false);
  });

  for (const kind of ["copy"] as const) {
    forkTest(`a later ${kind} of an edited copy builds the copy's edit, which keeps following upstream`, (t) => {
      editedCopy(t);
      handChange(t, "again", "Ship the copy as app3.", [`${kind} app2.txt -> app3.txt`]);
      t.pb(["build"], { cwd: t.fork.path });
      expect(t.fork.read("app3.txt")).toBe(t.up.read("app.txt").replace("six", "SIX"));
      expect(existsSync(join(t.fork.path, "app2.txt"))).toBe(kind === "copy");
      expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
      t.fork.commit(kind);
      upstreamApp(t, "one", "ONE");
      expect(t.pb(["sync"], { cwd: t.fork.path }).stdout).toContain("1 of ours merged cleanly, 0 conflicts, 0 gone.");
      t.pb(["build"], { cwd: t.fork.path });
      expect(t.fork.read("app3.txt")).toBe(t.up.read("app.txt").replace("six", "SIX"));
      expect(t.fork.read("app.txt")).toBe(t.up.read("app.txt"));
      expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    });
  }

  forkTest("deleting an edited copy that a later copy reads keeps the edit in that copy", (t) => {
    editedCopy(t);
    handChange(t, "again", "Ship the copy as app3.", ["copy app2.txt -> app3.txt"]);
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.rm("app2.txt");
    expect(t.pb(["record", "dropcopy", "--intent", "Drop the copy."], { cwd: t.fork.path }).stdout).toBe("delete   app2.txt\n");
    expect(changeText(t, "copyedit")).toContain("- file app2.txt\n");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("app3.txt")).toBe(t.up.read("app.txt").replace("six", "SIX"));
    expect(existsSync(join(t.fork.path, "app2.txt"))).toBe(false);
    t.fork.commit("dropcopy");
    upstreamApp(t, "one", "ONE");
    expect(t.pb(["sync"], { cwd: t.fork.path }).stdout).toContain("1 of ours merged cleanly, 0 conflicts, 0 gone.");
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("app3.txt")).toBe(t.up.read("app.txt").replace("six", "SIX"));
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
  });
});
