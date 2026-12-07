import { describe, expect } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Repo, dedent, sh, words } from "../helpers";
import { read, isSymlink, tree, lockPin, ForkCase, VendorCase, forkTest, vendorTest, SKILL_FILE } from "../e2e-fixtures.ts";

import { unlisted, stale, hookCommit, committed, porcelain, syncAndBuild, inHead, shoutThenSync, headMode, changeText } from "./fork-shared.ts";

describe("ForkTest", () => {
  forkTest("upstream refuses an empty --export or --since and writes nothing", (t) => {
    const before = tree(t.fork.path);
    for (const [args, flag] of [[["--export", ""], "--export"], [["--since", ""], "--since"]] as const) {
      const r = t.pb(["upstream", "upstream", ...args], { cwd: t.fork.path, code: 2 });
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe(`patchbook upstream: ${flag} needs a value\nRun \`patchbook upstream --help\` for its arguments and options.\n`);
    }
    expect(tree(t.fork.path)).toEqual(before);
  });

  forkTest("upstream --diff reads its path literally, not as a glob", (t) => {
    t.up.write("docs/a.md", "a\n");
    t.up.write("docs2/b.md", "b\n");
    t.up.commit("docs");
    t.pb(["sync"], { cwd: t.fork.path });
    expect(t.pb(["upstream", "upstream", "docs*", "--diff"], { cwd: t.fork.path }).stdout).toBe("");
    const docs = t.pb(["upstream", "upstream", "docs", "--diff"], { cwd: t.fork.path }).stdout;
    expect(docs).toContain("+++ b/docs/a.md");
    expect(docs).not.toContain("docs2");
  });

  forkTest("upstream --since resolves a name in the upstream, not in the fork", (t) => {
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("six", "SIX"));
    t.up.commit("upstream edit");
    t.pb(["sync"], { cwd: t.fork.path });
    const head = t.pb(["upstream", "upstream", "--since", "HEAD"], { cwd: t.fork.path }).stdout;
    expect(head).toBe("");
    expect(t.pb(["upstream", "upstream", "--since", "main"], { cwd: t.fork.path }).stdout).toBe("");
    expect(t.pb(["upstream", "upstream", "--since", "HEAD~1"], { cwd: t.fork.path }).stdout).toContain("-six\n+SIX\n");
  });

  forkTest("upstream --since takes an upstream commit id, outside the pin's history or with ~1", (t) => {
    const first = lockPin(t.fork.read(".patchbook/upstream.lock"), "upstream").commit;
    sh(["git", "checkout", "-q", "--orphan", "rewrite"], { cwd: t.up.path });
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("six", "SIX"));
    t.up.commit("rewritten");
    sh(["git", "branch", "-q", "-f", "main", "rewrite"], { cwd: t.up.path });
    sh(["git", "checkout", "-q", "main"], { cwd: t.up.path });
    t.pb(["sync"], { cwd: t.fork.path });
    expect(t.pb(["upstream", "upstream", "--since", first], { cwd: t.fork.path }).stdout).toContain("+SIX");
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("five", "FIVE"));
    const newer = t.up.commit("after the pin");
    sh(["git", "fetch", "-q", t.up.path, "+main:refs/remotes/upstream/main"], { cwd: t.fork.path });
    expect(t.pb(["upstream", "upstream", "--since", newer], { cwd: t.fork.path }).stdout).toContain("-FIVE");
    expect(t.pb(["upstream", "upstream", "--since", `${newer}~1`], { cwd: t.fork.path }).stdout).toBe("");
    expect(t.pb(["upstream", "upstream", "--since", "upstream/main~1"], { cwd: t.fork.path }).stdout).toBe("");
    sh(["git", "branch", "upstream-base", first], { cwd: t.fork.path });
    expect(t.pb(["upstream", "upstream", "--since", "upstream-base"], { cwd: t.fork.path }).stdout).toContain("+SIX");
  });

  describe("a json placeholder file", () => {
    const useJson = (t: VendorCase, json: string): string => {
      const entries = t.missingScaffoldPatchBuild();
      const config = join(t.repo.path, ".patchbook/config.toml");
      writeFileSync(config, read(config) + '\n[placeholders.str]\nfile = ".patchbook/strings.json"\nformat = "json"\n');
      t.repo.write(".patchbook/strings.json", json);
      writeFileSync(entries, read(entries).replaceAll("{{snippet:greet}}", "{{str:greet}} {{str:tools}}"));
      return entries;
    };

    vendorTest("a JSON placeholder file fills a string and a list of strings", (t) => {
      useJson(t, '{"_note": 5, "greet": "Say hello in T3.", "tools": ["a", "b"]}');
      t.pb(["build"], { cwd: t.repo.path });
      expect(t.repo.read("skills/hello/SKILL.md")).toContain("Say hello in T3. a, b\n");
      expect(t.pb(["status"], { cwd: t.repo.path }).stdout).toContain("no problems");
    });

    vendorTest("a missing placeholder file is refused naming the file", (t) => {
      useJson(t, '{"greet": "Say hello in T3.", "tools": "a"}');
      t.pb(["build"], { cwd: t.repo.path });
      rmSync(join(t.repo.path, ".patchbook/strings.json"));
      const before = tree(t.repo.path);
      for (const command of ["build", "status"]) {
        const { stderr } = t.pb([command], { cwd: t.repo.path, code: 1 });
        expect(stderr).toBe(
          'patchbook: .patchbook/strings.json, the file of [placeholders.str], is missing. Put it back, such as with `git submodule update --init` for a submodule, or change file of [placeholders.str] in .patchbook/config.toml.\n',
        );
      }
      expect(tree(t.repo.path)).toEqual(before);
    });
  });

  forkTest("record writes the name and intent", (t) => {
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    const out = t.pb(["record"], { cwd: t.fork.path });
    expect(out.stdout).toContain("shout: Shout the second line.");
    const change = read(join(t.fork.path, ".patchbook/changes/shout/CHANGE.md"));
    expect(change).toContain("intent: Shout the second line.");
    expect(change).toContain("- file app.txt");
    expect(read(join(t.tmp, "prompt.txt"))).toContain("+TWO");
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("three", "THREE"));
    t.pb(["record"], { cwd: t.fork.path });
    expect(read(join(t.fork.path, ".patchbook/changes/shout/CHANGE.md")).split("intent:").length - 1).toBe(1);
    expect(t.pb(["show", "shout"], { cwd: t.fork.path }).stdout).toContain("THREE");
    unlinkSync(join(t.tmp, "prompt.txt"));
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("one", "ONE"));
    expect(t.pb(["record"], { cwd: t.fork.path }).stdout).toBe("file     app.txt (in shout)\nintent   shout: Shout the second line.\n");
    expect(read(join(t.tmp, "prompt.txt"))).toContain("+ONE\n+TWO\n+THREE\n");
  });

  forkTest("show says when a change has no intent yet", (t) => {
    mkdirSync(join(t.fork.path, ".patchbook/changes/noted"), { recursive: true });
    writeFileSync(join(t.fork.path, ".patchbook/changes/noted/CHANGE.md"), "# noted\n\nintent:\n\nedits:\n");
    appendFileSync(join(t.fork.path, ".patchbook/series"), "noted\n");
    const shown = t.pb(["show", "noted"], { cwd: t.fork.path }).stdout;
    expect(shown).toStartWith("noted: (no intent yet)\n");
    expect(shown).not.toContain("None");
    expect(t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout).toContain("it has no intent");
  });

  forkTest("record keeps a given intent when no name is given", (t) => {
    const prompt = join(t.tmp, "prompt.txt");
    const intent = "Make the second line loud so it stands out.";
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    const out = t.pb(["record", "--intent", intent], { cwd: t.fork.path });
    expect(existsSync(prompt)).toBe(false);
    expect(out.stdout).toContain(`make-the-second-line: ${intent}`);
    const change = join(t.fork.path, ".patchbook/changes/make-the-second-line/CHANGE.md");
    expect(read(change)).toContain(`intent: ${intent}`);
    t.fork.write("extra.txt", "ours\n");
    t.pb(["record", "--intent", "Make the second line of the new file ours."], { cwd: t.fork.path });
    expect(existsSync(prompt)).toBe(false);
    expect(read(join(t.fork.path, ".patchbook/changes/make-the-second-line-2/CHANGE.md"))).toContain("- add extra.txt");
    expect(read(change)).toContain(`intent: ${intent}`);
  });

  forkTest("commit with an intent does not need the model", (t) => {
    writeFileSync(join(t.tmp, "bin/claude"), "#!/bin/sh\nexit 1\n");
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    const intent = "Make the second line loud.";
    sh(["git", "commit", "-qam", "shout"], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "1", PATCHBOOK_INTENT: intent } });
    expect(read(join(t.fork.path, ".patchbook/changes/make-the-second-line/CHANGE.md"))).toContain(`intent: ${intent}`);
    expect(sh(["git", "status", "--porcelain"], { cwd: t.fork.path }).stdout).toBe("");
  });

  const changeNames = (t: ForkCase): string[] => readdirSync(join(t.fork.path, ".patchbook/changes"));

  forkTest("record names a change from the first four words of an intent", (t) => {
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    t.pb(["record", "--intent", "One two three four five six."], { cwd: t.fork.path });
    expect(changeNames(t)).toEqual(["one-two-three-four"]);
  });

  forkTest("status reports every unlisted change entry without writing", (t) => {
    const dir = join(t.fork.path, ".patchbook/changes");
    mkdirSync(join(dir, "ours-only/ours"), { recursive: true });
    writeFileSync(join(dir, "ours-only/ours/app.txt.pb"), "saved copy\n");
    mkdirSync(join(dir, "empty-only"));
    writeFileSync(join(dir, "plain-file"), "saved file\n");
    mkdirSync(join(dir, "bad name"));
    const before = tree(t.fork.path);
    const folders = ["empty-only", "ours-only"];
    const others = ["plain-file"];
    const status = t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout;
    for (const name of folders) expect(status).toContain(`change ${name} is not in the series`);
    for (const name of others) expect(status).toContain(`changes/${name}: not a change folder`);
    expect(status).toContain('"bad name" isn\'t a valid change name');
    const problems = JSON.parse(t.pb(["status", "--json"], { cwd: t.fork.path, code: 1 }).stdout).problems;
    expect(problems).toHaveLength(4);
    expect(tree(t.fork.path)).toEqual(before);
    expect(readdirSync(join(dir, "empty-only"))).toEqual([]);
    rmSync(join(dir, "bad name"), { recursive: true });
    t.fork.write("app.txt", "changed\n");
    const recording = tree(t.fork.path);
    for (const name of folders) {
      expect(t.pb(["record", name], { cwd: t.fork.path, code: 1 }).stderr).toContain(`change ${name} is not in the series`);
    }
    for (const name of others) {
      expect(t.pb(["record", name], { cwd: t.fork.path, code: 1 }).stderr).toContain(`changes/${name} is not a change folder`);
    }
    expect(tree(t.fork.path)).toEqual(recording);
  });

  const hookedCommit = (t: ForkCase, ...args: string[]) =>
    sh(["git", "commit", "-qm", "work", ...args], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "1", PATCHBOOK_INTENT: "Shout two." }, check: false });

  const strayShapes: [string, (dir: string) => void, string][] = [
    ["an ours-only folder", (dir) => {
      mkdirSync(join(dir, "ours-only/ours"), { recursive: true });
      writeFileSync(join(dir, "ours-only/ours/app.txt.pb"), "saved copy\n");
    }, "change ours-only is not in the series"],
  ];
  for (const [shape, make, message] of strayShapes) {
    forkTest(`build, skill install and a commit ignore ${shape} in changes while status reports it`, (t) => {
      const dir = join(t.fork.path, ".patchbook/changes");
      mkdirSync(dir, { recursive: true });
      make(dir);
      sh(["git", "add", "-A"], { cwd: t.fork.path });
      const built = t.pb(["build"], { cwd: t.fork.path });
      expect(built.stderr).not.toContain("nothing built");
      Object.assign(t.env, { PATCHBOOK_SKILL: "1" });
      const installed = t.pb(["skill", "install"], { cwd: t.fork.path });
      expect(installed.stdout).toContain(`wrote ${SKILL_FILE}`);
      expect(installed.stderr).not.toContain("problems");
      delete t.env["PATCHBOOK_SKILL"];
      sh(["git", "add", "-A"], { cwd: t.fork.path });
      const first = hookedCommit(t);
      expect(first.code).toBe(0);
      t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("three", "THREE"));
      const commit = hookedCommit(t, "-a");
      expect(commit.code).toBe(0);
      expect(commit.stderr).not.toContain("wasn't rebuilt");
      expect(commit.stderr).not.toContain("refusing");
      const status = t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout;
      expect(status).toContain(message);
      expect(status).toContain("1 invalid");
    });
  }

  forkTest("the hook refuses a .patchbook that is a link and says how to skip it once", (t) => {
    const outside = join(t.tmp, "outside");
    renameSync(join(t.fork.path, ".patchbook"), outside);
    symlinkSync(outside, join(t.fork.path, ".patchbook"));
    t.fork.write("app.txt", "hand edited\n");
    sh(["git", "add", "app.txt"], { cwd: t.fork.path });
    const refused = sh(["git", "commit", "-qm", "edit"], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "1" }, check: false });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toBe("patchbook: .patchbook is a link. patchbook reads and writes the patchbook through it, so replace the link with a copy of what it points to, or skip the hook once with PATCHBOOK_HOOK=0.\n");
    expect(sh(["git", "commit", "-qm", "edit"], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "0" }, check: false }).code).toBe(0);
  });

  forkTest("status and record refuse linked change entries without writing", (t) => {
    const dir = join(t.fork.path, ".patchbook/changes");
    mkdirSync(join(t.tmp, "outside"));
    writeFileSync(join(t.tmp, "outside-file"), "saved\n");
    t.fork.write("app.txt", "hand edited\n");
    for (const target of ["outside", "outside-file", "missing"]) {
      mkdirSync(dir, { recursive: true });
      symlinkSync(join(t.tmp, target), join(dir, "linked"));
      const before = tree(t.fork.path);
      for (const args of [["status"], ["status", "--json"], ["record", "linked"]]) {
        expect(t.pb(args, { cwd: t.fork.path, code: 1 }).stderr).toContain(".patchbook/changes/linked is a link");
      }
      expect(tree(t.fork.path)).toEqual(before);
      unlinkSync(join(dir, "linked"));
    }
    expect(read(join(t.tmp, "outside-file"))).toBe("saved\n");
    expect(readdirSync(join(t.tmp, "outside"))).toEqual([]);
  });

  forkTest("status reports unrecorded output edits and deletions until record", (t) => {
    t.fork.write("app.txt", "hand edited\n");
    t.fork.rm("docs/guide.md");
    const before = tree(t.fork.path);
    const status = t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout;
    expect(status).toContain("unrecorded app.txt:");
    expect(status).toContain("unrecorded docs/guide.md:");
    expect(status).toContain("patchbook record");
    expect(status).not.toContain("behind the patchbook");
    expect(status).toContain("2 unrecorded");
    const json = JSON.parse(t.pb(["status", "--json"], { cwd: t.fork.path, code: 1 }).stdout);
    expect(json.version).toBe(2);
    expect(json.problems.map((p: { problem: string; file: string }) => [p.problem, p.file])).toEqual([
      ["unrecorded", "app.txt"], ["unrecorded", "docs/guide.md"],
    ]);
    expect(tree(t.fork.path)).toEqual(before);
    expect(t.pb(["build"], { cwd: t.fork.path, code: 1 }).stderr).toContain("changed since the last build");
    t.pb(["record", "edit-and-delete", "--intent", "Keep the edit and deletion."], { cwd: t.fork.path });
    expect(JSON.parse(t.pb(["status", "--json"], { cwd: t.fork.path }).stdout).problems).toEqual([]);
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("app.txt")).toBe("hand edited\n");
    expect(existsSync(join(t.fork.path, "docs/guide.md"))).toBe(false);
  });

  forkTest("record refuses a name whose folder is not in the series", (t) => {
    const path = unlisted(t, "ghost");
    const before = readFileSync(path);
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    const out = t.pb(["record", "ghost", "--intent", "New intent."], { cwd: t.fork.path, code: 1 });
    expect(out.stderr).toContain("change ghost is not in the series");
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(existsSync(join(t.fork.path, ".patchbook/series")) ? read(join(t.fork.path, ".patchbook/series")) : "").not.toContain("ghost");
    expect(t.pb(["record", "--intent", "New intent."], { cwd: t.fork.path }).stdout).toContain("new-intent: New intent.");
  });

  forkTest("record refuses a name that is a plain file and says it is not a change folder", (t) => {
    const path = join(t.fork.path, ".patchbook/changes/ghost");
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "KEEP ME\n");
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    const out = t.pb(["record", "ghost", "--intent", "New intent."], { cwd: t.fork.path, code: 1 });
    expect(out.stderr).toContain(".patchbook/changes/ghost is not a change folder: move it out of .patchbook/changes");
    expect(out.stderr).not.toContain("add it to");
    expect(read(path)).toBe("KEEP ME\n");
  });

  for (const [what, folder] of [["no folder", null]] as const) {
    forkTest(`record into a name the series lists with ${what} keeps the name`, (t) => {
      if (folder) mkdirSync(join(t.fork.path, ".patchbook/changes/ghost", folder), { recursive: true });
      writeFileSync(join(t.fork.path, ".patchbook/series"), "ghost\n");
      t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
      expect(t.pb(["record", "ghost"], { cwd: t.fork.path }).stdout).toContain("ghost: Shout the second line.");
      expect(read(join(t.fork.path, ".patchbook/series"))).toBe("ghost\n");
      expect(existsSync(join(t.fork.path, ".patchbook/changes/ghost-2"))).toBe(false);
      expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    });
  }

  forkTest("record writes patchbook's intent for a model reply whose intent is not a string", (t) => {
    const intents = ["null"];
    for (const [i, intent] of intents.entries()) {
      t.fork.write(`extra${i}.txt`, "ours\n");
      writeFileSync(join(t.tmp, "bin/claude"), `#!/bin/sh\ncat > /dev/null\necho '{"change": "model-name", "intent": ${intent}}'\n`);
      const run = t.pb(["record"], { cwd: t.fork.path });
      expect(run.stdout).toContain(`intent   by patchbook for add-extra${i}-txt (claude didn't return a usable name and intent: claude's reply`);
    }
    expect(readdirSync(join(t.fork.path, ".patchbook/changes")).sort()).toEqual(intents.map((_, i) => `add-extra${i}-txt`));
    expect(read(join(t.fork.path, ".patchbook/series"))).not.toContain("model-name");
  });

  forkTest("record names a change from an intent around a folder that is not in the series", (t) => {
    const path = unlisted(t, "make-the-second-line");
    const before = readFileSync(path);
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    const out = t.pb(["record", "--intent", "Make the second line loud."], { cwd: t.fork.path });
    expect(out.stdout).toContain("make-the-second-line-2: Make the second line loud.");
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(read(join(t.fork.path, ".patchbook/changes/make-the-second-line-2/CHANGE.md"))).toContain("intent: Make the second line loud.");
    expect(read(join(t.fork.path, ".patchbook/series"))).toBe("make-the-second-line-2\n");
  });

  forkTest("commit with a blank intent asks the model", (t) => {
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    sh(["git", "commit", "-qam", "shout"], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "1", PATCHBOOK_INTENT: "  \n\t " } });
    expect(read(join(t.fork.path, ".patchbook/changes/shout/CHANGE.md"))).toContain("intent: Shout the second line.");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("three", "THREE"));
    const commit = sh(["git", "commit", "-qam", "again"], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "1" } });
    expect(commit.stderr).not.toContain("wasn't rebuilt");
    expect(sh(["git", "status", "--porcelain"], { cwd: t.fork.path }).stdout).toBe("");
  });

  forkTest("record keeps a multi-line intent as one line", (t) => {
    const intent = "Shout the second line.\nedits:\n- add ghost.txt";
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    t.pb(["record", "--intent", intent], { cwd: t.fork.path });
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.fork.write("extra.txt", "ours\n");
    t.pb(["record", "extra", "--intent", intent], { cwd: t.fork.path });
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    expect(read(join(t.fork.path, ".patchbook/changes/extra/CHANGE.md")).match(/^edits:$/gm)).toHaveLength(1);
  });

  const shoutOwnsAppWithEditPending = (t: ForkCase): void => {
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    t.pb(["record", "shout", "--intent", "Shout the second line."], { cwd: t.fork.path });
    sh(["git", "add", "-A"], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "0" } });
    sh(["git", "commit", "-qm", "shout"], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "0" } });
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("one", "ONE"));
  };
  const SHOUT_KEPT = "# shout\n\nintent: Shout the second line.\n\nedits:\n- file app.txt\n";
  const NOT_USED = "intent   not used: the edits went to shout\n";

  forkTest("record with an intent and no name says the intent was not used when the edits go to an owner", (t) => {
    shoutOwnsAppWithEditPending(t);
    const out = t.pb(["record", "--intent", "Make it louder still."], { cwd: t.fork.path });
    expect(out.stdout).toBe(`file     app.txt (in shout)\n${NOT_USED}${stale("shout")}`);
    expect(changeText(t, "shout")).toBe(SHOUT_KEPT);
    expect(changeNames(t)).toEqual(["shout"]);
    expect(read(join(t.fork.path, ".patchbook/series"))).toBe("shout\n");
    expect(existsSync(join(t.tmp, "prompt.txt"))).toBe(false);
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
  });

  forkTest("record with an intent and the name of an emptied change sets its intent", (t) => {
    t.fork.write("extra.txt", "ours\n");
    t.pb(["record", "ch", "--intent", "Add extra."], { cwd: t.fork.path });
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.rm("extra.txt");
    t.pb(["record", "ch"], { cwd: t.fork.path });
    expect(changeText(t, "ch")).toBe("# ch\n\nintent: Add extra.\n\nedits:\n");
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    t.pb(["record", "shout", "--intent", "Shout the second line."], { cwd: t.fork.path });
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("one", "ONE"));
    const out = t.pb(["record", "ch", "--intent", "Make it louder still."], { cwd: t.fork.path });
    expect(out.stdout).toBe(`file     app.txt (in shout)\n${stale("shout")}`);
    expect(changeText(t, "ch")).toBe("# ch\n\nintent: Make it louder still.\n\nedits:\n");
    expect(changeText(t, "shout")).toBe(SHOUT_KEPT);
  });

  forkTest("record skips a file that a hook leaves out and was put back", (t) => {
    writeFileSync(join(t.fork.path, ".patchbook/hooks.ts"), dedent(`
      export const finish = (out: Map<string, { data: Uint8Array; mode: number }>) => {
        out.delete("docs/guide.md");
      };
    `));
    t.pb(["build"], { cwd: t.fork.path });
    expect(existsSync(join(t.fork.path, "docs/guide.md"))).toBe(false);
    t.fork.write("docs/guide.md", "a guide\n");
    expect(t.pb(["record", "--intent", "Keep the guide."], { cwd: t.fork.path }).stdout)
      .toBe("skipped  docs/guide.md: a hook leaves it out of the build; change the hook to keep it\n");
    expect(existsSync(join(t.fork.path, ".patchbook/changes/keep-the-guide"))).toBe(false);
    expect(t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout).toContain("unrecorded docs/guide.md");
  });

  forkTest("record edits each of two outputs of one upstream file at its own path when both are edited", (t) => {
    mkdirSync(join(t.fork.path, ".patchbook/changes/twin"), { recursive: true });
    writeFileSync(join(t.fork.path, ".patchbook/changes/twin/CHANGE.md"), "# twin\n\nintent: Two guides.\n\nedits:\n- copy docs/guide.md -> docs/guide2.md\n");
    const series = join(t.fork.path, ".patchbook/series");
    writeFileSync(series, (existsSync(series) ? read(series) : "") + "twin\n");
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.write("docs/guide.md", "a guide!\n");
    t.fork.write("docs/guide2.md", "a second guide\n");
    expect(t.pb(["record", "--intent", "Shout."], { cwd: t.fork.path }).stdout).toBe("shout: Shout.\nfile     docs/guide.md\nfile     docs/guide2.md\n");
    expect(read(join(t.fork.path, ".patchbook/changes/shout/CHANGE.md"))).toContain("edits:\n- file docs/guide.md\n- file docs/guide2.md\n");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
    expect([t.fork.read("docs/guide.md"), t.fork.read("docs/guide2.md")]).toEqual(["a guide!\n", "a second guide\n"]);
  });

  forkTest("record that cannot write a later edit puts back the edits it wrote before", (t) => {
    if (process.getuid?.() === 0) return;
    t.fork.write("aa.txt", "A\n");
    t.pb(["record", "aa", "--intent", "Aa."], { cwd: t.fork.path });
    t.fork.write("bb.txt", "B\n");
    t.pb(["record", "bb", "--intent", "Bb."], { cwd: t.fork.path });
    t.fork.write("aa.txt", "A2\n");
    t.fork.write("bb.txt", "B2\n");
    const bb = join(t.fork.path, ".patchbook/changes/bb/ours/bb.txt.pb");
    chmodSync(bb, 0o444);
    try {
      const r = t.pb(["record"], { cwd: t.fork.path, code: 1 });
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("permission denied");
      expect(read(join(t.fork.path, ".patchbook/changes/aa/ours/aa.txt.pb"))).toBe("A\n");
    } finally {
      chmodSync(bb, 0o644);
    }
    expect(t.pb(["record"], { cwd: t.fork.path }).stdout).toBe("update   aa.txt (in aa)\nupdate   bb.txt (in bb)\nintent   aa: Shout the second line.\nintent   bb: Shout the second line.\n");
    expect(read(join(t.fork.path, ".patchbook/changes/aa/ours/aa.txt.pb"))).toBe("A2\n");
  });

  forkTest("commit records the staged edit and builds", (t) => {
    expect(read(join(t.fork.path, ".git/hooks/pre-commit"))).toContain("Installed by patchbook");
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    sh(["git", "commit", "-qam", "shout"], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "1" } });
    expect(sh(["git", "status", "--porcelain"], { cwd: t.fork.path }).stdout).toBe("");
    const files = words(sh(["git", "show", "--name-only", "--format=", "HEAD"], { cwd: t.fork.path }).stdout);
    expect(files).toContain("app.txt");
    expect(files).toContain(".patchbook/changes/shout/CHANGE.md");
    expect(files).toContain(".patchbook/build.lock");
    // A patchbook edit is built on commit too.
    const ours = join(t.fork.path, ".patchbook/changes/shout/ours/app.txt.pb");
    writeFileSync(ours, read(ours).replaceAll("TWO", "Two"));
    sh(["git", "commit", "-qam", "soften"], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "1" } });
    expect(t.fork.read("app.txt")).toContain("Two");
    expect(sh(["git", "status", "--porcelain"], { cwd: t.fork.path }).stdout).toBe("");
  });

  forkTest("build and commit keep an upstream file with paragraphs and no entries byte for byte", (t) => {
    const text = "---\ntitle: notes\n---\n# Notes\n\nfirst paragraph\nstill first  \n\n\n\n```sh\necho one\n\necho two\n```\n \t\ncrlf line\r\n\r\n\nlast line, no newline";
    writeFileSync(join(t.up.path, "docs/notes.md"), text);
    t.up.commit("notes");
    t.pb(["sync"], { cwd: t.fork.path });
    t.pb(["build"], { cwd: t.fork.path });
    expect(read(join(t.fork.path, "docs/notes.md"))).toBe(text);
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    sh(["git", "add", "-A"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "notes and shout"]);
    expect(sh(["git", "show", "HEAD:docs/notes.md"], { cwd: t.fork.path }).stdout).toBe(text);
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    expect(porcelain(t)).toBe("");
  });

  forkTest("commit reads each output file from the index where the working copy differs", (t) => {
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    sh(["git", "add", "app.txt"], { cwd: t.fork.path });
    const staged = t.fork.read("app.txt");
    t.fork.write("app.txt", staged.replaceAll("three", "THREE"));
    t.fork.write("docs/guide.md", "an unstaged guide\n");
    hookCommit(t, ["-m", "shout two"]);
    expect(committed(t).filter((p) => !p.startsWith(".patchbook/"))).toEqual(["app.txt"]);
    expect(sh(["git", "show", "HEAD:app.txt"], { cwd: t.fork.path }).stdout).toBe(staged);
    expect(read(join(t.fork.path, ".patchbook/changes/shout/ours/app.txt.pb"))).toBe(staged);
    expect(sh(["git", "show", "HEAD:docs/guide.md"], { cwd: t.fork.path }).stdout).toBe("a guide\n");
    expect(t.fork.read("app.txt")).toBe(staged.replaceAll("three", "THREE"));
    expect(t.fork.read("docs/guide.md")).toBe("an unstaged guide\n");
    expect(porcelain(t)).toBe(" M app.txt\n M docs/guide.md\n");
  });

  forkTest("commit stages output a finish hook rewrites in a buffer it reuses", (t) => {
    writeFileSync(join(t.fork.path, ".patchbook/hooks.ts"), dedent(`
      let mirror = new Uint8Array(0);
      export const finish = (out: Map<string, { data: Uint8Array; mode: number }>) => {
        const app = out.get("app.txt")!.data;
        if (mirror.length !== app.length) mirror = new Uint8Array(app.length);
        mirror.set(app);
        out.set("mirror.txt", { data: mirror, mode: 0o644 });
      };
    `));
    t.pb(["build"], { cwd: t.fork.path });
    t.fork.commit("mirror");
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    sh(["git", "add", "app.txt"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "shout two"]);
    expect(sh(["git", "show", "HEAD:mirror.txt"], { cwd: t.fork.path }).stdout).toBe(t.fork.read("app.txt"));
    expect(t.fork.read("mirror.txt")).toContain("TWO");
    expect(porcelain(t)).toBe("");
  });

  forkTest("commit in a SHA-256 fork records only the staged edit", (t) => {
    sh(["git", "init", "-q", "-b", "main", "--object-format=sha256", "up256"], { cwd: t.tmp });
    const up = new Repo(join(t.tmp, "up256"));
    up.write("app.txt", "one\ntwo\nthree\n");
    up.write("docs/guide.md", "a guide\n");
    up.commit("start");
    t.pb(["clone", up.path, "fork256"], { cwd: t.tmp });
    const fork = join(t.tmp, "fork256");
    expect(sh(["git", "rev-parse", "--show-object-format"], { cwd: fork }).stdout).toBe("sha256\n");
    writeFileSync(join(fork, "app.txt"), "one\nTWO\nthree\n");
    sh(["git", "add", "app.txt"], { cwd: fork });
    sh(["git", "commit", "-q", "-m", "shout two"], { cwd: fork, env: { ...t.env, PATCHBOOK_HOOK: "1" } });
    const names = words(sh(["git", "show", "--name-only", "--format=", "HEAD"], { cwd: fork }).stdout);
    expect(names.filter((p) => !p.startsWith(".patchbook/"))).toEqual(["app.txt"]);
    expect(read(join(fork, ".patchbook/changes/shout/ours/app.txt.pb"))).toBe("one\nTWO\nthree\n");
    expect(sh(["git", "status", "--porcelain"], { cwd: fork }).stdout).toBe("");
  });

  for (const [where, path] of [["inside the book tree", (t: ForkCase) => join(t.fork.path, ".scratch-wt")]] as const) {
    forkTest(`commit from a linked worktree ${where} with no patchbook goes through`, (t) => {
      const wt = path(t);
      sh(["git", "worktree", "add", "-q", "--detach", wt, "HEAD~1"], { cwd: t.fork.path });
      expect(existsSync(join(wt, ".patchbook"))).toBe(false);
      writeFileSync(join(wt, "scratch.txt"), "scratch\n");
      sh(["git", "add", "scratch.txt"], { cwd: wt });
      const commit = sh(["git", "commit", "-q", "-m", "scratch"], { cwd: wt, check: false, env: { ...t.env, PATCHBOOK_HOOK: "1" } });
      expect(commit.stderr).not.toContain("refusing");
      expect(commit.code).toBe(0);
      expect(words(sh(["git", "show", "--name-only", "--format=", "HEAD"], { cwd: wt }).stdout)).toEqual(["scratch.txt"]);
      expect(existsSync(join(t.tmp, "prompt.txt"))).toBe(false);
      expect(existsSync(join(t.fork.path, ".patchbook/changes/model-name"))).toBe(false);
    });
  }

  const mergeUpstream = (t: ForkCase, ...flags: string[]) => {
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("seven", "SEVEN"));
    t.up.commit("upstream shouts seven");
    sh(["git", "fetch", "-q", "upstream"], { cwd: t.fork.path });
    sh(["git", "merge", "-q", "--no-edit", ...flags, "upstream/main"], { cwd: t.fork.path });
  };

  forkTest("commit stops when upstream was merged in directly", (t) => {
    mergeUpstream(t);
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    sh(["git", "add", "app.txt"], { cwd: t.fork.path });
    const staged = tree(t.fork.path);
    const commit = hookCommit(t, ["-m", "shout"], false);
    expect(commit.code).not.toBe(0);
    expect(commit.stderr).toContain("upstream shouts seven");
    expect(commit.stderr).toContain("patchbook sync");
    expect(commit.stderr).toContain("PATCHBOOK_HOOK=0");
    expect(tree(t.fork.path)).toEqual(staged);
    expect(existsSync(join(t.tmp, "prompt.txt"))).toBe(false);
  });

  forkTest("build refuses when upstream was merged in directly", (t) => {
    mergeUpstream(t);
    const before = tree(t.fork.path);
    const build = t.pb(["build"], { cwd: t.fork.path, code: 1 });
    expect(build.stderr).toContain("upstream shouts seven");
    expect(build.stderr).toContain("patchbook sync");
    expect(tree(t.fork.path)).toEqual(before);
    const forced = t.pb(["build", "--force"], { cwd: t.fork.path, code: 1 });
    expect(forced.stderr).toContain("patchbook sync");
    expect(tree(t.fork.path)).toEqual(before);
  });

  forkTest("commit works again once sync has moved the pin past a merged upstream", (t) => {
    mergeUpstream(t);
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    sh(["git", "add", "app.txt"], { cwd: t.fork.path });
    expect(hookCommit(t, ["-m", "shout"], false).code).not.toBe(0);
    t.pb(["sync"], { cwd: t.fork.path });
    sh(["git", "add", ".patchbook/upstream.lock"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "shout"]);
    expect(committed(t)).toContain(".patchbook/changes/shout/CHANGE.md");
    expect(t.fork.read("app.txt")).toContain("TWO");
    expect(t.fork.read("app.txt")).toContain("SEVEN");
  });

  forkTest("commit and build still work after sync pins an older upstream commit", (t) => {
    const start = sh(["git", "rev-parse", "HEAD"], { cwd: t.up.path }).stdout.trim();
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("seven", "SEVEN"));
    t.up.commit("upstream shouts seven");
    t.pb(["sync"], { cwd: t.fork.path });
    t.pb(["build", "--force", "--commit"], { cwd: t.fork.path });
    t.pb(["sync", "upstream", start], { cwd: t.fork.path });
    t.pb(["build", "--force"], { cwd: t.fork.path });
    expect(t.fork.read("app.txt")).toContain("seven");
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    sh(["git", "add", "-A"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "shout"]);
    expect(committed(t)).toContain(".patchbook/changes/shout/CHANGE.md");
  });

  forkTest("partial commit records only the paths it names", (t) => {
    t.fork.write("staged.txt", "staged\n");
    sh(["git", "add", "staged.txt"], { cwd: t.fork.path });
    t.fork.write("notes.txt", "scratch\n");
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    hookCommit(t, ["-m", "only app.txt", "app.txt"]);
    const files = committed(t);
    expect(files).toContain("app.txt");
    expect(files).toContain(".patchbook/changes/shout/CHANGE.md");
    expect(files.filter((f) => f.includes("staged.txt") || f.includes("notes.txt"))).toEqual([]);
    expect(porcelain(t)).toBe("A  staged.txt\n?? notes.txt\n");
  });

  forkTest("commit refuses to build over unstaged edits", (t) => {
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    hookCommit(t, ["-am", "shout"]);
    const ours = join(t.fork.path, ".patchbook/changes/shout/ours/app.txt.pb");
    writeFileSync(ours, read(ours).replaceAll("TWO", "Two"));
    sh(["git", "add", ours], { cwd: t.fork.path });
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("three", "THREE"));
    const edited = t.fork.read("app.txt");
    t.fork.write("docs/guide.md", "a better guide\n");
    sh(["git", "add", "docs/guide.md"], { cwd: t.fork.path });
    const before = porcelain(t);
    const head = sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout;
    const commit = hookCommit(t, ["-m", "soften"], false);
    expect(commit.code).not.toBe(0);
    expect(commit.stderr).toContain("changes you haven't staged:\n  app.txt");
    expect(sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout).toBe(head);
    expect(t.fork.read("app.txt")).toBe(edited);
    expect(read(ours)).toContain("Two");
    expect(porcelain(t)).toBe(before);
  });

  forkTest("commit after record takes what was recorded", (t) => {
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    t.fork.write("new.txt", "hello\n");
    t.pb(["record", "loud", "--intent", "Shout the second line and add new.txt."], { cwd: t.fork.path });
    sh(["git", "add", ".patchbook"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "loud"]);
    expect(sh(["git", "show", "HEAD:app.txt"], { cwd: t.fork.path }).stdout).toContain("TWO");
    expect(sh(["git", "show", "HEAD:new.txt"], { cwd: t.fork.path }).stdout).toBe("hello\n");
    expect(read(join(t.fork.path, ".patchbook/changes/loud/CHANGE.md"))).toContain("- add new.txt");
    expect(porcelain(t)).toBe("");
  });

  forkTest("commit builds over a file git converts on checkout", (t) => {
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    hookCommit(t, ["-am", "shout"]);
    writeFileSync(join(t.fork.path, ".git/info/attributes"), "*.txt text eol=crlf\n");
    t.fork.rm("app.txt");
    sh(["git", "checkout", "--", "app.txt"], { cwd: t.fork.path });
    expect(t.fork.read("app.txt")).toContain("TWO\r\n");
    const ours = join(t.fork.path, ".patchbook/changes/shout/ours/app.txt.pb");
    writeFileSync(ours, read(ours).replaceAll("TWO", "Two"));
    sh(["git", "add", ours], { cwd: t.fork.path });
    hookCommit(t, ["-m", "soften"]);
    expect(sh(["git", "show", "HEAD:app.txt"], { cwd: t.fork.path }).stdout).toContain("Two");
  });

  const renameToIgnoredLocalCfg = (t: ForkCase) => {
    t.fork.write("extra.txt", "ours\n");
    sh(["git", "add", "extra.txt"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "extra"]);
    const change = join(t.fork.path, ".patchbook/changes/shout");
    writeFileSync(join(change, "CHANGE.md"), read(join(change, "CHANGE.md")).replaceAll("- add extra.txt", "- add local.cfg"));
    sh(["git", "mv", join(change, "ours/extra.txt.pb"), join(change, "ours/local.cfg.pb")], { cwd: t.fork.path });
    sh(["git", "add", ".patchbook"], { cwd: t.fork.path });
    writeFileSync(join(t.fork.path, ".git/info/exclude"), "local.cfg\n");
  };

  forkTest("commit keeps an ignored file the build would overwrite", (t) => {
    renameToIgnoredLocalCfg(t);
    t.fork.write("local.cfg", "mine\n");
    expect(hookCommit(t, ["-m", "rename"], false).code).toBe(0);
    expect(committed(t)).toContain("extra.txt");
    expect(t.fork.read("local.cfg")).toBe("mine\n");
    expect(porcelain(t)).toBe("");
  });

  forkTest("commit writes ignored output to disk and leaves it out", (t) => {
    renameToIgnoredLocalCfg(t);
    expect(hookCommit(t, ["-m", "rename"]).stderr).not.toContain("local.cfg");
    expect(t.fork.read("local.cfg")).toBe("ours\n");
    expect(sh(["git", "ls-files", "local.cfg"], { cwd: t.fork.path }).stdout).toBe("");
    expect(porcelain(t)).toBe("");
  });

  forkTest("commit stages a built path literally", (t) => {
    t.fork.write("a[1].txt", "one\n");
    sh(["git", "--literal-pathspecs", "add", "a[1].txt"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "add a[1].txt"]);
    const ours = join(t.fork.path, ".patchbook/changes/shout/ours/a[1].txt.pb");
    writeFileSync(ours, "ONE\n");
    sh(["git", "--literal-pathspecs", "add", ours], { cwd: t.fork.path });
    t.fork.write("a1.txt", "scratch\n");
    hookCommit(t, ["-m", "shout a[1].txt"]);
    expect(sh(["git", "show", "HEAD:a[1].txt"], { cwd: t.fork.path }).stdout).toBe("ONE\n");
    expect(committed(t)).not.toContain("a1.txt");
    expect(porcelain(t)).toBe("?? a1.txt\n");
  });

  const stageAnOlderBuild = (t: ForkCase) => {
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("two", "two v1"));
    t.up.commit("v1");
    syncAndBuild(t);
    sh(["git", "add", "-A"], { cwd: t.fork.path });
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("two v1", "two v2"));
    t.up.commit("v2");
    syncAndBuild(t);
    sh(["git", "add", ".patchbook"], { cwd: t.fork.path });
  };

  const stopsOnAnOlderBuild = (t: ForkCase, path: string) => {
    const head = sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout;
    const before = [porcelain(t), tree(t.fork.path)];
    const commit = hookCommit(t, ["-m", "take upstream"], false);
    expect(commit.code).not.toBe(0);
    expect(commit.stderr).toContain(`\n  ${path}\n`);
    expect(commit.stderr).toContain(`git --literal-pathspecs add -- ${path}`);
    expect(commit.stderr).toContain(`git --literal-pathspecs checkout -- ${path}`);
    expect(sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout).toBe(head);
    expect([porcelain(t), tree(t.fork.path)]).toEqual(before);
  };

  forkTest("commit stops on an older build left in the index and takes the newer once added", (t) => {
    stageAnOlderBuild(t);
    stopsOnAnOlderBuild(t, "app.txt");
    sh("git --literal-pathspecs add -- app.txt".split(" "), { cwd: t.fork.path });
    expect(hookCommit(t, ["-m", "take upstream"]).stderr).not.toContain("app.txt");
    expect(sh(["git", "show", "HEAD:app.txt"], { cwd: t.fork.path }).stdout).toContain("two v2");
    expect(t.fork.read("app.txt")).toContain("two v2");
    expect(porcelain(t)).toBe("");
  });

  const placeholderInOutput = (t: ForkCase) => {
    t.up.write("greet.txt", "Say hello in Cursor.\n");
    t.up.write("strings.md", "## greet\n\nhello\n");
    t.up.commit("add greet.txt and strings.md");
    syncAndBuild(t);
    const config = join(t.fork.path, ".patchbook/config.toml");
    writeFileSync(config, read(config) + dedent(`
      [placeholders.snippet]
      file = "strings.md"
      format = "sections"

      [[check]]
      name = "cursor"
      files = ["greet.txt"]
      pattern = '\\bCursor\\b'
    `));
    t.pb(["scaffold"], { cwd: t.fork.path });
    const entries = join(t.fork.path, ".patchbook/blocks/greet.txt.entries");
    const text = read(entries).replaceAll("rules: \nintent: \n", "rules: t3\nintent: Speak T3.\n");
    writeFileSync(entries, text.split("--- patched\n")[0]! + "--- patched\n{{snippet:greet}}\n");
    t.pb(["build"], { cwd: t.fork.path });
    sh(["git", "add", "-A"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "greet from strings.md"]);
    expect(t.fork.read("greet.txt")).toBe("hello\n");
    expect(porcelain(t)).toBe("");
  };

  forkTest("commit takes a placeholder file in the output that the build changed", (t) => {
    placeholderInOutput(t);
    t.up.write("strings.md", "## greet\n\nhowdy\n");
    t.up.commit("howdy");
    syncAndBuild(t);
    sh(["git", "add", ".patchbook"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "take upstream"]);
    expect(sh(["git", "show", "HEAD:strings.md"], { cwd: t.fork.path }).stdout).toContain("howdy");
    expect(sh(["git", "show", "HEAD:greet.txt"], { cwd: t.fork.path }).stdout).toBe("howdy\n");
    expect(porcelain(t)).toBe("");
  });

  forkTest("commit after sync leaves the sync report untracked", (t) => {
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("one", "ONE"));
    t.up.commit("move");
    t.pb(["sync"], { cwd: t.fork.path });
    hookCommit(t, ["-am", "Sync upstream"]);
    expect(committed(t)).toContain(".patchbook/upstream.lock");
    expect(committed(t)).not.toContain(".patchbook/last-sync.json");
    expect(sh(["git", "show", "HEAD:app.txt"], { cwd: t.fork.path }).stdout).toContain("ONE");
    expect(porcelain(t)).toBe("");
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    sh(["git", "add", "app.txt"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "shout"]);
    expect(committed(t)).toContain(".patchbook/changes/shout/CHANGE.md");
    expect(committed(t)).not.toContain(".patchbook/last-sync.json");
    expect(porcelain(t)).toBe("");
  });

  forkTest("commit keeps a staged new file deleted from the working tree", (t) => {
    t.fork.write("new.txt", "new\n");
    sh(["git", "add", "new.txt"], { cwd: t.fork.path });
    t.fork.rm("new.txt");
    hookCommit(t, ["-m", "add new.txt"]);
    expect(committed(t)).toContain("new.txt");
    expect(sh(["git", "show", "HEAD:new.txt"], { cwd: t.fork.path }).stdout).toBe("new\n");
  });

  forkTest("commit stages records the repo ignores", (t) => {
    writeFileSync(join(t.fork.path, ".git/info/exclude"), "*.pb\n");
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    sh(["git", "add", "app.txt"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "shout"]);
    expect(committed(t)).toContain(".patchbook/changes/shout/ours/app.txt.pb");
    expect(committed(t)).toContain(".patchbook/changes/shout/base/app.txt.pb");
  });

  forkTest("commit builds over an unstaged mode change", (t) => {
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("two", "two v1"));
    t.up.commit("v1");
    t.pb(["sync"], { cwd: t.fork.path });
    sh(["git", "add", ".patchbook"], { cwd: t.fork.path });
    chmodSync(join(t.fork.path, "app.txt"), 0o755);
    hookCommit(t, ["-m", "v1"]);
    expect(sh(["git", "show", "HEAD:app.txt"], { cwd: t.fork.path }).stdout).toContain("two v1");
    expect(headMode(t, "app.txt")).toBe("100644");
  });

  forkTest("commit stops on a file removed from the index but kept on disk", (t) => {
    sh(["git", "rm", "-q", "--cached", "app.txt"], { cwd: t.fork.path });
    const head = sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout;
    const commit = hookCommit(t, ["-m", "stop tracking app.txt"], false);
    expect(commit.code).not.toBe(0);
    expect(commit.stderr).toContain("`git rm --cached` keeps");
    expect(sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout).toBe(head);
    expect(existsSync(join(t.fork.path, ".patchbook/changes"))).toBe(false);
    t.pb(["build"], { cwd: t.fork.path });
    expect(t.fork.read("app.txt")).toContain("two");
    t.fork.rm("app.txt");
    expect(hookCommit(t, ["-m", "delete app.txt"]).stderr).toContain("delete   app.txt");
    t.pb(["build"], { cwd: t.fork.path });
    expect(porcelain(t)).toBe("");
  });

  const lastCommit = (t: ForkCase): string => sh(["git", "log", "-1", "--format=%s"], { cwd: t.fork.path }).stdout;

  forkTest("commit unadds a file a change added after git rm", (t) => {
    t.fork.write("extra.txt", "extra\n");
    sh(["git", "add", "extra.txt"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "add extra.txt"]);
    sh(["git", "rm", "-q", "extra.txt"], { cwd: t.fork.path });
    expect(hookCommit(t, ["-m", "drop extra.txt"]).stderr).toContain("unadd    extra.txt");
    expect(lastCommit(t)).toBe("drop extra.txt\n");
    expect(inHead(t, "extra.txt")).toBe("");
    expect(porcelain(t)).toBe("");
  });

  const recordedCopy = (t: ForkCase, path: string): string => join(t.fork.path, ".patchbook/changes/shout/ours", `${path}.pb`);
  const modeInHead = (t: ForkCase, path: string): string => sh(["git", "ls-tree", "HEAD", "--", path], { cwd: t.fork.path }).stdout.split(" ")[0]!;

  forkTest("commit records a regular file over a recorded symlink", (t) => {
    symlinkSync("app.txt", join(t.fork.path, "link"));
    sh(["git", "add", "link"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "link app.txt"]);
    expect(isSymlink(recordedCopy(t, "link"))).toBe(true);
    unlinkSync(join(t.fork.path, "link"));
    t.fork.write("link", "plain\n");
    sh(["git", "add", "link"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "link is a file"]);
    expect(modeInHead(t, "link")).toBe("100644");
    expect(isSymlink(join(t.fork.path, "link"))).toBe(false);
    expect(t.fork.read("link")).toBe("plain\n");
    expect(isSymlink(recordedCopy(t, "link"))).toBe(false);
    expect(read(recordedCopy(t, "link"))).toBe("plain\n");
    expect(porcelain(t)).toBe("");
    t.pb(["build"], { cwd: t.fork.path });
    expect(isSymlink(join(t.fork.path, "link"))).toBe(false);
    expect(t.fork.read("link")).toBe("plain\n");
  });

  const upstreamLink = (t: ForkCase): void => {
    symlinkSync("app.txt", join(t.up.path, "link"));
    t.up.commit("add a link");
    t.pb(["sync"], { cwd: t.fork.path });
    sh(["git", "add", "-A"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "take upstream"]);
    expect(readlinkSync(join(t.fork.path, "link"))).toBe("app.txt");
  };

  forkTest("commit refuses an upstream link replaced by a regular file", (t) => {
    upstreamLink(t);
    unlinkSync(join(t.fork.path, "link"));
    t.fork.write("link", "plain\n");
    sh(["git", "add", "link"], { cwd: t.fork.path });
    const before = { files: tree(t.fork.path), staged: porcelain(t) };
    const commit = hookCommit(t, ["-m", "link is a file"], false);
    expect(commit.code).not.toBe(0);
    expect(commit.stderr).toContain("link");
    expect(commit.stderr).toContain("can't record a link turned into a file yet");
    expect(commit.stderr).toContain("#133");
    expect(tree(t.fork.path)).toEqual(before.files);
    expect(porcelain(t)).toBe(before.staged);
    expect(lastCommit(t)).toBe("take upstream\n");
  });

  forkTest("record refuses an upstream link replaced by a regular file", (t) => {
    upstreamLink(t);
    unlinkSync(join(t.fork.path, "link"));
    t.fork.write("link", "plain\n");
    const before = tree(t.fork.path);
    const out = t.pb(["record", "--intent", "Make the link a file."], { cwd: t.fork.path, code: 1 });
    expect(out.stderr).toContain("link");
    expect(out.stderr).toContain("can't record a link turned into a file yet");
    expect(out.stderr).toContain("#133");
    expect(tree(t.fork.path)).toEqual(before);
  });

  forkTest("commit deletes an upstream file and folder after git rm", (t) => {
    expect(existsSync(join(t.fork.path, ".patchbook/build.lock"))).toBe(true);
    sh(["git", "rm", "-q", "-r", "app.txt", "docs"], { cwd: t.fork.path });
    const commit = hookCommit(t, ["-m", "drop app.txt and docs"]);
    expect(commit.stderr).toContain("delete   app.txt");
    expect(commit.stderr).toContain("delete   docs/guide.md");
    expect(lastCommit(t)).toBe("drop app.txt and docs\n");
    expect(inHead(t, "app.txt", "docs")).toBe("");
    t.pb(["build"], { cwd: t.fork.path });
    expect(porcelain(t)).toBe("");
  });

  forkTest("commit drops the file of a change retired after upstream deleted it", (t) => {
    shoutThenSync(t, () => t.up.rm("app.txt"));
    const pb = join(t.fork.path, ".patchbook");
    writeFileSync(join(pb, "series"), read(join(pb, "series")).replaceAll("shout\n", ""));
    rmSync(join(pb, "changes/shout"), { recursive: true });
    writeFileSync(join(pb, "retired.md"), read(join(pb, "retired.md")) + "\n- shout: upstream deleted app.txt\n");
    sh(["git", "add", "-A"], { cwd: t.fork.path });
    hookCommit(t, ["-m", "retire shout"]);
    expect(inHead(t, "app.txt")).toBe("");
    expect(porcelain(t)).toBe("");
    t.pb(["build"], { cwd: t.fork.path });
    expect(porcelain(t)).toBe("");
  });
});
