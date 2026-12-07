import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Case, Repo, TIMEOUT, dedent, permissionTest, sh, words } from "../helpers";
import { read, isSymlink, tree, storeOf, lockPin, gc, VendorCase, vendorTest } from "../e2e-fixtures.ts";

import { extraWithAChange, pinOf, inStore, hasRef, dropRefs } from "./vendor-shared.ts";

describe("VendorTest", () => {
  class FolderCase extends Case {
    readonly repo: Repo;

    constructor() {
      super();
      const up = new Repo(join(this.tmp, "upstream"));
      up.write("app.txt", "one\n");
      up.commit("start");
      this.repo = new Repo(join(this.tmp, "repo"));
      this.repo.write("README.md", "mine\n");
      this.repo.commit("start");
      this.pb(["init", "--upstream", up.path, "--output-to", "out"], { cwd: this.repo.path });
    }
  }
  const folderTest = (name: string, body: (t: FolderCase) => void): void => {
    test(name, () => {
      const t = new FolderCase();
      try {
        body(t);
      } finally {
        t.cleanup();
      }
    }, TIMEOUT);
  };
  const trackExtra = (t: FolderCase, vendor: string): void => {
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "one\n");
    extra.write("lib/b.md", "bee\n");
    extra.commit("start");
    t.pb(["track", "extra", extra.path, "--vendor", vendor], { cwd: t.repo.path });
    t.pb(["build"], { cwd: t.repo.path });
  };
  const gitIn = (t: FolderCase, args: string[], env: Record<string, string> = {}): string =>
    sh(["git", ...args], { cwd: t.repo.path, env: { ...t.env, ...env } }).stdout;
  const hookedCommit = (t: FolderCase, args: string[]) =>
    sh(["git", "commit", ...args], { cwd: t.repo.path, env: { ...t.env, PATCHBOOK_HOOK: "1" }, check: false });
  const inHead = (t: FolderCase, dir: string): string[] =>
    gitIn(t, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n").filter((p) => p.startsWith(`${dir}/`));
  const pinnedFiles = (dir: string): string[] => [`${dir}/a.md`, `${dir}/lib/b.md`];
  /** Commit everything but the vendored copy, so HEAD and the index hold no copy while the disk does. */
  const commitWithoutCopy = (t: FolderCase, vendor: string): void => {
    gitIn(t, ["add", "-A"]);
    gitIn(t, ["--literal-pathspecs", "rm", "-rq", "--cached", "--", vendor]);
    gitIn(t, ["commit", "-qm", "setup"]);
  };

  folderTest("a partial commit records only what the user named", (t) => {
    trackExtra(t, "vendor/extra");
    commitWithoutCopy(t, "vendor/extra");
    t.repo.write("kept.txt", "kept\n");
    t.repo.write("other.txt", "other\n");
    gitIn(t, ["add", "kept.txt", "other.txt"]);
    const commit = hookedCommit(t, ["-qm", "partial", "--", "kept.txt"]);
    expect(commit.code).toBe(0);
    expect(gitIn(t, ["show", "--name-only", "--format=", "HEAD"]).trim()).toBe("kept.txt");
    expect(gitIn(t, ["diff", "--cached", "--name-only"]).trim()).toBe("other.txt");
    expect(gitIn(t, ["ls-files", "--others", "--exclude-standard", "vendor"]).trim().split("\n")).toEqual(pinnedFiles("vendor/extra"));
  });

  folderTest("a commit never records a tracked ignored file inside the vendored copy and says it replaced it", (t) => {
    t.repo.write(".gitignore", "*.log\n");
    trackExtra(t, "vendor/extra");
    t.repo.write("vendor/extra/x.log", "log\n");
    gitIn(t, ["add", "-A"]);
    gitIn(t, ["add", "-f", "vendor/extra/x.log"]);
    gitIn(t, ["commit", "-qm", "setup"]);
    t.repo.write("vendor/extra/x.log", "log, edited\n");
    t.repo.write("note.txt", "a note\n");
    gitIn(t, ["add", "note.txt"]);
    const commit = hookedCommit(t, ["-qm", "note"]);
    expect(commit.code).toBe(0);
    expect(commit.stderr).toContain(replacedLine);
    expect(inHead(t, "vendor/extra")).toEqual(pinnedFiles("vendor/extra"));
    expect(gitIn(t, ["status", "--short", "vendor"]).trim()).toBe("");
  });

  folderTest("an unstaged sync then an unrelated commit leaves the vendored copy at the pin in head", (t) => {
    trackExtra(t, "vendor/extra");
    gitIn(t, ["add", "-A"]);
    gitIn(t, ["commit", "-qm", "setup"]);
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "two\n");
    extra.commit("bump");
    t.pb(["sync", "extra"], { cwd: t.repo.path });
    t.repo.write("note.txt", "a note\n");
    gitIn(t, ["add", "note.txt"]);
    const head = gitIn(t, ["rev-parse", "HEAD"]);
    const commit = hookedCommit(t, ["-qm", "an unrelated note"]);
    expect(commit.code).toBe(1);
    expect(commit.stderr).toContain("aren't in this commit:\n  .patchbook/upstream.lock");
    expect(commit.stderr).not.toContain("pinned copy");
    expect(gitIn(t, ["rev-parse", "HEAD"])).toBe(head);
    expect(gitIn(t, ["show", "HEAD:vendor/extra/a.md"])).toBe("one\n");
    expect(gitIn(t, ["diff", "--cached", "--name-only"]).trim()).toBe("note.txt");
    gitIn(t, ["clone", "-q", ".", "../clone"]);
    expect(t.pb(["status"], { cwd: join(t.tmp, "clone") }).stdout).toContain("no problems");
  });

  const replacedLine = "patchbook: the pre-commit hook staged the pinned copy of extra under vendor/extra, in place of what the index held";

  folderTest("untracking the vendored copy alone is refused and leaves the removal staged", (t) => {
    trackExtra(t, "vendor/extra");
    gitIn(t, ["add", "-A"]);
    gitIn(t, ["commit", "-qm", "setup"]);
    const head = gitIn(t, ["rev-parse", "HEAD"]);
    gitIn(t, ["rm", "-r", "-q", "--cached", "vendor/extra"]);
    const commit = hookedCommit(t, ["-qm", "stop tracking the copy"]);
    expect(commit.code).toBe(1);
    expect(commit.stderr).toContain("nothing would be left to commit");
    expect(commit.stderr).toContain("vendor/extra");
    expect(commit.stderr).toContain("PATCHBOOK_HOOK=0");
    expect(commit.stderr).toContain("delete the upstream's vendor line in .patchbook/config.toml and stage that file too");
    expect(gitIn(t, ["rev-parse", "HEAD"])).toBe(head);
    expect(gitIn(t, ["diff", "--cached", "--name-only"]).trim().split("\n")).toEqual(pinnedFiles("vendor/extra"));
  });

  folderTest("a pin tree missing from the repo is refused before the index changes", (t) => {
    trackExtra(t, "vendor/extra");
    gitIn(t, ["add", "-A"]);
    gitIn(t, ["commit", "-qm", "setup"]);
    const missing = "1".repeat(40);
    const lock = join(t.repo.path, ".patchbook/upstream.lock");
    writeFileSync(lock, readFileSync(lock, "utf8").replace(/"tree": "[0-9a-f]{40}"/, `"tree": "${missing}"`));
    gitIn(t, ["add", ".patchbook/upstream.lock"]);
    t.repo.write("note.txt", "a note\n");
    gitIn(t, ["add", "note.txt"]);
    const head = gitIn(t, ["rev-parse", "HEAD"]);
    const index = gitIn(t, ["ls-files", "-s"]);
    const commit = hookedCommit(t, ["-qm", "pin to a tree the repo lacks"]);
    expect(commit.code).toBe(1);
    expect(commit.stderr).toContain("patchbook: vendor/extra");
    expect(commit.stderr).toContain(`differs from the pin (tree ${missing.slice(0, 7)})`);
    expect(commit.stderr).toContain("run `patchbook sync extra`");
    expect(commit.stderr).not.toContain("fatal:");
    expect(gitIn(t, ["rev-parse", "HEAD"])).toBe(head);
    expect(gitIn(t, ["ls-files", "-s"])).toBe(index);
  });

  const bumpUpstream = (t: FolderCase, name: string): void => {
    const up = new Repo(join(t.tmp, name));
    up.write("a.md", "two\n");
    up.commit("bump");
    t.pb(["sync", name], { cwd: t.repo.path });
  };
  const uncommittedSyncOfExtra = (t: FolderCase): void => {
    trackExtra(t, "vendor/extra");
    gitIn(t, ["add", "-A"]);
    gitIn(t, ["commit", "-qm", "setup"]);
    bumpUpstream(t, "extra");
    t.repo.write("note.txt", "a note\n");
    gitIn(t, ["add", "note.txt"]);
  };
  const refusedLeavingWork = (t: FolderCase, args: string[]): string => {
    const [head, porcelain, note, cached] = [gitIn(t, ["rev-parse", "HEAD"]), gitIn(t, ["status", "--short"]), t.repo.read("note.txt"), gitIn(t, ["diff", "--cached"])];
    const copy = t.repo.read("vendor/extra/a.md");
    const commit = hookedCommit(t, args);
    expect(commit.code).toBe(1);
    expect(gitIn(t, ["rev-parse", "HEAD"])).toBe(head);
    expect(gitIn(t, ["status", "--short"])).toBe(porcelain);
    expect(gitIn(t, ["diff", "--cached"])).toBe(cached);
    expect(t.repo.read("note.txt")).toBe(note);
    expect(t.repo.read("vendor/extra/a.md")).toBe(copy);
    return commit.stderr;
  };
  const cloneStatus = (t: FolderCase): string => {
    gitIn(t, ["clone", "-q", ".", "../clone"]);
    return t.pb(["status"], { cwd: join(t.tmp, "clone"), code: null }).stdout;
  };

  folderTest("a partial commit that names the lock but not the vendored copy is refused", (t) => {
    uncommittedSyncOfExtra(t);
    const stderr = refusedLeavingWork(t, ["-qm", "lock only", "--", "note.txt", ".patchbook/upstream.lock"]);
    expect(stderr).toContain("refusing this commit: it moves the pin of extra in .patchbook/upstream.lock but not its vendored copy, vendor/extra");
    expect(stderr).toContain("add these to the paths you named: .patchbook/upstream.lock vendor/extra");
    expect(stderr).toContain("or make a full commit with `git commit` and no paths");
    expect(gitIn(t, ["show", "HEAD:vendor/extra/a.md"])).toBe("one\n");
    expect(gitIn(t, ["show", "HEAD:.patchbook/upstream.lock"])).not.toContain(lockPin(t.repo.read(".patchbook/upstream.lock"), "extra").tree);
  });

  folderTest("a partial commit that names the lock and the vendored copy commits both", (t) => {
    uncommittedSyncOfExtra(t);
    const commit = hookedCommit(t, ["-qm", "note and sync", "--", "note.txt", ".patchbook/upstream.lock", "vendor/extra"]);
    expect(commit.stderr).not.toContain("refusing");
    expect(commit.code).toBe(0);
    expect(gitIn(t, ["show", "HEAD:vendor/extra/a.md"])).toBe("two\n");
    expect(gitIn(t, ["show", "HEAD:.patchbook/upstream.lock"])).toBe(t.repo.read(".patchbook/upstream.lock"));
    expect(gitIn(t, ["show", "--name-only", "--format=", "HEAD"]).split("\n")).toEqual(
      expect.arrayContaining(["note.txt", ".patchbook/upstream.lock", "vendor/extra/a.md"]),
    );
    expect(cloneStatus(t)).toContain("no problems");
  });

  const linkedLock = (t: FolderCase, dir = "pins"): void => {
    trackExtra(t, "vendor/extra");
    const [link, target] = [join(t.repo.path, ".patchbook/upstream.lock"), join(t.repo.path, dir, "upstream.lock")];
    mkdirSync(dirname(target));
    renameSync(link, target);
    symlinkSync(`../${dir}/upstream.lock`, link);
    gitIn(t, ["add", "-A"]);
    gitIn(t, ["commit", "-qm", "setup"]);
    rmSync(link);
    copyFileSync(target, link);
    bumpUpstream(t, "extra");
    renameSync(link, target);
    symlinkSync(`../${dir}/upstream.lock`, link);
    t.repo.write("note.txt", "a note\n");
    gitIn(t, ["add", "note.txt"]);
  };

  const adviced = (stderr: string, pattern: RegExp): string[] => (pattern.exec(stderr)?.[1] ?? "").split(" ").filter(Boolean);

  folderTest("a partial commit leaves the pin alone when HEAD's lock is a link out of the repo", (t) => {
    trackExtra(t, "vendor/extra");
    const [link, outside] = [join(t.repo.path, ".patchbook/upstream.lock"), join(t.tmp, "outside/upstream.lock")];
    mkdirSync(dirname(outside));
    renameSync(link, outside);
    symlinkSync("../../outside/upstream.lock", link);
    gitIn(t, ["add", "-A"]);
    gitIn(t, ["commit", "-qm", "setup"]);
    rmSync(link);
    copyFileSync(outside, link);
    bumpUpstream(t, "extra");
    renameSync(link, outside);
    symlinkSync("../../outside/upstream.lock", link);
    t.repo.write("note.txt", "a note\n");
    gitIn(t, ["add", "note.txt"]);
    const commit = hookedCommit(t, ["-qm", "note", "--", "note.txt"]);
    expect(commit.stderr).not.toContain("refusing");
    expect(commit.code).toBe(0);
    expect(gitIn(t, ["show", "--name-only", "--format=", "HEAD"]).split("\n")).toContain("note.txt");
  });

  folderTest("the refusal of an unstaged linked lock names the link, its target and the copy, and they commit", (t) => {
    linkedLock(t);
    const stderr = refusedLeavingWork(t, ["-qm", "note", "--", "note.txt", ".patchbook/upstream.lock"]);
    const named = adviced(stderr, /name (.+?) in `git commit <path>`/);
    expect(named.sort()).toEqual([".patchbook/upstream.lock", "pins/upstream.lock", "vendor/extra"]);
    const commit = hookedCommit(t, ["-qm", "note", "--", "note.txt", ...named]);
    expect(commit.stderr).not.toContain("refusing");
    expect(commit.code).toBe(0);
    expect(cloneStatus(t)).toContain("no problems");
  });

  const trackedFiles = [".patchbook/config.toml", ".patchbook/build.lock", ".patchbook/series"];
  const firstVendoring = (t: FolderCase, staged: string[]): void => {
    trackExtra(t, "vendor/extra");
    t.repo.write("note.txt", "a note\n");
    gitIn(t, ["add", "note.txt", ...staged]);
  };

  folderTest("a partial commit that first vendors an upstream says to add the copy before naming it", (t) => {
    firstVendoring(t, [...trackedFiles, ".patchbook/upstream.lock"]);
    const stderr = refusedLeavingWork(t, ["-qm", "track", "--", "note.txt", ...trackedFiles, ".patchbook/upstream.lock"]);
    expect(stderr).toContain("it moves the pin of extra in .patchbook/upstream.lock but not its vendored copy, vendor/extra");
    gitIn(t, ["add", ...adviced(stderr, /run `git add (.+?)` first, then add these/)]);
    const named = adviced(stderr, /add these to the paths you named: (.+?), or make a full commit/);
    expect(named).toEqual([".patchbook/upstream.lock", "vendor/extra"]);
    const commit = hookedCommit(t, ["-qm", "track", "--", "note.txt", ...trackedFiles, ...named]);
    expect(commit.stderr).not.toContain("refusing");
    expect(commit.code).toBe(0);
    expect(gitIn(t, ["show", "HEAD:vendor/extra/a.md"])).toBe("one\n");
    expect(cloneStatus(t)).toContain("no problems");
  });

  folderTest("a partial commit naming a copy that differs from the pin is refused for the edit", (t) => {
    uncommittedSyncOfExtra(t);
    t.repo.write("vendor/extra/a.md", "hand edit\n");
    const stderr = refusedLeavingWork(t, ["-qm", "edited copy", "--", "note.txt", ".patchbook/upstream.lock", "vendor/extra"]);
    expect(stderr).toContain("differs from the pin");
    expect(stderr).toContain("Never edit the vendored copy");
    expect(stderr).not.toContain("it moves the pin of extra");
  });

  folderTest("the hook stages the vendored copy and leaves an unstaged edit elsewhere unstaged", (t) => {
    trackExtra(t, "vendor/extra");
    t.repo.write("README.md", "mine\n");
    gitIn(t, ["add", "-A"]);
    gitIn(t, ["commit", "-qm", "setup"]);
    t.repo.write("README.md", "edited, not staged\n");
    t.repo.write("mine.txt", "the user's staged change\n");
    gitIn(t, ["add", "mine.txt"]);
    gitIn(t, ["rm", "-rq", "--cached", "vendor/extra"]);
    expect(hookedCommit(t, ["-qm", "mine"]).code).toBe(0);
    expect(inHead(t, "vendor/extra")).toEqual(pinnedFiles("vendor/extra"));
    expect(gitIn(t, ["show", "--name-only", "--format=", "HEAD"]).trim().split("\n").filter((p) => !p.startsWith("vendor/"))).toEqual(["mine.txt"]);
    expect(gitIn(t, ["show", "HEAD:README.md"])).toBe("mine\n");
    expect(gitIn(t, ["status", "--short"]).trim()).toBe("M README.md");
  });

  vendorTest("a missing output is reported, scaffold writes its entries, a patched entry builds", (t) => {
    t.missingScaffoldPatchBuild();
  });

  vendorTest("build --commit leaves out files outside the build", (t) => {
    t.missingScaffoldPatchBuild();
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "a\n");
    extra.commit("a");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
    t.repo.write("notes.md", "scratch\n");
    t.repo.write("README.md", "mine, edited\n");
    t.repo.write("staged.md", "staged\n");
    sh(["git", "add", "staged.md"], { cwd: t.repo.path });
    t.pb(["build", "--commit"], { cwd: t.repo.path });
    const files = words(sh(["git", "show", "--name-only", "--format=", "HEAD"], { cwd: t.repo.path }).stdout);
    expect(files).toContain("skills/hello/SKILL.md");
    expect(files).toContain(".patchbook/build.lock");
    expect(files).toContain("vendor/extra/a.md");
    expect(files).not.toContain("notes.md");
    expect(files).not.toContain("README.md");
    expect(files).not.toContain("staged.md");
    expect(sh(["git", "status", "--porcelain"], { cwd: t.repo.path }).stdout).toBe(" M README.md\nA  staged.md\n?? notes.md\n");
  });

  vendorTest("commit stops on a placeholder file left out of it", (t) => {
    t.missingScaffoldPatchBuild();
    t.pb(["build", "--commit"], { cwd: t.repo.path });
    t.repo.write(".patchbook/snippets.md", "## greet\n\nSay hi in T3.\n");
    t.repo.write("README.md", "mine, edited\n");
    sh(["git", "add", "README.md"], { cwd: t.repo.path });
    const head = sh(["git", "rev-parse", "HEAD"], { cwd: t.repo.path }).stdout;
    const commit = sh(["git", "commit", "-qm", "readme"], { cwd: t.repo.path, check: false, env: { ...t.env, PATCHBOOK_HOOK: "1" } });
    expect(commit.code).not.toBe(0);
    expect(commit.stderr).toContain("the patchbook has changes that aren't in this commit:\n  .patchbook/snippets.md");
    expect(sh(["git", "rev-parse", "HEAD"], { cwd: t.repo.path }).stdout).toBe(head);
    expect(read(join(t.repo.path, "skills/hello/SKILL.md"))).toContain("Say hello in T3.");
  });

  vendorTest("first commit after build takes the output", (t) => {
    t.missingScaffoldPatchBuild();
    sh(["git", "add", ".patchbook"], { cwd: t.repo.path });
    sh(["git", "commit", "-qm", "built"], { cwd: t.repo.path, env: { ...t.env, PATCHBOOK_HOOK: "1" } });
    expect(sh(["git", "show", "HEAD:skills/hello/SKILL.md"], { cwd: t.repo.path }).stdout).toContain("Say hello in T3.");
    expect(existsSync(join(t.repo.path, ".patchbook/changes/shout"))).toBe(false);
    expect(sh(["git", "status", "--porcelain"], { cwd: t.repo.path }).stdout).toBe("");
  });

  const builtAndCommitted = (t: VendorCase): void => {
    t.missingScaffoldPatchBuild();
    sh(["git", "add", ".patchbook"], { cwd: t.repo.path });
    sh(["git", "commit", "-qm", "built"], { cwd: t.repo.path, env: { ...t.env, PATCHBOOK_HOOK: "1" } });
  };

  const ignoredFolderBecomesFile = (t: VendorCase): void => {
    t.repo.write(".gitignore", "skills/hello/\n");
    sh(["git", "add", ".gitignore"], { cwd: t.repo.path });
    builtAndCommitted(t);
    expect(sh(["git", "ls-files", "skills"], { cwd: t.repo.path }).stdout).toBe("");
    rmSync(join(t.repo.path, "skills/hello"), { recursive: true });
    t.repo.write("skills/hello", "x\n");
  };

  vendorTest("record refuses an ignored output folder replaced by a file", (t) => {
    ignoredFolderBecomesFile(t);
    const before = tree(t.repo.path);
    const out = t.pb(["record", "--intent", "Make hello a file."], { cwd: t.repo.path, code: 1 });
    expect(out.stderr).toContain("skills/hello is a file now");
    expect(out.stderr).toContain("skills/hello/SKILL.md");
    expect(tree(t.repo.path)).toEqual(before);
  });

  vendorTest("an added file and a move build into a folder-layout output", (t) => {
    t.missingScaffoldPatchBuild();
    const change = join(t.repo.path, ".patchbook/changes/support");
    mkdirSync(join(change, "ours/skills/support"), { recursive: true });
    writeFileSync(join(change, "ours/skills/support/SKILL.md.pb"), "---\nname: support\n---\n");
    writeFileSync(join(change, "CHANGE.md"), dedent(`
      # support

      intent: Ship the agent briefs inside a support skill.

      edits:
      - add skills/support/SKILL.md
      - move agents -> skills/support/agents
    `).trimStart());
    writeFileSync(join(t.repo.path, ".patchbook/series"), "support\n");
    t.pb(["build"], { cwd: t.repo.path });
    expect(t.repo.read("skills/support/agents/helper.md")).toBe("A helper.\n");
    expect(existsSync(join(t.repo.path, "skills/support/SKILL.md"))).toBe(true);
  });

  vendorTest("record in a folder-layout output records an added file", (t) => {
    t.missingScaffoldPatchBuild();
    t.repo.write("skills/hello/notes.txt", "added by hand\n");
    t.pb(["record", "notes", "--intent", "Add notes."], { cwd: t.repo.path });
    expect(read(join(t.repo.path, ".patchbook/changes/notes/CHANGE.md"))).toContain("- add skills/hello/notes.txt");
    t.pb(["build"], { cwd: t.repo.path });
    expect(t.repo.read("skills/hello/notes.txt")).toBe("added by hand\n");
  });

  vendorTest("record turns an edited paragraph into a block entry, and updates, adds and drops entries", (t) => {
    const entries = t.missingScaffoldPatchBuild();
    // A patched paragraph keeps its placeholder, and the model writes its intent again.
    let out = t.recordEdit("Say hello in T3.", "Say hello in T3. Smile.");
    expect(out).toMatch(/^entry    hello\/SKILL\.md \[[0-9a-f]{12}\] updated\nintent   hello\/SKILL\.md \[[0-9a-f]{12}\]: Shout the second line\.\n$/);
    expect(read(entries)).toContain("rules: t3\nintent: Shout the second line.\n");
    expect(read(entries)).toContain("--- patched\n{{snippet:greet}} Smile.");
    expect(read(join(t.tmp, "prompt.txt"))).toContain("Speak T3.");
    // An upstream paragraph gets a new entry, with the model's intent.
    out = t.recordEdit("Then wave.", "Then wave twice.");
    expect(out).toContain("intent: Shout the second line.");
    expect(read(entries)).toContain("--- upstream\nThen wave.\n--- patched\nThen wave twice.");
    expect(read(entries)).toContain("kind: policy");
    // A new paragraph joins the one before it.
    t.recordEdit("# Hello\n", "# Hello\n\nHi first.\n", "--intent", "Greet first.");
    expect(read(entries)).toContain("--- patched\n# Hello\n\nHi first.");
    // A deleted paragraph, and one put back as upstream had it.
    t.recordEdit("Then wave twice.\n", "", "--intent", "No waving.");
    expect(read(entries)).toContain("--- upstream\nThen wave.\n--- patched\n\n");
    t.recordEdit("# Hello\n\nHi first.\n", "# Hello\n");
    expect(read(entries)).not.toContain("Hi first.");
  });

  vendorTest("record skips a paragraph edit whose entry uses a placeholder that is empty", (t) => {
    const entries = t.missingScaffoldPatchBuild();
    t.repo.write(".patchbook/snippets.md", "## none\n\n## greet\n\nSay hello in T3.\n");
    writeFileSync(entries, read(entries).replaceAll("--- patched\n{{snippet:greet}}", "--- patched\n{{snippet:none}}{{snippet:greet}}"));
    t.pb(["build"], { cwd: t.repo.path });
    const recorded = read(entries);
    const skill = "skills/hello/SKILL.md";
    t.repo.write(skill, t.repo.read(skill).replaceAll("Say hello in T3.", "Say hello in T3. Smile."));
    const out = t.pb(["record", "--intent", "Smile."], { cwd: t.repo.path }).stdout;
    expect(out).toContain("skipped  hello/SKILL.md: its block entry uses {{snippet:none}}, which is empty, so the edit can't show where it goes; edit its block entries directly");
    expect(read(entries)).toBe(recorded);
    expect(t.repo.read(skill)).toContain("Say hello in T3. Smile.");
    const before = tree(t.repo.path);
    expect(t.pb(["status"], { cwd: t.repo.path, code: 1 }).stdout).toContain(`unrecorded ${skill}:`);
    const json = JSON.parse(t.pb(["status", "--json"], { cwd: t.repo.path, code: 1 }).stdout);
    expect(json.problems).toMatchObject([{ problem: "unrecorded", file: skill }]);
    expect(tree(t.repo.path)).toEqual(before);
    expect(t.pb(["build"], { cwd: t.repo.path, code: 1 }).stderr).toContain("changed since the last build");
  });

  vendorTest("record deleting a file with block entries removes its block entries", (t) => {
    const entries = t.missingScaffoldPatchBuild();
    unlinkSync(join(t.repo.path, "skills/hello/SKILL.md"));
    expect(t.pb(["record", "--intent", "Drop the skill."], { cwd: t.repo.path }).stdout).toBe("drop-the-skill: Drop the skill.\ndelete   hello/SKILL.md\n");
    expect(existsSync(entries)).toBe(false);
    expect(t.pb(["status"], { cwd: t.repo.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.repo.path });
    expect(existsSync(join(t.repo.path, "skills/hello/SKILL.md"))).toBe(false);
    expect(t.pb(["status"], { cwd: t.repo.path }).stdout).toContain("no problems");
  });

  vendorTest("hook recording a delete removes the block entries from the tree", (t) => {
    const entries = t.missingScaffoldPatchBuild();
    t.pb(["hook", "install"], { cwd: t.repo.path });
    sh(["git", "add", "-A"], { cwd: t.repo.path });
    sh(["git", "commit", "-qm", "built"], { cwd: t.repo.path, env: { ...t.env, PATCHBOOK_HOOK: "1", PATCHBOOK_INTENT: "Built it." } });
    unlinkSync(join(t.repo.path, "skills/hello/SKILL.md"));
    sh(["git", "commit", "-qam", "drop"], { cwd: t.repo.path, env: { ...t.env, PATCHBOOK_HOOK: "1", PATCHBOOK_INTENT: "Drop the skill." }, check: false });
    expect(read(join(t.repo.path, ".patchbook/changes/drop-the-skill/CHANGE.md"))).toContain("- delete skills/hello/SKILL.md");
    expect(existsSync(entries)).toBe(false);
    expect(t.pb(["status"], { cwd: t.repo.path }).stdout).toContain("no problems");
  });

  const SKILL_X = "---\nname: x\n---\n\nThe x skill.\n";
  const extraSkill = (t: VendorCase): Repo => {
    t.missingScaffoldPatchBuild();
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("skills/x/SKILL.md", SKILL_X);
    extra.commit("x");
    t.pb(["track", "extra", extra.path, "--mount", "extra"], { cwd: t.repo.path });
    t.pb(["build"], { cwd: t.repo.path });
    return extra;
  };

  vendorTest("hook records a skill copied from another upstream as a copy, and the copy follows that upstream", (t) => {
    const extra = extraSkill(t);
    t.pb(["hook", "install"], { cwd: t.repo.path });
    sh(["git", "add", "-A"], { cwd: t.repo.path });
    sh(["git", "commit", "-qm", "built"], { cwd: t.repo.path, env: { ...t.env, PATCHBOOK_HOOK: "0" } });
    t.repo.write("skills/x/SKILL.md", SKILL_X);
    sh(["git", "add", "-A"], { cwd: t.repo.path });
    const commit = sh(["git", "commit", "-qm", "ship x"], { cwd: t.repo.path, env: { ...t.env, PATCHBOOK_HOOK: "1", PATCHBOOK_INTENT: "Ship extra's x skill." } });
    expect(commit.stderr).toContain("ship-extra-s-x: Ship extra's x skill.\ncopy     extra/skills/x -> skills/x\n");
    const change = join(t.repo.path, ".patchbook/changes/ship-extra-s-x");
    expect(read(join(change, "CHANGE.md"))).toBe("# ship-extra-s-x\n\nintent: Ship extra's x skill.\n\nedits:\n- copy extra/skills/x -> skills/x\n");
    expect(existsSync(join(change, "ours"))).toBe(false);
    extra.write("skills/x/SKILL.md", SKILL_X.replace("The x skill.", "The x skill, revised upstream."));
    extra.commit("revise");
    t.pb(["sync"], { cwd: t.repo.path });
    t.pb(["build"], { cwd: t.repo.path });
    expect(t.repo.read("skills/x/SKILL.md")).toBe(SKILL_X.replace("The x skill.", "The x skill, revised upstream."));
    expect(t.pb(["status"], { cwd: t.repo.path }).stdout).toContain("no problems");
  });

  const SKILL_A = "---\nname: a\n---\n\nFirst paragraph of a.\n\nSecond paragraph of a.\n\nThird paragraph of a.\n";
  const REVISED = (text: string) => text.replace("Second paragraph of a.", "Second paragraph of a, revised upstream.");
  const committedSkillA = (t: VendorCase, more: Record<string, string> = {}): void => {
    t.missingScaffoldPatchBuild();
    t.up.write("plugin/skills/a/SKILL.md", SKILL_A);
    t.up.write("plugin/skills/a/notes.md", "Notes on a.\n");
    for (const [name, text] of Object.entries(more)) t.up.write(`plugin/skills/a/${name}`, text);
    t.up.commit("a");
    t.pb(["sync"], { cwd: t.repo.path });
    t.pb(["build"], { cwd: t.repo.path });
    t.pb(["hook", "install"], { cwd: t.repo.path });
    sh(["git", "add", "-A"], { cwd: t.repo.path });
    sh(["git", "commit", "-qm", "built"], { cwd: t.repo.path, env: { ...t.env, PATCHBOOK_HOOK: "0" } });
  };
  const commitRename = (t: VendorCase, edit: (text: string) => string) => {
    sh(["git", "mv", "skills/a", "skills/a2"], { cwd: t.repo.path });
    t.repo.write("skills/a2/SKILL.md", edit(t.repo.read("skills/a2/SKILL.md")));
    sh(["git", "add", "-A"], { cwd: t.repo.path });
    return sh(["git", "commit", "-qm", "rename a"], { cwd: t.repo.path, env: { ...t.env, PATCHBOOK_HOOK: "1", PATCHBOOK_INTENT: "Ship a as a2." } });
  };

  vendorTest("hook records a renamed and edited skill as a move and a file edit, and the renamed skill follows upstream", (t) => {
    committedSkillA(t);
    const commit = commitRename(t, (text) => text.replace("name: a\n", "name: a2\n"));
    expect(commit.stderr).toContain("ship-a-as-a2: Ship a as a2.\nmove     skills/a -> skills/a2\nfile     a2/SKILL.md\n");
    expect(read(join(t.repo.path, ".patchbook/changes/ship-a-as-a2/CHANGE.md")))
      .toBe("# ship-a-as-a2\n\nintent: Ship a as a2.\n\nedits:\n- move skills/a -> skills/a2\n- file skills/a/SKILL.md\n");
    t.up.write("plugin/skills/a/SKILL.md", REVISED(SKILL_A));
    t.up.commit("revise");
    expect(t.pb(["sync"], { cwd: t.repo.path }).stdout).toContain("1 of ours merged cleanly");
    t.pb(["build"], { cwd: t.repo.path });
    expect(t.repo.read("skills/a2/SKILL.md")).toBe(REVISED(SKILL_A).replace("name: a\n", "name: a2\n"));
    expect(t.repo.read("skills/a2/notes.md")).toBe("Notes on a.\n");
    expect(existsSync(join(t.repo.path, "skills/a"))).toBe(false);
    expect(t.pb(["status"], { cwd: t.repo.path }).stdout).toContain("no problems");
  });

  vendorTest("record of a renamed skill with no edit shows the model the move and no diff", (t) => {
    committedSkillA(t);
    sh(["git", "mv", "skills/a", "skills/a2"], { cwd: t.repo.path });
    t.pb(["record"], { cwd: t.repo.path });
    expect(read(join(t.tmp, "prompt.txt"))).toContain("Changed paths:\nmove skills/a -> skills/a2\n\n");
    expect(read(join(t.tmp, "prompt.txt"))).not.toContain("added");
  });

  vendorTest("record of a renamed skill with block entries keeps the entries, and the build still applies them", (t) => {
    const entries = t.missingScaffoldPatchBuild();
    const before = read(entries);
    renameSync(join(t.repo.path, "skills/hello"), join(t.repo.path, "skills/hi"));
    expect(t.pb(["record", "hi", "--intent", "Call it hi."], { cwd: t.repo.path }).stdout).toBe("move     skills/hello -> skills/hi\n");
    expect(read(entries)).toBe(before);
    rmSync(join(t.repo.path, "skills/hi"), { recursive: true });
    t.pb(["build", "--force"], { cwd: t.repo.path });
    expect(t.repo.read("skills/hi/SKILL.md")).toContain("Say hello in T3.");
    expect(t.pb(["status"], { cwd: t.repo.path }).stdout).toContain("no problems");
  });

  const copyOfHello = (t: VendorCase): void => {
    mkdirSync(join(t.repo.path, ".patchbook/changes/dup"), { recursive: true });
    writeFileSync(join(t.repo.path, ".patchbook/changes/dup/CHANGE.md"), "# dup\n\nintent: Copy the skill.\n\nedits:\n- copy skills/hello/SKILL.md -> skills/copy/SKILL.md\n");
    writeFileSync(join(t.repo.path, ".patchbook/series"), "dup\n");
    t.pb(["build"], { cwd: t.repo.path });
    expect(read(join(t.repo.path, "skills/copy/SKILL.md"))).toContain("Say hello in T3.");
  };

  vendorTest("record deleting one output keeps the block entries another output still uses", (t) => {
    const entries = t.missingScaffoldPatchBuild();
    copyOfHello(t);
    unlinkSync(join(t.repo.path, "skills/copy/SKILL.md"));
    t.pb(["record", "--intent", "Drop the copy."], { cwd: t.repo.path });
    expect(existsSync(entries)).toBe(true);
    t.pb(["build"], { cwd: t.repo.path });
    expect(read(join(t.repo.path, "skills/hello/SKILL.md"))).toContain("Say hello in T3.");
  });

  permissionTest("record that cannot save the delete keeps the block entries", (t) => {
    const entries = t.missingScaffoldPatchBuild();
    unlinkSync(join(t.repo.path, "skills/hello/SKILL.md"));
    const changes = join(t.repo.path, ".patchbook/changes");
    mkdirSync(changes, { recursive: true });
    chmodSync(changes, 0o555);
    try {
      expect(t.pb(["record", "--intent", "Drop the skill."], { cwd: t.repo.path, code: 1 }).stdout).toBe("");
    } finally {
      chmodSync(changes, 0o755);
    }
    expect(existsSync(entries)).toBe(true);
  }, VendorCase);

  vendorTest("record ignores output the patchbook changed", (t) => {
    const entries = t.missingScaffoldPatchBuild();
    writeFileSync(entries, read(entries).replaceAll("{{snippet:greet}}", "Say hi in T3."));
    expect(t.pb(["record"], { cwd: t.repo.path }).stdout).toContain("nothing to record");
    expect(read(entries)).toContain("Say hi in T3.");
  });

  vendorTest("upstream lists, prints, exports and diffs the files of an upstream", (t) => {
    const files = words(t.pb(["upstream", "plugin"], { cwd: t.repo.path }).stdout);
    expect(files).toEqual(["README.md", "agents/helper.md", "skills/hello/SKILL.md"]);
    expect(t.pb(["upstream", "plugin", "README.md"], { cwd: t.repo.path }).stdout).toBe("For Cursor users.\n");
    t.pb(["upstream", "plugin", "--export", join(t.tmp, "out")], { cwd: t.repo.path });
    expect(existsSync(join(t.tmp, "out/agents/helper.md"))).toBe(true);
    t.up.write("plugin/README.md", "For everyone.\n");
    t.up.commit("readme");
    t.pb(["sync"], { cwd: t.repo.path });
    const diff = t.pb(["upstream", "plugin", "--diff"], { cwd: t.repo.path }).stdout;
    expect(diff).toContain("-For Cursor users.");
    expect(diff).toContain("a/README.md");
  });

  const emptyStore = (t: VendorCase): string => {
    const store = storeOf(t);
    rmSync(store, { recursive: true });
    sh(["git", "init", "-q", "--bare", store], { cwd: t.tmp });
    return store;
  };

  vendorTest("a fetch refuses a shallow.lock a crashed git left behind", (t) => {
    const lock = join(realpathSync(emptyStore(t)), "shallow.lock");
    writeFileSync(lock, "");
    const hourAgo = new Date(Date.now() - 3600_000);
    utimesSync(lock, hourAgo, hourAgo);
    const err = t.pb(["upstream", "plugin"], { cwd: t.repo.path, code: 1, timeout: 30_000 }).stderr;
    expect(err).toContain(`${lock} has been held for over 10 minutes`);
    expect(existsSync(lock)).toBe(true);
  });

  vendorTest("check keeps the pin it compares with and leaves the head it fetches to gc", (t) => {
    const store = storeOf(t);
    const pin = pinOf(t);
    dropRefs(store);
    t.up.write("plugin/README.md", "For everyone.\n");
    const head = t.up.commit("readme");
    t.pb(["check"], { cwd: t.repo.path, code: 10 });
    gc(store);
    expect(inStore(store, pin)).toBe(true);
    expect(inStore(store, head)).toBe(false);
    rmSync(t.up.path, { recursive: true });
    expect(words(t.pb(["upstream", "plugin"], { cwd: t.repo.path }).stdout)).toEqual(["README.md", "agents/helper.md", "skills/hello/SKILL.md"]);
  });

  vendorTest("sync keeps a ref that was there when the vendored copy does not match", (t) => {
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "a\n");
    extra.commit("a");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
    t.repo.write(".gitignore", "*.log\n");
    extra.write("c.log", "hidden\n");
    const head = extra.commit("log");
    const store = readdirSync(join(t.tmp, "store/upstreams")).map((d) => join(t.tmp, "store/upstreams", d)).find((s) => !inStore(s, pinOf(t)))!;
    sh(["git", "fetch", "-q", "--depth=1", extra.path, head], { cwd: store });
    sh(["git", "update-ref", `refs/pins/${head}`, head], { cwd: store });
    t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
    expect(sh(["git", "rev-parse", "--verify", "--quiet", `refs/pins/${head}`], { cwd: store }).stdout.trim()).toBe(head);
  });

  for (const layout of ["vendored"]) {
    for (const before of [false]) {
      permissionTest(`sync keeps no new ref when it fails after the keep, in the ${layout} layout${before ? ", unless it was there" : ""}`, (t) => {
        const extra = new Repo(join(t.tmp, "extra"));
        extra.write("a.md", "one\ntwo\nthree\nfour\nfive\n");
        extra.commit("a");
        t.pb(["track", "extra", extra.path, ...(layout === "vendored" ? ["--vendor", "vendor/extra"] : [])], { cwd: t.repo.path });
        const change = join(t.repo.path, ".patchbook/changes/tweak");
        mkdirSync(change, { recursive: true });
        writeFileSync(join(change, "CHANGE.md"), "# tweak\n\nintent: Shout the first line.\n\nedits:\n- file extra/a.md\n");
        mkdirSync(join(change, "base/extra"), { recursive: true });
        mkdirSync(join(change, "ours/extra"), { recursive: true });
        writeFileSync(join(change, "base/extra/a.md.pb"), "one\ntwo\nthree\nfour\nfive\n");
        writeFileSync(join(change, "ours/extra/a.md.pb"), "ONE\ntwo\nthree\nfour\nfive\n");
        writeFileSync(join(t.repo.path, ".patchbook/series"), "tweak\n");
        extra.write("a.md", "one\ntwo\nthree\nfour\nFIVE\n");
        const head = extra.commit("more");
        const store = readdirSync(join(t.tmp, "store/upstreams")).map((d) => join(t.tmp, "store/upstreams", d)).find((s) => !inStore(s, pinOf(t)))!;
        const refOf = (): string => (hasRef(store, head) ? head : "");
        if (before) {
          sh(["git", "fetch", "-q", "--depth=1", extra.path, head], { cwd: store });
          sh(["git", "update-ref", `refs/pins/${head}`, head], { cwd: store });
        }
        const lock = read(join(t.repo.path, ".patchbook/upstream.lock"));
        sh(["chmod", "-R", "a-w", join(change, "ours")], { cwd: t.repo.path });
        try {
          t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
        } finally {
          sh(["chmod", "-R", "u+w", join(change, "ours")], { cwd: t.repo.path });
        }
        expect(refOf()).toBe(before ? head : "");
        expect(read(join(t.repo.path, ".patchbook/upstream.lock"))).toBe(lock);
      }, VendorCase);
    }
  }

  vendorTest("a sync journal that puts back a change file linking out of the repo restores it as a recorded symlink, and no command reads or writes through it", (t) => {
    const extra = extraWithAChange(t, true);
    const repo = t.repo.path;
    const outside = join(t.tmp, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret"), "not patchbook's\n");
    const pin = lockPin(read(join(repo, ".patchbook/upstream.lock")), "extra");
    const saved = "changes/tweak/ours/extra";
    const journal = join(repo, ".patchbook/sync-extra");
    mkdirSync(join(journal, "before", saved), { recursive: true });
    symlinkSync(outside, join(journal, "before", saved, "a.md.pb"));
    writeFileSync(join(journal, "pin"), JSON.stringify({ from: `${pin.commit} ${pin.tree}`, to: "", rewrite: true, added: "", vendor: "vendor/extra", copy: true, made: "" }));
    t.pb(["sync", "extra"], { cwd: repo });
    expect(readlinkSync(join(repo, ".patchbook", saved, "a.md.pb"))).toBe(outside);
    expect(t.pb(["show", "tweak"], { cwd: repo }).stdout).toContain(`+${outside}`);
    t.pb(["status"], { cwd: repo });
    t.pb(["build"], { cwd: repo });
    extra.commit("v2");
    t.pb(["sync", "extra"], { cwd: repo });
    t.pb(["build"], { cwd: repo });
    expect(isSymlink(join(repo, ".patchbook", saved, "a.md.pb"))).toBe(true);
    expect(readdirSync(outside)).toEqual(["secret"]);
    expect(read(join(outside, "secret"))).toBe("not patchbook's\n");
  });

  const failedSyncs: [string, (t: VendorCase, extra: Repo) => void][] = [
    ["the repo's .gitignore hides an upstream file", (t, extra) => {
      t.repo.write(".gitignore", "*.log\n");
      extra.write("c.log", "hidden\n");
      extra.commit("v2");
    }],
    ["the upstream's own .gitignore hides one of its files", (_, extra) => {
      extra.write(".gitignore", "*.log\n");
      extra.write("x.log", "kept\n");
      sh(["git", "add", "-f", "x.log"], { cwd: extra.path });
      extra.commit("v2");
    }],
    ["a file name is too long to write", (_, extra) => {
      const blob = sh(["git", "hash-object", "-w", "a.md"], { cwd: extra.path }).stdout.trim();
      sh(["git", "add", "a.md"], { cwd: extra.path });
      sh(["git", "update-index", "--add", "--cacheinfo", `100644,${blob},z${"x".repeat(300)}`], { cwd: extra.path });
      sh(["git", "commit", "-qm", "v2"], { cwd: extra.path });
    }],
  ];
  for (const [why, move] of failedSyncs) {
    vendorTest(`a failed sync leaves the vendored copy and the changes as they were when ${why}`, (t) => {
      const extra = extraWithAChange(t, true);
      move(t, extra);
      const before = tree(t.repo.path);
      t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
      expect(tree(t.repo.path)).toEqual(before);
      expect(t.pb(["status"], { cwd: t.repo.path }).stdout).toContain("no problems");
    });
  }
});
