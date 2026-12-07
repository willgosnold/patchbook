import { describe, expect } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SyncReport } from "../../src/api.ts";
import { Repo, crashCmd, permissionTest, sh, words } from "../helpers";
import { read, isSymlink, isExecutable, tree, storeOf, checkedUpstream, lockPin, snapshot, ForkCase, forkTest, withHook } from "../e2e-fixtures.ts";

import { intoKeptCommit, gitState, handChange, changeText, copiedApp, editedCopy, upstreamApp, staged, syncedAt, reportOf } from "./fork-shared.ts";

describe("ForkTest", () => {
  for (const kind of ["replace"] as const) {
    forkTest(`a hand-written ${kind} of an edited copy builds after upstream changes the line the copy's edit changed`, (t) => {
      editedCopy(t);
      handChange(t, "over", "Write the copy by hand.", [`${kind} app2.txt`], kind === "replace" ? { "app2.txt": "by hand\n" } : {});
      t.pb(["build"], { cwd: t.fork.path });
      t.fork.commit(kind);
      const copy = (side: string) => read(join(t.fork.path, `.patchbook/changes/copyedit/${side}/app2.txt.pb`));
      const copies = [copy("base"), copy("ours")];
      upstreamApp(t, "six", "6");
      expect(t.pb(["sync"], { cwd: t.fork.path }).stdout).toContain("0 of ours merged cleanly, 0 conflicts, 0 gone.");
      expect([copy("base"), copy("ours")]).toEqual(copies);
      t.pb(["build"], { cwd: t.fork.path });
      expect(t.fork.read("app.txt")).toBe(t.up.read("app.txt"));
      if (kind === "replace") expect(t.fork.read("app2.txt")).toBe("by hand\n");
      else expect(existsSync(join(t.fork.path, "app2.txt"))).toBe(false);
      expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    });
  }

  for (const kind of ["replace"] as const) {
    forkTest(`a hand-written ${kind} of an upstream-path file edit skips it on sync and builds cleanly`, (t) => {
      t.recordFeature();
      handChange(t, "over", "Write the app by hand.", [`${kind} app.txt`], kind === "replace" ? { "app.txt": "by hand\n" } : {});
      t.pb(["build"], { cwd: t.fork.path });
      t.fork.commit(kind);
      const copy = (side: string) => read(join(t.fork.path, `.patchbook/changes/feature/${side}/app.txt.pb`));
      const copies = [copy("base"), copy("ours")];
      upstreamApp(t, "two", "2");
      expect(t.pb(["sync"], { cwd: t.fork.path }).stdout).toContain("0 of ours merged cleanly, 0 conflicts, 0 gone.");
      expect([copy("base"), copy("ours")]).toEqual(copies);
      t.pb(["build"], { cwd: t.fork.path });
      if (kind === "replace") expect(t.fork.read("app.txt")).toBe("by hand\n");
      else expect(existsSync(join(t.fork.path, "app.txt"))).toBe(false);
      expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    });
  }

  forkTest("a hand-written replace over a conflicted upstream-path file edit unblocks build, status and the hook", (t) => {
    t.recordFeature();
    upstreamApp(t, "two", "2");
    const sync = t.pb(["sync"], { cwd: t.fork.path });
    expect(sync.stdout).toContain("0 of ours merged cleanly, 1 conflict, 0 gone.\n  conflict app.txt (change feature)\n");
    handChange(t, "over", "Write the app by hand.", ["replace app.txt"], { "app.txt": "by hand\n" });
    sh(["git", "add", "-A"], { cwd: t.fork.path });
    sh(["git", "commit", "-qm", "by hand"], { cwd: t.fork.path, env: withHook(t) });
    expect(t.fork.read("app.txt")).toBe("by hand\n");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
  });

  forkTest("an upstream-path file edit stays live when a later change copies it before replacing the original", (t) => {
    t.recordFeature();
    handChange(t, "split", "Keep the edited app as app2 and replace app.", ["copy app.txt -> app2.txt", "replace app.txt"], { "app.txt": "by hand\n" });
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("split");
    upstreamApp(t, "six", "SIX");
    expect(t.pb(["sync"], { cwd: t.fork.path }).stdout).toContain("1 of ours merged cleanly, 0 conflicts, 0 gone.");
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("app.txt")).toBe("by hand\n");
    expect(t.fork.read("app2.txt")).toBe(t.up.read("app.txt").replace("two", "TWO"));
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.fork.commit("synced");
    upstreamApp(t, "two", "2");
    const conflict = t.pb(["sync"], { cwd: t.fork.path });
    expect(conflict.stdout).toContain("0 of ours merged cleanly, 1 conflict, 0 gone.\n  conflict app.txt (change feature)\n");
    expect(t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout).toContain("conflict  app.txt: ours has conflict markers");
    t.pb(["build"], { cwd: t.fork.path, code: 1 });
  });

  forkTest("sync merges a stale file edit whose base is behind the pin even when upstream has not moved", (t) => {
    t.recordFeature();
    const oldBase = read(join(t.fork.path, ".patchbook/changes/feature/base/app.txt.pb"));
    const oldOurs = read(join(t.fork.path, ".patchbook/changes/feature/ours/app.txt.pb"));
    upstreamApp(t, "six", "SIX");
    t.pb(["sync"], { cwd: t.fork.path });
    writeFileSync(join(t.fork.path, ".patchbook/changes/feature/base/app.txt.pb"), oldBase);
    writeFileSync(join(t.fork.path, ".patchbook/changes/feature/ours/app.txt.pb"), oldOurs);
    expect(t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout).toContain("stale     app.txt: its base differs from upstream at the pin; run sync");
    const synced = t.pb(["sync"], { cwd: t.fork.path });
    expect(synced.stdout).toContain("0 upstream files changed, 1 of ours merged cleanly, 0 conflicts, 0 gone.");
    expect(synced.stdout).toContain("Next: patchbook status");
    expect(reportOf(t.fork.path).merged).toEqual([{ change: "feature", path: "app.txt" }]);
    expect(reportOf(t.fork.path).upstream).toEqual([]);
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("app.txt")).toBe(t.up.read("app.txt").replace("two", "TWO"));
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    expect(t.pb(["sync"], { cwd: t.fork.path }).stdout).toContain("Nothing to do.");
  });

  forkTest("an edited copy whose source upstream deletes is gone, since no copy reaches it", (t) => {
    editedCopy(t);
    t.up.rm("app.txt");
    t.up.commit("drop app");
    t.pb(["sync"], { cwd: t.fork.path });
    expect(reportOf(t.fork.path).gone).toEqual([{ change: "copyedit", path: "app2.txt", maybe: [] }]);
    const status = t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout;
    expect(status).toContain("gone      changes/second copy app.txt -> app2.txt: app.txt no longer exists\n");
    expect(status).toContain("gone      changes/copyedit file app2.txt: no earlier copy or move of an upstream file reaches it\n");
    const problems = JSON.parse(t.pb(["status", "--json"], { cwd: t.fork.path, code: 1 }).stdout).problems;
    expect(problems).toContainEqual({
      problem: "gone", file: "changes/copyedit", edit: "file app2.txt", detail: "no earlier copy or move of an upstream file reaches it",
    });
  });

  const LOGO = Buffer.from([0, 1, 2, 0xff]);

  forkTest("an edited binary upstream file keeps ours on sync, leaves status clean, and takes upstream's bytes once recorded", (t) => {
    writeFileSync(join(t.up.path, "logo.bin"), LOGO);
    t.up.commit("logo");
    t.pb(["sync"], { cwd: t.fork.path });
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("logo");
    const ours = Buffer.from([0, 9, 2, 0xfe]);
    const theirs = Buffer.from([0, 5, 2, 0xfd]);
    writeFileSync(join(t.fork.path, "logo.bin"), ours);
    expect(t.pb(["record", "logo-edit", "--intent", "Custom logo."], { cwd: t.fork.path }).stdout).toBe("file     logo.bin\n");
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("logo-edit");
    writeFileSync(join(t.up.path, "logo.bin"), theirs);
    t.up.commit("new logo");
    const sync = t.pb(["sync"], { cwd: t.fork.path });
    expect(sync.stdout).toContain("0 of ours merged cleanly, 0 conflicts, 0 gone.");
    expect(sync.stderr).toContain(
      "patchbook: logo.bin (change logo-edit): upstream changed logo.bin, and sync merges only text, so it kept ours. "
      + "To take upstream's file instead, write it over the output and run patchbook record.\n",
    );
    expect(reportOf(t.fork.path).replacedUpstreamChanged).toEqual(["logo-edit: logo.bin"]);
    expect(reportOf(t.fork.path).conflicts).toEqual([]);
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
    expect(readFileSync(join(t.fork.path, "logo.bin"))).toEqual(ours);
    expect(t.pb(["sync"], { cwd: t.fork.path }).stdout).toContain("Nothing to do.");
    writeFileSync(join(t.fork.path, "logo.bin"), theirs);
    expect(t.pb(["record"], { cwd: t.fork.path }).stdout).toContain("file     logo.bin (in logo-edit)\n");
    t.pb(["build"], { cwd: t.fork.path });
    expect(readFileSync(join(t.fork.path, "logo.bin"))).toEqual(theirs);
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
  });

  forkTest("record refuses an edit to a copy's destination into a change before the copy", (t) => {
    handChange(t, "early", "Add an early file.", ["add early.txt"], { "early.txt": "early\n" });
    copiedApp(t);
    const early = changeText(t, "early");
    t.fork.write("app2.txt", t.fork.read("app2.txt").replace("six", "SIX"));
    expect(t.pb(["record", "early"], { cwd: t.fork.path, code: 1 }).stderr).toContain("patchbook: can't record into early:\n"
      + "  file app2.txt: copy app.txt -> app2.txt in second, later in the series, has to come before it\n"
      + "Record into second or a change after it, or into a new change.\n");
    expect(changeText(t, "early")).toBe(early);
    t.pb(["record", "second"], { cwd: t.fork.path });
    expect(changeText(t, "second")).toContain("edits:\n- copy app.txt -> app2.txt\n- file app2.txt\n");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("app2.txt")).toBe(t.up.read("app.txt").replace("six", "SIX"));
  });

  forkTest("record keeps an edited rename of a file that a copy still builds from following upstream", (t) => {
    copiedApp(t);
    sh(["git", "mv", "app.txt", "app3.txt"], { cwd: t.fork.path });
    t.fork.write("app3.txt", t.fork.read("app3.txt").replace("six", "SIX"));
    expect(t.pb(["record", "rename", "--intent", "Rename the app."], { cwd: t.fork.path }).stdout).toBe("move     app.txt -> app3.txt\nfile     app3.txt\n");
    expect(changeText(t, "rename")).toBe("# rename\n\nintent: Rename the app.\n\nedits:\n- move app.txt -> app3.txt\n- file app3.txt\n");
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("rename");
    upstreamApp(t, "one", "ONE");
    expect(t.pb(["sync"], { cwd: t.fork.path }).stdout).toContain("1 of ours merged cleanly, 0 conflicts, 0 gone.");
    t.pb(["build"], { cwd: t.fork.path });
    expect([t.fork.read("app2.txt"), t.fork.read("app3.txt")]).toEqual([t.up.read("app.txt"), t.up.read("app.txt").replace("six", "SIX")]);
    expect(existsSync(join(t.fork.path, "app.txt"))).toBe(false);
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
  });

  forkTest("renaming the folder of an edited folder copy records a folder move, and the copy keeps following upstream", (t) => {
    const SKILL = "# Skill\n\nstep one\n\nstep two\n\nstep three\n";
    t.up.write("skills/a/SKILL.md", SKILL);
    t.up.write("skills/a/notes.md", "notes\n");
    t.up.commit("skills");
    t.pb(["sync"], { cwd: t.fork.path });
    t.fork.commit("sync");
    handChange(t, "second", "Copy skill a.", ["copy skills/a -> skills/b"]);
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("copy");
    t.fork.write("skills/b/SKILL.md", SKILL.replace("step three", "STEP THREE"));
    expect(t.pb(["record", "copyedit", "--intent", "Shout step three in b."], { cwd: t.fork.path }).stdout).toBe("file     skills/b/SKILL.md\n");
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("copyedit");
    sh(["git", "mv", "skills/b", "skills/c"], { cwd: t.fork.path });
    expect(t.pb(["record", "rename", "--intent", "Rename b to c."], { cwd: t.fork.path }).stdout).toBe("move     skills/b -> skills/c\n");
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("rename");
    t.up.write("skills/a/SKILL.md", SKILL.replace("step one", "STEP ONE"));
    t.up.commit("upstream edit");
    expect(t.pb(["sync"], { cwd: t.fork.path }).stdout).toContain("1 of ours merged cleanly, 0 conflicts, 0 gone.");
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("skills/c/SKILL.md")).toBe(SKILL.replace("step one", "STEP ONE").replace("step three", "STEP THREE"));
    expect([t.fork.read("skills/c/notes.md"), existsSync(join(t.fork.path, "skills/b"))]).toEqual(["notes\n", false]);
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
  });

  const copiedEditedCopy = (t: ForkCase): void => {
    editedCopy(t);
    handChange(t, "again", "Copy the copy.", ["copy app2.txt -> app4.txt"]);
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("copy the copy");
    t.fork.write("app4.txt", t.fork.read("app4.txt").replace("four", "FOUR"));
  };

  forkTest("an edit to a copy of an edited copy records its own file edit, and both copies keep following upstream", (t) => {
    copiedEditedCopy(t);
    expect(t.pb(["record", "editd", "--intent", "Shout four in the second copy."], { cwd: t.fork.path }).stdout).toBe("file     app4.txt\n");
    expect(changeText(t, "editd")).toBe("# editd\n\nintent: Shout four in the second copy.\n\nedits:\n- file app4.txt\n");
    expect(changeText(t, "copyedit")).toBe("# copyedit\n\nintent: Shout six in the copy.\n\nedits:\n- file app2.txt\n");
    expect(read(join(t.fork.path, ".patchbook/changes/editd/base/app4.txt.pb"))).toBe(t.up.read("app.txt"));
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("editd");
    upstreamApp(t, "one", "ONE");
    expect(t.pb(["sync"], { cwd: t.fork.path }).stdout).toContain("2 of ours merged cleanly, 0 conflicts, 0 gone.");
    t.pb(["build"], { cwd: t.fork.path });
    const up = t.up.read("app.txt");
    expect([t.fork.read("app.txt"), t.fork.read("app2.txt"), t.fork.read("app4.txt")])
      .toEqual([up, up.replace("six", "SIX"), up.replace("six", "SIX").replace("four", "FOUR")]);
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
  });

  forkTest("an edit to a hand-written move of an edited copy updates the copy's file edit", (t) => {
    editedCopy(t);
    handChange(t, "again", "Move the copy.", ["move app2.txt -> app4.txt"]);
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("move the copy");
    t.fork.write("app4.txt", t.fork.read("app4.txt").replace("four", "FOUR"));
    expect(t.pb(["record", "again", "--intent", "Move the copy."], { cwd: t.fork.path }).stdout).toStartWith("file     app4.txt (in copyedit)\n");
    expect(changeText(t, "again")).toBe("# again\n\nintent: Move the copy.\n\nedits:\n- move app2.txt -> app4.txt\n");
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("edit the moved copy");
    upstreamApp(t, "one", "ONE");
    expect(t.pb(["sync"], { cwd: t.fork.path }).stdout).toContain("1 of ours merged cleanly, 0 conflicts, 0 gone.");
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("app4.txt")).toBe(t.up.read("app.txt").replace("six", "SIX").replace("four", "FOUR"));
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
  });

  forkTest("record refuses a replace into the change whose file edit it would overwrite", (t) => {
    t.fork.write("docs/guide.md", "my guide\n");
    t.pb(["record", "own", "--intent", "Own the guide."], { cwd: t.fork.path });
    handChange(t, "second", "Copy the guide.", ["copy docs/guide.md -> docs/guide2.md"]);
    writeFileSync(join(t.fork.path, ".patchbook/series"), "second\nown\n");
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.write("docs/guide.md", "our guide\n");
    expect(t.pb(["record", "own"], { cwd: t.fork.path, code: 1 }).stderr).toContain("patchbook: can't record into own:\n"
      + "  replace docs/guide.md: own already has its own copy of docs/guide.md\nRecord into a new change.\n");
    expect(t.pb(["record", "apart", "--intent", "Keep our guide apart."], { cwd: t.fork.path }).stdout).toBe("replace  docs/guide.md\n");
    t.pb(["build"], { cwd: t.fork.path });
    expect([t.fork.read("docs/guide.md"), t.fork.read("docs/guide2.md")]).toEqual(["our guide\n", "my guide\n"]);
  });

  const configureSnippets = (t: ForkCase): void => {
    const config = join(t.fork.path, ".patchbook/config.toml");
    writeFileSync(config, read(config) + '\n[placeholders.snippet]\nfile = ".patchbook/snippets.md"\nformat = "sections"\n');
    t.fork.write(".patchbook/snippets.md", "## v\n\nVERSION-1\n");
  };

  // A change that owns `file app.txt`, whose ours copy has `text` where upstream has "three".
  const ownedFileEdit = (t: ForkCase, text: string, placeholders: boolean): string => {
    if (placeholders) configureSnippets(t);
    const ours = t.fork.read("app.txt").replaceAll("three", text);
    handChange(t, "ver", "Name the version.", ["file app.txt"], { "app.txt": ours });
    const base = join(t.fork.path, ".patchbook/changes/ver/base/app.txt.pb");
    mkdirSync(dirname(base), { recursive: true });
    writeFileSync(base, t.fork.read("app.txt"));
    t.pb(["build"], { cwd: t.fork.path });
    return join(t.fork.path, ".patchbook/changes/ver/ours/app.txt.pb");
  };
  const SKIPPED = "skipped  app.txt: its copy in ver uses placeholders; edit that copy directly\n";

  forkTest("record skips a file edit whose ours copy uses a placeholder", (t) => {
    const copy = ownedFileEdit(t, "{{snippet:v}}", true);
    const before = read(copy);
    expect(t.fork.read("app.txt")).toContain("\nVERSION-1\n");
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("one", "ONE"));
    expect(t.pb(["record"], { cwd: t.fork.path }).stdout).toBe(SKIPPED);
    expect(read(copy)).toBe(before);
    expect(read(copy)).toContain("{{snippet:v}}");
    expect(t.fork.read("app.txt")).toStartWith("ONE\n");
  });

  forkTest("record updates a file edit copy that has placeholder text but no placeholders configured", (t) => {
    const copy = ownedFileEdit(t, "{{go:name}}", false);
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("one", "ONE"));
    expect(t.pb(["record"], { cwd: t.fork.path }).stdout).toBe("file     app.txt (in ver)\nintent   ver: Shout the second line.\n");
    expect(read(copy)).toBe("ONE\ntwo\n{{go:name}}\nfour\nfive\nsix\nseven\n");
  });

  const placeholderCopyAndMissingChange = (t: ForkCase): void => {
    ownedFileEdit(t, "{{snippet:v}}", true);
    t.fork.write(".patchbook/series", t.fork.read(".patchbook/series") + "ghost\n");
    t.fork.commit("a problem");
    expect(t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout).toContain("series: no change called ghost");
  };

  forkTest("the hook refuses an edit it can't record when the patchbook has a problem", (t) => {
    placeholderCopyAndMissingChange(t);
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("one", "ONE"));
    sh(["git", "add", "app.txt"], { cwd: t.fork.path });
    const state = gitState(t);
    const files = tree(t.fork.path);
    const refused = intoKeptCommit(t);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("couldn't record these hand edits:\n  app.txt\n");
    expect(gitState(t)).toBe(state);
    expect(tree(t.fork.path)).toEqual(files);
  });

  forkTest("the hook still commits with a problem when every edit is recorded", (t) => {
    placeholderCopyAndMissingChange(t);
    const head = sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout;
    t.fork.write(".patchbook/notes.md", "a note\n");
    sh(["git", "add", ".patchbook/notes.md"], { cwd: t.fork.path });
    const noEdit = intoKeptCommit(t);
    expect(noEdit.code).toBe(0);
    expect(noEdit.stderr).toContain("1 problems, so the output wasn't rebuilt.");
    expect(sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout).not.toBe(head);
    t.fork.write("docs/guide.md", "a better guide\n");
    sh(["git", "add", "docs/guide.md"], { cwd: t.fork.path });
    const recorded = intoKeptCommit(t);
    expect(recorded.code).toBe(0);
    expect(recorded.stderr).toContain("1 problems, so the output wasn't rebuilt.");
    expect(changeText(t, "shout-two")).toContain("- file docs/guide.md");
    expect(sh(["git", "show", "--name-only", "--format=", "HEAD"], { cwd: t.fork.path }).stdout).toContain(".patchbook/changes/shout-two/CHANGE.md");
  });

  const addWithItsCopyGone = (t: ForkCase): void => {
    t.fork.write("new.txt", "new file\n");
    sh(["git", "add", "new.txt"], { cwd: t.fork.path });
    expect(intoKeptCommit(t).code).toBe(0);
    t.fork.rm(".patchbook/changes/shout-two/ours/new.txt.pb");
    t.fork.commit("lose the copy");
    expect(t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout).toContain("add new.txt: its ours copy is missing");
  };

  for (const [name, change] of [["deletes", ["rm", "-q", "new.txt"]]] as const) {
    forkTest(`the hook refuses a commit that ${name} an output a problem dropped`, (t) => {
      addWithItsCopyGone(t);
      sh(["git", ...change], { cwd: t.fork.path });
      const state = gitState(t);
      const files = tree(t.fork.path);
      const refused = intoKeptCommit(t);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("couldn't record these hand edits:\n  new.txt\n");
      expect(gitState(t)).toBe(state);
      expect(tree(t.fork.path)).toEqual(files);
    });
  }

  forkTest("the hook commits a deletion the patchbook makes while it has a problem", (t) => {
    placeholderCopyAndMissingChange(t);
    const change = ".patchbook/changes/ver/CHANGE.md";
    t.fork.write(change, t.fork.read(change) + "- delete docs/guide.md\n");
    sh(["git", "add", change], { cwd: t.fork.path });
    sh(["git", "rm", "-q", "docs/guide.md"], { cwd: t.fork.path });
    const committed = intoKeptCommit(t);
    expect(committed.code).toBe(0);
    expect(committed.stderr).toContain("1 problems, so the output wasn't rebuilt.");
    expect(sh(["git", "show", "--name-only", "--format=", "HEAD"], { cwd: t.fork.path }).stdout).toContain("docs/guide.md");
  });

  forkTest("a symlink the fork adds stays a symlink in the build", (t) => {
    symlinkSync("app.txt", join(t.fork.path, "link"));
    t.pb(["record", "link", "--intent", "Link to the app."], { cwd: t.fork.path });
    unlinkSync(join(t.fork.path, "link"));
    t.pb(["build", "--force"], { cwd: t.fork.path });
    expect(isSymlink(join(t.fork.path, "link"))).toBe(true);
    expect(readlinkSync(join(t.fork.path, "link"))).toBe("app.txt");
  });

  forkTest("a recorded build keeps the executable bit of an upstream script", (t) => {
    t.recordFeature();
    expect(isExecutable(join(t.fork.path, "bin/run.sh"))).toBe(true);
  });

  const twoMovedUpstreams = (t: ForkCase): { lib: Repo; away: string } => {
    const lib = new Repo(join(t.tmp, "lib"));
    lib.write("src/lib.txt", "v1\n");
    lib.commit("lib");
    t.pb(["track", "lib", lib.path, "--path", "src"], { cwd: t.fork.path });
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("six", "SIX"));
    t.up.commit("upstream edit");
    lib.write("src/lib.txt", "v2\n");
    lib.commit("lib v2");
    return { lib, away: join(t.tmp, "lib.away") };
  };
  const lastSync = (t: ForkCase): { upstream: SyncReport; lib?: SyncReport } =>
    Object.fromEntries(syncedAt(t.fork.path).upstreams.map((r) => [r.name, r])) as { upstream: SyncReport; lib?: SyncReport };

  const dropLibFromConfig = (t: ForkCase): void => {
    const config = join(t.fork.path, ".patchbook/config.toml");
    writeFileSync(config, read(config).replace(/\n\[\[upstream\]\]\nname = "lib"[\s\S]*$/, "\n"));
  };

  forkTest("sync keeps the report of an upstream when a later one fails", (t) => {
    const { lib, away } = twoMovedUpstreams(t);
    const before = lockPin(t.fork.read(".patchbook/upstream.lock"), "upstream").commit;
    renameSync(lib.path, away);
    t.pb(["sync"], { cwd: t.fork.path, code: 1 });
    const pin = lockPin(t.fork.read(".patchbook/upstream.lock"), "upstream").commit;
    expect(pin).not.toBe(before);
    expect(Object.keys(lastSync(t))).toEqual(["upstream"]);
    expect(lastSync(t).upstream).toMatchObject({ from: before, to: pin, upstream: ["changed app.txt"] });
    renameSync(away, lib.path);
    const again = t.pb(["sync"], { cwd: t.fork.path }).stdout;
    expect(again).toContain("Nothing to do");
    expect(Object.keys(lastSync(t))).toEqual(["upstream", "lib"]);
    expect(lastSync(t).upstream).toMatchObject({ from: before, to: pin, upstream: ["changed app.txt"] });
    expect(lastSync(t).lib!.upstream).toEqual(["changed lib/lib.txt"]);
    expect(t.pb(["upstream", "upstream", "--diff"], { cwd: t.fork.path }).stdout).toContain("+SIX");
  });

  forkTest("sync drops the report of an upstream no longer in the config", (t) => {
    twoMovedUpstreams(t);
    t.pb(["sync"], { cwd: t.fork.path });
    expect(Object.keys(lastSync(t))).toEqual(["upstream", "lib"]);
    dropLibFromConfig(t);
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("five", "FIVE"));
    t.up.commit("another edit");
    t.pb(["sync"], { cwd: t.fork.path });
    expect(Object.keys(lastSync(t))).toEqual(["upstream"]);
  });

  describe("the report stays out of git", () => {
    const untracked = (t: ForkCase): string[] => sh(["git", "status", "--porcelain", "--untracked-files=all"], { cwd: t.fork.path }).stdout.split("\n").filter((l) => l.startsWith("??"));
    const moveUpstream = (t: ForkCase, old: string, repl: string): void => {
      t.up.write("app.txt", t.up.read("app.txt").replaceAll(old, repl));
      t.up.commit(`${old} to ${repl}`);
    };

    forkTest("sync leaves the report untracked and ignored", (t) => {
      t.recordFeature();
      moveUpstream(t, "six", "SIX");
      t.pb(["sync"], { cwd: t.fork.path });
      expect(lastSync(t).upstream.to).toBeString();
      expect(untracked(t)).toEqual([]);
      sh(["git", "add", "-A"], { cwd: t.fork.path });
      expect(sh(["git", "diff", "--cached", "--name-only"], { cwd: t.fork.path }).stdout).not.toContain("last-sync.json");
    });

    forkTest("sync keeps the rules a user put in the patchbook gitignore", (t) => {
      const rules = join(t.fork.path, ".patchbook/.gitignore");
      writeFileSync(rules, "scratch/\n");
      for (const [old, repl] of [["six", "SIX"], ["five", "FIVE"]] as const) {
        moveUpstream(t, old, repl);
        t.pb(["sync"], { cwd: t.fork.path });
      }
      const lines = read(rules).split("\n");
      expect(lines[0]).toBe("scratch/");
      expect(lines.filter((l) => l === "last-sync.json")).toHaveLength(1);
      expect(untracked(t)).toEqual([]);
    });
  });

  describe("where the OS refuses a write, so not as root", () => {
    permissionTest("sync keeps the pin when the report cannot be written", (t) => {
      const file = join(t.fork.path, ".patchbook/last-sync.json");
      const lock = (): string => t.fork.read(".patchbook/upstream.lock");
      t.up.write("app.txt", t.up.read("app.txt").replaceAll("six", "SIX"));
      t.up.commit("first edit");
      t.pb(["sync"], { cwd: t.fork.path });
      const reported = read(file);
      const pinned = lock();
      t.up.write("app.txt", t.up.read("app.txt").replaceAll("five", "FIVE"));
      const second = t.up.commit("second edit");
      chmodSync(file, 0o444);
      try {
        t.pb(["sync"], { cwd: t.fork.path, code: 1 });
        expect(lock()).toBe(pinned);
        expect(read(file)).toBe(reported);
      } finally {
        chmodSync(file, 0o644);
      }
      t.pb(["sync"], { cwd: t.fork.path });
      expect(lastSync(t).upstream.to).toBe(second);
      expect(lock()).not.toBe(pinned);
    }, ForkCase);

    for (const name of ["config.toml"]) {
      forkTest(`sync refuses a ${name} that is a link`, (t) => {
        t.up.write("app.txt", t.up.read("app.txt").replaceAll("six", "SIX"));
        t.up.commit("first edit");
        t.pb(["sync"], { cwd: t.fork.path });
        const file = join(t.fork.path, ".patchbook", name);
        const kept = join(t.tmp, name);
        if (existsSync(file)) renameSync(file, kept);
        else writeFileSync(kept, "");
        symlinkSync(kept, file);
        const was = read(kept);
        t.up.write("app.txt", t.up.read("app.txt").replaceAll("five", "FIVE"));
        t.up.commit("second edit");
        expect(t.pb(["sync"], { cwd: t.fork.path, code: 1 }).stderr).toContain(`.patchbook/${name} is a link`);
        expect(read(kept)).toBe(was);
      });
    }

    for (const [how, link] of [["top", "dirlink"]] as const) {
      forkTest(`sync refuses to put a saved copy back through a ${how} link in the patchbook`, (t) => {
        const outside = join(t.tmp, "outside-recover");
        mkdirSync(outside);
        mkdirSync(dirname(join(t.fork.path, ".patchbook", link)), { recursive: true });
        symlinkSync(outside, join(t.fork.path, ".patchbook", link));
        const [commit, pinTree] = read(join(t.fork.path, ".patchbook/upstream.lock")).match(/[0-9a-f]{40}/g)!;
        const journal = join(t.fork.path, ".patchbook/sync-upstream");
        mkdirSync(join(journal, "before", link), { recursive: true });
        writeFileSync(join(journal, "before", link, "evil.txt"), "PWNED\n");
        const to = `${"0".repeat(40)} ${"1".repeat(40)}`;
        writeFileSync(join(journal, "pin"), JSON.stringify({ from: `${commit} ${pinTree}`, to, rewrite: false, added: "", vendor: "", copy: false, made: "" }));
        const out = t.pb(["sync"], { cwd: t.fork.path, code: 1 });
        expect(out.stderr).toContain(`its before/${link}/evil.txt is not one a sync saves`);
        expect(readdirSync(outside)).toEqual([]);
      });
    }

    for (const [how, args] of [["set", ["start.install_skill", "false"]]] as const) {
      forkTest(`config project ${how} refuses a config TOML that is a link`, (t) => {
        const file = join(t.fork.path, ".patchbook/config.toml");
        const kept = join(t.tmp, "config.toml");
        renameSync(file, kept);
        symlinkSync(kept, file);
        const was = read(kept);
        const out = t.pb(["config", "--project", ...args], { cwd: t.fork.path, code: 1 });
        expect(out.stderr).toContain(".patchbook/config.toml is a link");
        expect(read(kept)).toBe(was);
      });
    }

    for (const name of ["config.toml"]) {
      forkTest(`track refuses a ${name} that is a link`, (t) => {
        const file = join(t.fork.path, ".patchbook", name);
        const kept = join(t.tmp, name);
        renameSync(file, kept);
        symlinkSync(kept, file);
        const was = read(kept);
        const more = new Repo(join(t.tmp, "more"));
        more.write("b.md", "b\n");
        more.commit("b");
        expect(t.pb(["track", "more", more.path], { cwd: t.fork.path, code: 1 }).stderr).toContain(`.patchbook/${name} is a link`);
        expect(read(kept)).toBe(was);
      });
    }
  });

  describe("killed by crash injection", () => {
    const killedBeforeWriting = (t: ForkCase, path: string, args: string[]): void => {
      const env = { ...t.env, CRASH_BEFORE_WRITE: path };
      sh([...crashCmd(), ...args], { cwd: t.fork.path, env, check: false });
    };

    forkTest("a sync of one upstream first undoes a killed sync of another and its report", (t) => {
      const { lib } = twoMovedUpstreams(t);
      t.pb(["sync"], { cwd: t.fork.path });
      const reported = lastSync(t);
      const lock = t.fork.read(".patchbook/upstream.lock");
      t.up.write("app.txt", t.up.read("app.txt").replaceAll("five", "FIVE"));
      t.up.commit("second edit");
      lib.write("src/lib.txt", "v3\n");
      lib.commit("lib v3");
      killedBeforeWriting(t, "/.patchbook/sync-upstream/lock", ["sync", "upstream"]);
      expect(t.fork.read(".patchbook/upstream.lock")).toBe(lock);
      expect(lastSync(t).upstream).not.toEqual(reported.upstream);
      t.pb(["sync", "lib"], { cwd: t.fork.path });
      expect(lastSync(t).upstream).toEqual(reported.upstream);
      t.pb(["sync"], { cwd: t.fork.path });
      expect(lastSync(t).lib).toMatchObject({ from: reported.lib!.to, upstream: ["changed lib/lib.txt"] });
    });
  });

  forkTest("sync refuses a last-sync.json that does not parse and changes nothing", (t) => {
    writeFileSync(join(t.fork.path, ".patchbook/last-sync.json"), "{ not json");
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("six", "SIX"));
    t.up.commit("upstream edit");
    const before = tree(t.fork.path);
    const { stderr } = t.pb(["sync"], { cwd: t.fork.path, code: 1 });
    expect(stderr).toContain('patchbook: .patchbook/last-sync.json isn\'t JSON: line 1, column 3: expected a key in double quotes, not "n".');
    expect(stderr).toContain("It only reports past syncs: delete it, and the next patchbook sync writes a new one.");
    expect(tree(t.fork.path)).toEqual(before);
  });

  forkTest("track adds a second upstream to a fork", (t) => {
    const lib = new Repo(join(t.tmp, "lib"));
    lib.write("src/lib.txt", "v1\n");
    lib.commit("lib");
    t.pb(["track", "lib", lib.path, "--path", "src"], { cwd: t.fork.path });
    t.pb(["build", "--commit"], { cwd: t.fork.path });
    expect(t.fork.read("lib/lib.txt")).toBe("v1\n");
    lib.write("src/lib.txt", "v2\n");
    lib.commit("lib v2");
    const check = t.pb(["check"], { cwd: t.fork.path, code: 10 }).stdout;
    expect(checkedUpstream(check, "lib").moved).toBeTruthy();
    expect(checkedUpstream(check, "upstream").moved).toBeFalsy();
    t.pb(["sync", "lib"], { cwd: t.fork.path });
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("lib/lib.txt")).toBe("v2\n");
    expect(words(t.fork.read("app.txt"))[1]).toBe("two");
  });

  forkTest("sync changes nothing when the pin ref cannot be written", (t) => {
    const lib = new Repo(join(t.tmp, "lib"));
    lib.write("src/lib.txt", "a\nb\nc\nd\ne\n");
    lib.commit("lib");
    t.pb(["track", "lib", lib.path, "--path", "src"], { cwd: t.fork.path });
    t.pb(["build", "--commit"], { cwd: t.fork.path });
    t.fork.write("lib/lib.txt", "A\nb\nc\nd\ne\n");
    t.pb(["record", "shout", "--intent", "Shout the first line."], { cwd: t.fork.path });
    const before = sh(["git", "status", "--porcelain", "--untracked-files=all"], { cwd: t.fork.path }).stdout;
    const lock = read(join(t.fork.path, ".patchbook/upstream.lock"));
    const changes = join(t.fork.path, ".patchbook/changes/shout");
    const files = (): string[] => sh(["find", ".", "-type", "f", "-exec", "cat", "{}", "+"], { cwd: changes }).stdout.split("\n");
    const ours = files();
    lib.write("src/lib.txt", "a\nb\nc\nd\nE\n");
    lib.commit("lib v2");
    mkdirSync(join(storeOf(t), "refs/patchbook"), { recursive: true });
    writeFileSync(join(storeOf(t), "refs/patchbook/holds"), "");
    t.pb(["sync", "lib"], { cwd: t.fork.path, code: 1 });
    expect(files()).toEqual(ours);
    expect(read(join(t.fork.path, ".patchbook/upstream.lock"))).toBe(lock);
    expect(sh(["git", "status", "--porcelain", "--untracked-files=all"], { cwd: t.fork.path }).stdout).toBe(before);
  });

  const trackVendored = (t: ForkCase): Repo => {
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "one\n");
    extra.write("lib/b.md", "bee\n");
    extra.commit("start");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.fork.path });
    t.fork.commit("track extra");
    return extra;
  };

  for (const state of ["missing"]) {
    forkTest(`status, build and the hook name a vendored copy that is ${state} without a git error`, (t) => {
      trackVendored(t);
      rmSync(join(t.fork.path, "vendor/extra"), { recursive: true });
      if (state === "empty") mkdirSync(join(t.fork.path, "vendor/extra"));
      t.fork.write("note.txt", "a note\n");
      sh(["git", "add", "note.txt"], { cwd: t.fork.path });
      const hook = { ...t.env, PATCHBOOK_HOOK: "1", PATCHBOOK_INTENT: "Add a note." };
      for (const run of [
        t.pb(["status"], { cwd: t.fork.path, code: null }),
        t.pb(["build"], { cwd: t.fork.path, code: null }),
        sh(["git", "commit", "-qm", "note"], { cwd: t.fork.path, env: hook, check: false }),
      ]) {
        expect(run.stderr).not.toContain("fatal:");
        expect(run.code).toBe(1);
        expect(run.stderr).toContain("vendor/extra");
        expect(run.stderr).toContain("sync");
      }
    });
  }

  forkTest("a partial commit moves the pin only with the vendored copy", (t) => {
    const extra = trackVendored(t);
    extra.write("a.md", "two\n");
    extra.commit("bump");
    t.pb(["sync", "extra"], { cwd: t.fork.path });
    t.fork.write("note.txt", "a note\n");
    sh(["git", "add", "note.txt"], { cwd: t.fork.path });
    const commit = (...paths: string[]) =>
      sh(["git", "commit", "-qm", "note", "--", ...paths], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "1" }, check: false });
    const [head, porcelain] = [sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout, sh(["git", "status", "--short"], { cwd: t.fork.path }).stdout];
    const refused = commit("note.txt", ".patchbook/upstream.lock");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("it moves the pin of extra in .patchbook/upstream.lock but not its vendored copy, vendor/extra");
    expect(sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout).toBe(head);
    expect(sh(["git", "status", "--short"], { cwd: t.fork.path }).stdout).toBe(porcelain);
    expect(commit("note.txt", ".patchbook/upstream.lock", "vendor/extra").code).toBe(0);
    expect(sh(["git", "show", "HEAD:vendor/extra/a.md"], { cwd: t.fork.path }).stdout).toBe("two\n");
    sh(["git", "clone", "-q", ".", "../clone"], { cwd: t.fork.path });
    expect(t.pb(["status"], { cwd: join(t.tmp, "clone"), code: null }).stdout).toContain("no problems");
  });

  const harms: [string, (vendor: string) => void][] = [
    ["a hand-edited", (vendor) => writeFileSync(join(vendor, "a.md"), "HAND EDIT\n")],
  ];
  for (const [state, harm] of harms) {
    forkTest(`sync rewrites ${state} vendored copy when upstream has not moved`, (t) => {
      trackVendored(t);
      const before = tree(t.fork.path);
      harm(join(t.fork.path, "vendor/extra"));
      t.pb(["status"], { cwd: t.fork.path, code: 1 });

      const synced = t.pb(["sync", "extra"], { cwd: t.fork.path });
      expect(synced.stdout).toContain("matches the pin");
      expect(synced.stdout).toContain("Rewrote the vendored copy, which did not.");
      expect(tree(t.fork.path)).toEqual(before);
      expect(staged(t)).toEqual([]);
      expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
      expect(t.pb(["sync", "extra"], { cwd: t.fork.path }).stdout).toContain("Nothing to do.");
    });
  }

  const notAFolder: [string, (t: ForkCase, vendor: string) => string | null][] = [
    ["a symlink to a folder outside the repo", (t, vendor) => {
      const outside = join(t.tmp, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "a.md"), "outside\n");
      symlinkSync(outside, vendor);
      return join(outside, "a.md");
    }],
  ];
  for (const [state, harm] of notAFolder) {
    forkTest(`sync rewrites ${state} at the vendor path when upstream has not moved`, (t) => {
      trackVendored(t);
      const before = tree(t.fork.path);
      const vendor = join(t.fork.path, "vendor/extra");
      rmSync(vendor, { recursive: true });
      const outside = harm(t, vendor);

      const synced = t.pb(["sync", "extra"], { cwd: t.fork.path });
      expect(synced.stdout).toContain("Rewrote the vendored copy, which did not.");
      if (outside) expect(readFileSync(outside, "utf8")).toBe("outside\n");
      expect(lstatSync(vendor).isDirectory()).toBe(true);
      expect(tree(t.fork.path)).toEqual(before);
      expect(staged(t)).toEqual([]);
      expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    });
  }

  forkTest("a symlink at the vendor path comes back as a link when the rewrite does not verify", (t) => {
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "one\n");
    extra.write("debug.log", "noise\n");
    extra.commit("start");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.fork.path });
    t.fork.write(".gitignore", "vendor/extra/*.log\n");
    t.fork.commit("track extra, hide its logs");
    const outside = join(t.tmp, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "a.md"), "outside\n");
    const vendor = join(t.fork.path, "vendor/extra");
    rmSync(vendor, { recursive: true });
    symlinkSync(outside, vendor);

    expect(t.pb(["sync", "extra"], { cwd: t.fork.path, code: 1 }).stderr).toContain("Does a .gitignore hide upstream files?");
    expect(lstatSync(vendor).isSymbolicLink()).toBe(true);
    expect(readlinkSync(vendor)).toBe(outside);
    expect(readFileSync(join(outside, "a.md"), "utf8")).toBe("outside\n");
    expect(readdirSync(outside)).toEqual(["a.md"]);
  });

  forkTest("sync leaves a vendored copy that gitignore hides as it was when upstream has not moved", (t) => {
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "one\n");
    extra.write("debug.log", "noise\n");
    extra.commit("start");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.fork.path });
    t.fork.write(".gitignore", "vendor/extra/*.log\n");
    t.fork.commit("track extra, hide its logs");
    const before = tree(t.fork.path);

    const synced = t.pb(["sync", "extra"], { cwd: t.fork.path, code: 1 });
    expect(synced.stderr).toContain("Does a .gitignore hide upstream files?");
    expect(tree(t.fork.path)).toEqual(before);
  });

  const hooked = (t: ForkCase, args: string[]) =>
    sh(["git", ...args], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "1", PATCHBOOK_INTENT: "Move the files out." }, check: false });

  for (const rule of ["vendor/extra/"]) {
    forkTest(`a vendored copy that gitignore hides says which rule hides it ${rule}`, (t) => {
      trackVendored(t);
      t.fork.write(".gitignore", `${rule}\n`);
      const message = `.gitignore hides the vendored copy of extra (vendor/extra), by the rule ${rule} at .gitignore:1`;
      for (const args of [["status"], ["build"]]) {
        const out = t.pb(args, { cwd: t.fork.path, code: 1 });
        expect(out.stderr).toContain(message);
        expect(out.stderr).toContain("change that rule, or move the vendor folder of upstream extra in .patchbook/config.toml");
        expect(out.stderr).not.toContain("git add --");
      }
      const commit = hooked(t, ["commit", "-qam", "hidden"]);
      expect(commit.code).not.toBe(0);
      expect(commit.stderr).toContain(message);
      expect(commit.stderr).not.toContain("git add --");
      expect(snapshot(join(t.fork.path, "vendor/extra"))).toEqual({ "a.md": "one\n", "lib/b.md": "bee\n" });
    });
  }

  for (const what of ["file", "link"]) {
    forkTest(`a vendor path that is a ${what} says the vendored copy is not a folder`, (t) => {
      trackVendored(t);
      const vendor = join(t.fork.path, "vendor/extra");
      rmSync(vendor, { recursive: true });
      if (what === "file") writeFileSync(vendor, "x\n");
      else symlinkSync(join(t.tmp, "extra"), vendor);
      for (const args of [["status"], ["build"]]) {
        const out = t.pb(args, { cwd: t.fork.path, code: 1 });
        expect(out.stderr).toContain(`the vendored copy of extra (vendor/extra) is a ${what}, not a folder`);
        expect(out.stderr).toContain("Delete it, then run: patchbook sync extra");
        expect(out.stderr).not.toContain("write-tree");
      }
      unlinkSync(vendor);
      t.pb(["sync", "extra"], { cwd: t.fork.path });
      expect(snapshot(vendor)).toEqual({ "a.md": "one\n", "lib/b.md": "bee\n" });
    });
  }

  const vendoredInHead = (t: ForkCase): string[] =>
    sh(["git", "ls-tree", "-r", "--name-only", "HEAD"], { cwd: t.fork.path }).stdout.split("\n").filter((p) => p.startsWith("vendor/"));
  const pinnedCopy = ["vendor/extra/a.md", "vendor/extra/lib/b.md"];

  forkTest("a commit does not record a vendored copy that differs from the pin", (t) => {
    trackVendored(t);
    const head = sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout;
    writeFileSync(join(t.fork.path, "vendor/extra/a.md"), "HAND EDIT\n");
    sh(["git", "add", "-A"], { cwd: t.fork.path });
    const commit = hooked(t, ["commit", "-qm", "edit the copy"]);
    expect(commit.code).not.toBe(0);
    expect(commit.stderr).toContain("differs from the pin");
    expect(sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout).toBe(head);
    expect(vendoredInHead(t)).toEqual(pinnedCopy);
    expect(sh(["git", "show", "HEAD:vendor/extra/a.md"], { cwd: t.fork.path }).stdout).toBe("one\n");
  });

  forkTest("init refuses vendor in the fork layout and writes nothing", (t) => {
    sh(["git", "clone", "-q", t.up.path, "plain"], { cwd: t.tmp });
    const plain = join(t.tmp, "plain");
    const init = t.pb(["init", "--upstream", t.up.path, "--vendor", "lib"], { cwd: plain, code: 2 });
    expect(init.stderr).toContain("--vendor needs --output-to");
    expect(init.stderr).toContain("the root upstream of a fork builds into the whole repo");
    expect(existsSync(join(plain, ".patchbook"))).toBe(false);
    expect(sh(["git", "remote"], { cwd: plain }).stdout).not.toContain("upstream");
  });

  const trackHidden = (t: ForkCase): void => {
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "one\n");
    extra.write("debug.log", "noise\n");
    extra.commit("start");
    t.fork.write(".gitignore", "deep/vendor/extra/*.log\n");
    const tracked = t.pb(["track", "extra", extra.path, "--vendor", "deep/vendor/extra"], { cwd: t.fork.path, code: 1 });
    expect(tracked.stderr).toContain("the vendored copy of extra hashes to");
  };

  forkTest("a first copy that does not verify leaves the folders that were there", (t) => {
    t.fork.write("deep/notes.txt", "mine\n");
    trackHidden(t);
    expect(readdirSync(join(t.fork.path, "deep"))).toEqual(["notes.txt"]);
  });

  const leftover = "couldn't delete .patchbook/sync-extra";
  const inJournal = (t: ForkCase): string[] => staged(t).filter((p) => p.startsWith(".patchbook/sync-"));
  const outsideJournal = (t: ForkCase): Record<string, string> =>
    Object.fromEntries(Object.entries(tree(t.fork.path)).filter(([p]) => !p.startsWith(".patchbook/sync-")));

  describe.skipIf(process.getuid?.() === 0)("where chmod blocks deletes, so not as root", () => {
    const moveWithAReadOnlyOldCopy = (t: ForkCase): Repo => {
      const extra = trackVendored(t);
      chmodSync(join(t.fork.path, "vendor/extra/lib"), 0o555);
      extra.write("a.md", "two\n");
      extra.commit("move");
      const first = t.pb(["sync", "extra"], { cwd: t.fork.path });
      expect(first.stdout).toContain("extra: pinned");
      expect(first.stderr).toContain(leftover);
      expect(first.stderr).toContain("git ignores it");
      return extra;
    };
    const unlock = (t: ForkCase): void => void sh(["chmod", "-R", "u+w", "."], { cwd: t.fork.path });

    forkTest("sync finishes and warns when the old vendored copy cannot be deleted", (t) => {
      try {
        const extra = moveWithAReadOnlyOldCopy(t);
        expect(t.fork.read("vendor/extra/a.md")).toBe("two\n");
        expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
        expect(inJournal(t)).toEqual([]);

        const unmoved = t.pb(["sync", "extra"], { cwd: t.fork.path });
        expect(unmoved.stdout).toContain("Nothing to do.");
        expect(unmoved.stderr).toContain(leftover);

        extra.write("a.md", "three\n");
        extra.commit("move again");
        const moved = t.pb(["sync", "extra"], { cwd: t.fork.path });
        expect(moved.stdout).toContain("extra: pinned");
        expect(moved.stderr).toContain(leftover);
        expect(t.fork.read("vendor/extra/a.md")).toBe("three\n");
        expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
        expect(inJournal(t)).toEqual([]);
      } finally {
        unlock(t);
      }
      const cleared = t.pb(["sync", "extra"], { cwd: t.fork.path });
      expect(cleared.stderr).toBe("");
      expect(existsSync(join(t.fork.path, ".patchbook/sync-extra"))).toBe(false);
    });

    forkTest("sync warns about an old copy it can neither delete nor move and moves no pin past it", (t) => {
      const extra = trackVendored(t);
      t.fork.write(".patchbook/sync-extra/.gitignore", "*\n");
      t.fork.write(".patchbook/sync-extra/old/a.md", "one\n");
      try {
        chmodSync(join(t.fork.path, ".patchbook/sync-extra/old"), 0o555);
        const unmoved = t.pb(["sync", "extra"], { cwd: t.fork.path });
        expect(unmoved.stdout).toContain("Nothing to do.");
        expect(unmoved.stderr).toContain(leftover);
        expect(inJournal(t)).toEqual([]);

        extra.write("a.md", "two\n");
        extra.commit("move");
        const before = outsideJournal(t);
        const moved = t.pb(["sync", "extra"], { cwd: t.fork.path, code: 1 });
        expect(moved.stderr).toContain("couldn't delete .patchbook/sync-extra/old");
        expect(outsideJournal(t)).toEqual(before);
      } finally {
        unlock(t);
      }
      expect(t.pb(["sync", "extra"], { cwd: t.fork.path }).stdout).toContain("extra: pinned");
      expect(existsSync(join(t.fork.path, ".patchbook/sync-extra"))).toBe(false);
    });
  });

  forkTest("sync rewrites a missing vendored copy while merging a stale file edit at the same pin", (t) => {
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "one\ntwo\nthree\nfour\n");
    extra.commit("start");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.fork.path });
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("track extra");
    t.fork.write("extra/a.md", "one\nTWO\nthree\nfour\n");
    t.pb(["record", "extra-edit", "--intent", "Shout two in extra."], { cwd: t.fork.path });
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("extra-edit");
    const oldBase = read(join(t.fork.path, ".patchbook/changes/extra-edit/base/extra/a.md.pb"));
    const oldOurs = read(join(t.fork.path, ".patchbook/changes/extra-edit/ours/extra/a.md.pb"));
    extra.write("a.md", "one\ntwo\nthree\nFOUR\n");
    extra.commit("shout four");
    t.pb(["sync", "extra"], { cwd: t.fork.path });
    writeFileSync(join(t.fork.path, ".patchbook/changes/extra-edit/base/extra/a.md.pb"), oldBase);
    writeFileSync(join(t.fork.path, ".patchbook/changes/extra-edit/ours/extra/a.md.pb"), oldOurs);
    rmSync(join(t.fork.path, "vendor/extra"), { recursive: true });
    const synced = t.pb(["sync", "extra"], { cwd: t.fork.path });
    expect(synced.stdout).toContain("0 upstream files changed, 1 of ours merged cleanly, 0 conflicts, 0 gone.");
    expect(t.fork.read("vendor/extra/a.md")).toBe("one\ntwo\nthree\nFOUR\n");
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("extra/a.md")).toBe("one\nTWO\nthree\nFOUR\n");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
  });
});
