import { describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Case, Repo, TIMEOUT, permissionTest, sh } from "../helpers";
import { read, isSymlink, tree, lockPin, markerScript, setRemote, VendorCase, vendorTest } from "../e2e-fixtures.ts";

import { setOutputFolder, plantSentinel, extraAt, lockOf, statusOf, noJournal, sentinelOf } from "./vendor-shared.ts";

describe("VendorTest", () => {
  const linkBecomesFolder = (t: VendorCase): void => {
    t.missingScaffoldPatchBuild();
    symlinkSync("../real", join(t.up.path, "plugin/skills/d"));
    t.up.commit("d is a link");
    t.pb(["sync"], { cwd: t.repo.path });
    t.pb(["build"], { cwd: t.repo.path });
    expect(isSymlink(join(t.repo.path, "skills/d"))).toBe(true);
    t.repo.commit("built with the link");
    t.up.rm("plugin/skills/d");
    t.up.write("plugin/skills/d/f.md", "in a folder\n");
    t.up.commit("d is a folder");
    t.pb(["sync"], { cwd: t.repo.path });
    t.pb(["build", "--force"], { cwd: t.repo.path });
    expect(lstatSync(join(t.repo.path, "skills/d")).isDirectory()).toBe(true);
    expect(sh(["git", "ls-files", "-s", "skills/d"], { cwd: t.repo.path }).stdout).toContain("120000");
  };

  vendorTest("commit after a link in the output became a folder", (t) => {
    linkBecomesFolder(t);
    t.repo.write("NOTES.md", "notes\n");
    sh(["git", "add", "NOTES.md", ".patchbook"], { cwd: t.repo.path });
    const commit = sh(["git", "commit", "-qm", "notes"], { cwd: t.repo.path, check: false, env: { ...t.env, PATCHBOOK_HOOK: "1" } });
    expect(commit.stderr).not.toContain("EISDIR");
    expect(commit.code).toBe(0);
    expect(sh(["git", "show", "--stat", "--format=%s", "HEAD"], { cwd: t.repo.path }).stdout).toContain("NOTES.md");
    expect(t.repo.read("skills/d/f.md")).toBe("in a folder\n");
    expect(t.pb(["status"], { cwd: t.repo.path }).stdout).toContain("no problems");
  });

  const builtThenReplaced = (t: VendorCase, kind: "link" | "file", fill: (folder: string) => void): string => {
    t.missingScaffoldPatchBuild();
    t.repo.write(".gitignore", ".DS_Store\n");
    if (kind === "link") symlinkSync("../real", join(t.up.path, "plugin/skills/x"));
    else t.up.write("plugin/skills/x", "from upstream\n");
    t.up.commit("x");
    t.pb(["sync"], { cwd: t.repo.path });
    t.pb(["build"], { cwd: t.repo.path });
    t.repo.commit("built with x");
    const at = join(t.repo.path, "skills/x");
    unlinkSync(at);
    mkdirSync(at);
    fill(at);
    return at;
  };

  const restored = (t: VendorCase, kind: "link" | "file", at: string): void => {
    const out = t.pb(["build", "--force"], { cwd: t.repo.path });
    expect(out.stdout).toContain("built");
    expect(out.stderr).not.toContain("EISDIR");
    if (kind === "link") expect(readlinkSync(at)).toBe("../real");
    else expect(t.repo.read("skills/x")).toBe("from upstream\n");
  };

  for (const kind of ["link"] as const) {
    vendorTest(`build --force over an empty folder that replaced a ${kind}`, (t) => {
      const at = builtThenReplaced(t, kind, () => {});
      expect(t.pb(["build"], { cwd: t.repo.path, code: 1 }).stderr).toContain("  x\n");
      restored(t, kind, at);
    });
  }

  for (const kind of ["link"] as const) {
    vendorTest(`build --force refuses a folder of ignored files that replaced a ${kind}`, (t) => {
      const at = builtThenReplaced(t, kind, (folder) => writeFileSync(join(folder, ".DS_Store"), "kept\n"));
      const edited = "hand edit\n";
      t.repo.write("skills/hello/SKILL.md", edited);
      const out = t.pb(["build", "--force"], { cwd: t.repo.path, code: 1 });
      expect(out.stderr).toContain("x is a folder");
      expect(out.stderr).toContain("Nothing was changed");
      expect(out.stderr).not.toContain("EISDIR");
      expect(read(join(at, ".DS_Store"))).toBe("kept\n");
      expect(t.repo.read("skills/hello/SKILL.md")).toBe(edited);
    });
  }

  for (const [what, below, named] of [["a subfolder", "locked", "x/locked"]] as const) {
    permissionTest(`build --force refuses a folder with ${what} it cannot read`, () => {
      const t = new VendorCase();
      let locked = "";
      try {
        const at = builtThenReplaced(t, "link", (folder) => {
          locked = join(folder, below);
          mkdirSync(locked, { recursive: true });
          writeFileSync(join(locked, "x"), "kept\n");
          chmodSync(locked, 0o000);
        });
        const edited = "hand edit\n";
        t.repo.write("skills/hello/SKILL.md", edited);
        const out = t.pb(["build", "--force"], { cwd: t.repo.path, code: 1 });
        expect(out.stderr).toContain(`${named} is a folder that can't be read, so a build won't replace x.`);
        expect(out.stderr).toContain("Nothing was changed");
        expect(out.stderr).not.toContain("ENOTEMPTY");
        expect(lstatSync(at).isDirectory()).toBe(true);
        expect(t.repo.read("skills/hello/SKILL.md")).toBe(edited);
      } finally {
        if (locked) chmodSync(locked, 0o755);
        t.cleanup();
      }
    });
  }

  vendorTest("output folder cannot be under a link to the repo root", (t) => {
    t.missingScaffoldPatchBuild();
    symlinkSync(".", join(t.repo.path, "lnkroot"));
    setOutputFolder(t, "lnkroot/out");
    t.repo.commit("a link to the repo root");
    const before = tree(t.repo.path);
    for (const args of [["build", "--force"], ["build"], ["status"]]) {
      const out = t.pb(args, { cwd: t.repo.path, code: 1 });
      expect(out.stderr).toContain("is under lnkroot, which is a link");
      expect(tree(t.repo.path)).toEqual(before);
    }
  });

  test("init rejects an output folder under a link to the repo root spelled through a link above the repo", () => {
    const t = new VendorCase();
    try {
      symlinkSync(t.tmp, join(t.tmp, "via"));
      const repo = new Repo(join(t.tmp, "fresh"));
      repo.write("README.md", "mine\n");
      symlinkSync(".", join(repo.path, "lnkroot"));
      repo.commit("a link to the repo root");
      const out = t.pb(["init", "--upstream", t.up.path, "--output-to", join(t.tmp, "via/fresh/lnkroot/out")], { cwd: repo.path, code: 1 });
      expect(out.stderr).toContain("is under lnkroot, which is a link");
      expect(existsSync(join(repo.path, ".patchbook"))).toBe(false);
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);

  const readsAsDotPatchbook = [
    [".PATCHBOOK", ".PATCHBOOK"],
  ] as const;

  for (const [what, to] of readsAsDotPatchbook) {
    vendorTest(`output folder ${what} is a name Windows or a Mac reads as .patchbook and is rejected`, (t) => {
      t.missingScaffoldPatchBuild();
      setOutputFolder(t, to);
      const before = tree(t.repo.path);
      for (const args of [["build", "--force"], ["status"]]) {
        const out = t.pb(args, { cwd: t.repo.path, code: 1 });
        expect(out.stderr).toContain(`[output] to ${JSON.stringify(to).replace("\u200c", "\\u200c")} is inside .patchbook`);
        expect(tree(t.repo.path)).toEqual(before);
      }
    });
  }

  test("init and track reject names git reads as .git in both layouts", () => {
    const t = new Case();
    try {
      const up = new Repo(join(t.tmp, "upstream"));
      up.write("a.md", "a\n");
      up.commit("start");
      const more = new Repo(join(t.tmp, "more"));
      more.write("d/m.md", "m\n");
      more.commit("start");
      const folder = new Repo(join(t.tmp, "adapted"));
      folder.write("README.md", "mine\n");
      folder.commit("start");
      for (const to of [".git."]) {
        const out = t.pb(["init", "--upstream", up.path, "--output-to", to], { cwd: folder.path, code: 1 });
        expect(out.stderr).toContain("inside .git");
        expect(existsSync(join(folder.path, ".patchbook"))).toBe(false);
      }
      t.pb(["init", "--upstream", up.path, "--output-to", "out"], { cwd: folder.path });
      t.pb(["clone", up.path, "fork"], { cwd: t.tmp });
      for (const cwd of [folder.path, join(t.tmp, "fork")]) {
        const config = join(cwd, ".patchbook/config.toml");
        const before = { config: read(config), tree: tree(cwd) };
        for (const mount of [".git."]) {
          const tracked = t.pb(["track", "m", more.path, "--mount", mount], { cwd, code: 1 });
          expect(tracked.stderr).toContain("inside .git");
          expect(read(config)).toBe(before.config);
          expect(tree(cwd)).toEqual(before.tree);
        }
      }
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);

  test("init and track reject names Windows or a Mac reads as .patchbook", () => {
    const t = new Case();
    try {
      const up = new Repo(join(t.tmp, "upstream"));
      up.write("a.md", "a\n");
      up.commit("start");
      const more = new Repo(join(t.tmp, "more"));
      more.write("d/m.md", "m\n");
      more.commit("start");
      const folder = new Repo(join(t.tmp, "adapted"));
      folder.write("README.md", "mine\n");
      folder.commit("start");
      for (const to of [".PATCHBOOK"]) {
        const out = t.pb(["init", "--upstream", up.path, "--output-to", to], { cwd: folder.path, code: 1 });
        expect(out.stderr).toContain("inside .patchbook");
        expect(existsSync(join(folder.path, ".patchbook"))).toBe(false);
      }
      t.pb(["clone", up.path, "fork"], { cwd: t.tmp });
      const fork = join(t.tmp, "fork");
      const config = join(fork, ".patchbook/config.toml");
      const before = { config: read(config), tree: tree(fork) };
      for (const mount of [".PATCHBOOK"]) {
        const tracked = t.pb(["track", "m", more.path, "--mount", mount], { cwd: fork, code: 1 });
        expect(tracked.stderr).toContain("inside .patchbook");
        expect(read(config)).toBe(before.config);
        expect(tree(fork)).toEqual(before.tree);
      }
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);

  vendorTest("build never deletes through a link into the patchbook", (t) => {
    t.missingScaffoldPatchBuild();
    t.repo.write("skills/d/retired.md", "hand\n");
    t.repo.commit("a file under skills/d");
    rmSync(join(t.repo.path, "skills/d"), { recursive: true });
    symlinkSync("../.patchbook", join(t.repo.path, "skills/d"));
    t.repo.write(".gitignore", "/skills/d\n");
    const out = t.pb(["build", "--force"], { cwd: t.repo.path, code: 1 });
    expect(existsSync(join(t.repo.path, ".patchbook/retired.md"))).toBe(true);
    expect(out.stderr).toContain("is really inside .patchbook");
  });

  vendorTest("build never deletes a patchbook that links into the output", (t) => {
    t.missingScaffoldPatchBuild();
    renameSync(join(t.repo.path, ".patchbook"), join(t.repo.path, "skills/.pb"));
    symlinkSync("skills/.pb", join(t.repo.path, ".patchbook"));
    const out = t.pb(["build", "--force"], { cwd: t.repo.path, code: 1 });
    for (const f of ["config.toml", "series", "retired.md"]) {
      expect(existsSync(join(t.repo.path, "skills/.pb", f))).toBe(true);
    }
    expect(out.stderr).toContain(".patchbook is a link");
  });

  test("init rejects a vendored copy at the repo root", () => {
    const t = new VendorCase();
    try {
      const repo = new Repo(join(t.tmp, "fresh"));
      repo.write("README.md", "mine\n");
      repo.commit("start");
      const out = t.pb(["init", "--upstream", t.up.path, "--output-to", "out", "--vendor", "."], { cwd: repo.path, code: 1 });
      expect(out.stderr).toContain("overlaps the vendored copy, which is the repo root");
      expect(repo.read("README.md")).toBe("mine\n");
      expect(existsSync(join(repo.path, ".git"))).toBe(true);
      expect(existsSync(join(repo.path, ".patchbook"))).toBe(false);
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);

  vendorTest("a remote helper in a cloned config is refused for a store upstream", (t) => {
    const helperRan = markerScript(t, "git-remote-pbtest");
    setRemote(join(t.repo.path, ".patchbook/config.toml"), "pbtest::x");
    t.repo.commit("follow a remote helper");
    sh(["git", "clone", "-q", t.repo.path, "fresh"], { cwd: t.tmp });
    for (const command of ["check"]) {
      expect(t.pb([command], { cwd: join(t.tmp, "fresh"), code: 1 }).stderr).toContain("transport 'pbtest' not allowed");
    }
    expect(existsSync(helperRan)).toBe(false);
  });
  const unsafeVendors: [string, string, string][] = [
    ["the repo root", ".", "the repo root"],
    ["a sibling of the repo", "../sibling", "is outside the repo"],
    ["the git dir", ".git", "is inside .git"],
  ];

  for (const [what, vendor, why] of unsafeVendors) {
    if (what !== "the repo root") test(`init refuses a vendored copy at ${what} and writes nothing`, () => {
      const t = new VendorCase();
      try {
        plantSentinel(t);
        const repo = new Repo(join(t.tmp, "fresh"));
        repo.write("README.md", "mine\n");
        repo.commit("start");
        const before = tree(repo.path);
        const out = t.pb(["init", "--upstream", t.up.path, "--output-to", "out", "--vendor", vendor], { cwd: repo.path, code: 1 });
        expect(out.stderr).toContain(why);
        expect(out.stderr).not.toContain("EINVAL");
        expect(existsSync(join(repo.path, ".git"))).toBe(true);
        expect(repo.read("README.md")).toBe("mine\n");
        expect(existsSync(join(repo.path, ".patchbook"))).toBe(false);
        expect(tree(repo.path)).toEqual(before);
        expect(read(sentinelOf(t))).toBe("precious\n");
      } finally {
        t.cleanup();
      }
    }, TIMEOUT);

    if (what !== "the repo root") vendorTest(`track refuses a vendored copy at ${what} and writes nothing`, (t) => {
      plantSentinel(t);
      const extra = new Repo(join(t.tmp, "extra"));
      extra.write("a.md", "a\n");
      extra.commit("a");
      const config = join(t.repo.path, ".patchbook/config.toml");
      const configBefore = read(config);
      const before = tree(t.repo.path);
      const out = t.pb(["track", "extra", extra.path, "--vendor", vendor], { cwd: t.repo.path, code: 1 });
      expect(out.stderr).toContain(why);
      expect(out.stderr).not.toContain("EINVAL");
      expect(existsSync(join(t.repo.path, ".git"))).toBe(true);
      expect(t.repo.read("README.md")).toBe("mine\n");
      expect(read(config)).toBe(configBefore);
      expect(tree(t.repo.path)).toEqual(before);
      expect(read(sentinelOf(t))).toBe("precious\n");
    });

    if (what !== "the repo root") vendorTest(`a config that vendors at ${what} is refused before sync touches anything`, (t) => {
      plantSentinel(t);
      const extra = new Repo(join(t.tmp, "extra"));
      extra.write("a.md", "a\n");
      extra.commit("a");
      t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
      const config = join(t.repo.path, ".patchbook/config.toml");
      writeFileSync(config, read(config).replaceAll('vendor = "vendor/extra"', `vendor = ${JSON.stringify(vendor)}`));
      const before = tree(t.repo.path);
      const out = t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
      expect(out.stderr).toContain(why);
      expect(out.stderr).not.toContain("EINVAL");
      expect(existsSync(join(t.repo.path, ".git"))).toBe(true);
      expect(tree(t.repo.path)).toEqual(before);
      expect(read(sentinelOf(t))).toBe("precious\n");
    });

    vendorTest(`a sync journal that names ${what} is left for the user and nothing is deleted`, (t) => {
      plantSentinel(t);
      const extra = new Repo(join(t.tmp, "extra"));
      extra.write("a.md", "a\n");
      extra.commit("a");
      t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
      const pin = lockPin(t.repo.read(".patchbook/upstream.lock"), "extra");
      const journal = join(t.repo.path, ".patchbook/sync-extra");
      mkdirSync(join(journal, "old"), { recursive: true });
      writeFileSync(join(journal, "old/planted.txt"), "from the journal\n");
      const record = { from: `${pin.commit} ${pin.tree}`, to: "", rewrite: true, added: "", vendor, copy: false, made: "" };
      writeFileSync(join(journal, "pin"), JSON.stringify(record));
      const before = tree(t.repo.path);
      const out = t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
      expect(out.stderr).toContain(".patchbook/sync-extra holds a sync of extra");
      expect(out.stderr).toContain(why);
      expect(existsSync(join(t.repo.path, ".git"))).toBe(true);
      expect(tree(t.repo.path)).toEqual(before);
      expect(read(sentinelOf(t))).toBe("precious\n");
      expect(read(join(journal, "old/planted.txt"))).toBe("from the journal\n");
    });
  }

  vendorTest("a sync journal that names a folder the config does not vendor is left for the user and nothing is deleted", (t) => {
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "a\n");
    extra.commit("a");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
    const pin = lockPin(t.repo.read(".patchbook/upstream.lock"), "extra");
    t.repo.write("docs/a.md", "mine\n");
    t.repo.commit("my own notes");
    t.repo.write("docs/a.md", "edited since the commit\n");
    const journal = join(t.repo.path, ".patchbook/sync-extra");
    mkdirSync(join(journal, "old"), { recursive: true });
    writeFileSync(join(journal, "old/planted.txt"), "from the journal\n");
    const record = { from: `${pin.commit} ${pin.tree}`, to: "", rewrite: true, added: "", vendor: "docs", copy: false, made: "" };
    writeFileSync(join(journal, "pin"), JSON.stringify(record));
    const before = tree(t.repo.path);
    const out = t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
    expect(out.stderr).toContain(".patchbook/sync-extra holds a sync of extra");
    expect(out.stderr).toContain(JSON.stringify("docs"));
    expect(out.stderr).toContain("vendor/extra");
    expect(tree(t.repo.path)).toEqual(before);
    expect(t.repo.read("docs/a.md")).toBe("edited since the commit\n");
    expect(read(join(journal, "old/planted.txt"))).toBe("from the journal\n");
  });

  const plantJournal = (t: VendorCase, vendor: string, copy: boolean): string => {
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "a\n");
    extra.commit("a");
    t.pb(["track", "extra", extra.path, ...(vendor ? ["--vendor", vendor] : [])], { cwd: t.repo.path });
    const pin = lockPin(t.repo.read(".patchbook/upstream.lock"), "extra");
    const journal = join(t.repo.path, ".patchbook/sync-extra");
    mkdirSync(journal, { recursive: true });
    const record = { from: `${pin.commit} ${pin.tree}`, to: "", rewrite: true, added: "", vendor, copy, made: "" };
    writeFileSync(join(journal, "pin"), JSON.stringify(record));
    return journal;
  };

  vendorTest("a sync journal whose lock is a link out of the repo is left for the user and its target is not read", (t) => {
    const journal = plantJournal(t, "", false);
    const outside = join(t.tmp, "outside.txt");
    writeFileSync(outside, "a secret outside the repo\n");
    symlinkSync(outside, join(journal, "lock"));
    t.repo.write(".patchbook/upstream.lock", "");
    const before = tree(t.repo.path);
    const out = t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
    expect(t.repo.read(".patchbook/upstream.lock")).not.toContain("a secret");
    expect(tree(t.repo.path)).toEqual(before);
    expect(out.stderr).toContain(".patchbook/sync-extra holds a sync of extra");
    expect(out.stderr).toContain("its lock ");
  });

  vendorTest("a sync journal whose old/ holds a link out of the repo is left for the user and the link does not reach the vendored copy", (t) => {
    const journal = plantJournal(t, "vendor/extra", true);
    const outside = join(t.tmp, "outside");
    mkdirSync(outside);
    mkdirSync(join(journal, "old/deep"), { recursive: true });
    writeFileSync(join(journal, "old/a.md"), "a\n");
    symlinkSync(outside, join(journal, "old/deep/leak"));
    const before = tree(t.repo.path);
    const out = t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
    expect(existsSync(join(t.repo.path, "vendor/extra/deep"))).toBe(false);
    expect(readdirSync(outside)).toEqual([]);
    expect(tree(t.repo.path)).toEqual(before);
    expect(out.stderr).toContain(`its old/deep/leak is a link to "${outside}" that isn't upstream's, which leads outside the repo from vendor/extra/deep/leak`);
    expect(out.stderr).toContain("Put back what you need, then delete .patchbook/sync-extra.");
  });

  for (const [what, target] of [
    ["climbs out of the repo", "../../../outside"],
    ["climbs out through an in-repo link beside it", "sub/../outside"],
    ["goes out through a link the repo holds", "../../escape/x"],
    ["goes through a repo link to nothing", "../../dang"],
    ["goes through another of its links", "sub/escape"],
    ["points at another of its links", "sub"],
    ["goes through a repo link into the vendored copy", "../../door/sub/escape"],
    ["goes through a repo link to the folder above the copy", "../../up/extra/sub/escape"],
    ["goes through a repo link to the repo root", "../../top/vendor/extra/sub/escape"],
    ["goes into .patchbook, where recovery puts back saved links", "../../.patchbook/changes/x"],
    ["leads into .git", "../../.GIT/hooks"],
  ] as const) {
    vendorTest(`a sync journal whose old/ holds a relative link that ${what} is left for the user`, (t) => {
      const journal = plantJournal(t, "vendor/extra", true);
      mkdirSync(join(journal, "old"));
      writeFileSync(join(journal, "old/a.md"), "a\n");
      symlinkSync("../..", join(journal, "old/sub"));
      mkdirSync(join(t.tmp, "outside"));
      symlinkSync(join(t.tmp, "outside"), join(t.repo.path, "escape"));
      symlinkSync(join(t.tmp, "outside/missing"), join(t.repo.path, "dang"));
      symlinkSync("vendor/extra", join(t.repo.path, "door"));
      symlinkSync("vendor", join(t.repo.path, "up"));
      symlinkSync(".", join(t.repo.path, "top"));
      symlinkSync(target, join(journal, "old/leak"));
      const before = tree(t.repo.path);
      const out = t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
      expect(tree(t.repo.path)).toEqual(before);
      expect(out.stderr).toContain("its old/leak is a link to");
    });
  }

  vendorTest("a torn sync journal whose from is not the pin its own lock saved does not vouch for a link out of the repo", (t) => {
    const outside = join(t.tmp, "outside");
    mkdirSync(outside);
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "a\n");
    symlinkSync(outside, join(extra.path, "far"));
    extra.commit("v1");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
    const shipped = lockPin(t.repo.read(".patchbook/upstream.lock"), "extra");
    unlinkSync(join(extra.path, "far"));
    extra.commit("v2");
    t.pb(["sync", "extra"], { cwd: t.repo.path });
    const journal = join(t.repo.path, ".patchbook/sync-extra");
    mkdirSync(join(journal, "old"), { recursive: true });
    writeFileSync(join(journal, "lock"), t.repo.read(".patchbook/upstream.lock"));
    writeFileSync(join(t.repo.path, ".patchbook/upstream.lock"), "torn");
    writeFileSync(join(journal, "pin"), JSON.stringify({ from: `${shipped.commit} ${shipped.tree}`, to: "", rewrite: true, added: "", vendor: "vendor/extra", copy: true, made: "" }));
    writeFileSync(join(journal, "old/a.md"), "a\n");
    symlinkSync(outside, join(journal, "old/far"));
    const before = tree(t.repo.path);
    const out = t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
    expect(tree(t.repo.path)).toEqual(before);
    expect(out.stderr).toContain("its old/far is a link to");
  });


  vendorTest("a sync journal killed after it wrote the new pin is dropped, though its old/ holds upstream's link out of the repo", (t) => {
    const outside = join(t.tmp, "outside");
    mkdirSync(outside);
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "a\n");
    symlinkSync(outside, join(extra.path, "far"));
    extra.commit("v1");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
    const from = lockPin(t.repo.read(".patchbook/upstream.lock"), "extra");
    extra.write("a.md", "b\n");
    extra.commit("v2");
    t.pb(["sync", "extra"], { cwd: t.repo.path });
    const to = lockPin(t.repo.read(".patchbook/upstream.lock"), "extra");
    const journal = join(t.repo.path, ".patchbook/sync-extra");
    mkdirSync(join(journal, "old"), { recursive: true });
    writeFileSync(join(journal, "pin"), JSON.stringify({ from: `${from.commit} ${from.tree}`, to: `${to.commit} ${to.tree}`, rewrite: false, added: "", vendor: "vendor/extra", copy: true, made: "" }));
    writeFileSync(join(journal, "old/a.md"), "a\n");
    symlinkSync(outside, join(journal, "old/far"));
    t.pb(["sync", "extra"], { cwd: t.repo.path });
    expect(existsSync(journal)).toBe(false);
    expect(t.repo.read("vendor/extra/a.md")).toBe("b\n");
  });

  vendorTest("a sync recovers a journal whose old/ holds upstream's links, an out-of-repo one included, and an in-repo link of the user's", (t) => {
    const outside = join(t.tmp, "outside");
    mkdirSync(outside);
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "a\n");
    mkdirSync(join(extra.path, "docs"));
    symlinkSync("../a.md", join(extra.path, "docs/up"));
    symlinkSync(outside, join(extra.path, "far"));
    extra.commit("links");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
    expect(readlinkSync(join(t.repo.path, "vendor/extra/far"))).toBe(outside);
    const pin = lockPin(t.repo.read(".patchbook/upstream.lock"), "extra");
    const journal = join(t.repo.path, ".patchbook/sync-extra");
    mkdirSync(join(journal, "old/docs"), { recursive: true });
    writeFileSync(join(journal, "pin"), JSON.stringify({ from: `${pin.commit} ${pin.tree}`, to: "", rewrite: true, added: "", vendor: "vendor/extra", copy: true, made: "" }));
    writeFileSync(join(journal, "old/a.md"), "a\n");
    symlinkSync("../a.md", join(journal, "old/docs/up"));
    symlinkSync(outside, join(journal, "old/far"));
    symlinkSync("../../README.md", join(journal, "old/docs/mine"));
    const out = t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
    expect(out.stderr).not.toContain("stopped partway");
    expect(out.stderr).toContain("1 file that isn't upstream's: vendor/extra/docs/mine");
    expect(existsSync(journal)).toBe(false);
    expect(readlinkSync(join(t.repo.path, "vendor/extra/docs/up"))).toBe("../a.md");
    expect(readlinkSync(join(t.repo.path, "vendor/extra/far"))).toBe(outside);
    expect(readlinkSync(join(t.repo.path, "vendor/extra/docs/mine"))).toBe("../../README.md");
    expect(readdirSync(outside)).toEqual([]);
  });

  for (const [how, saved] of [
    ["before it wrote the new pin", null],
    ["while it wrote the new pin, with other upstreams pinned", "others"],
    ["while it wrote the first pin of the repo", ""],
  ] as const) {
    vendorTest(`a sync journal of an upstream with no pin yet, killed ${how}, recovers upstream's link out of the repo`, (t) => {
      const outside = join(t.tmp, "outside");
      mkdirSync(outside);
      const extra = new Repo(join(t.tmp, "extra"));
      extra.write("a.md", "a\n");
      symlinkSync(outside, join(extra.path, "far"));
      extra.commit("v1");
      t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
      const to = lockPin(t.repo.read(".patchbook/upstream.lock"), "extra");
      const lock = JSON.parse(t.repo.read(".patchbook/upstream.lock"));
      lock.upstreams = lock.upstreams.filter((p: { name: string }) => p.name !== "extra");
      writeFileSync(join(t.repo.path, ".patchbook/upstream.lock"), JSON.stringify(lock));
      const journal = join(t.repo.path, ".patchbook/sync-extra");
      mkdirSync(join(journal, "old"), { recursive: true });
      writeFileSync(join(journal, "pin"), JSON.stringify({ from: " ", to: `${to.commit} ${to.tree}`, rewrite: false, added: "", vendor: "vendor/extra", copy: true, made: "" }));
      writeFileSync(join(journal, "old/a.md"), "a\n");
      symlinkSync(outside, join(journal, "old/far"));
      rmSync(join(t.repo.path, "vendor/extra"), { recursive: true });
      if (saved !== null) {
        writeFileSync(join(journal, "lock"), saved && JSON.stringify(lock));
        writeFileSync(join(t.repo.path, ".patchbook/upstream.lock"), '{"version":1,"upst');
      }
      t.pb(["sync", "extra"], { cwd: t.repo.path });
      expect(existsSync(journal)).toBe(false);
      expect(readlinkSync(join(t.repo.path, "vendor/extra/far"))).toBe(outside);
      expect(readdirSync(outside)).toEqual([]);
    });
  }

  const nestedGits: [string, string, string, (repo: { path: string }) => void][] = [
    ["a repo of its own", "lib", "lib/.git", (repo) => {
      mkdirSync(join(repo.path, "lib"));
      sh(["git", "init", "-q", "-b", "main", join(repo.path, "lib")], { cwd: repo.path });
      writeFileSync(join(repo.path, "lib/wip.txt"), "uncommitted\n");
    }],
  ];

  for (const [what, vendor, found, make] of nestedGits) {
    test(`init refuses a vendor folder that is ${what} and writes nothing`, () => {
      const t = new VendorCase();
      try {
        const repo = new Repo(join(t.tmp, "fresh"));
        repo.write("README.md", "mine\n");
        repo.commit("start");
        make(repo);
        const before = tree(repo.path);
        const out = t.pb(["init", "--upstream", t.up.path, "--output-to", "out", "--vendor", vendor], { cwd: repo.path, code: 1 });
        expect(out.stderr).toContain(`holds ${found}`);
        expect(existsSync(join(repo.path, ".patchbook"))).toBe(false);
        expect(tree(repo.path)).toEqual(before);
      } finally {
        t.cleanup();
      }
    }, TIMEOUT);

    vendorTest(`track refuses a vendor folder that is ${what} and leaves it whole`, (t) => {
      make(t.repo);
      const extra = new Repo(join(t.tmp, "extra"));
      extra.write("a.md", "a\n");
      extra.commit("a");
      const config = join(t.repo.path, ".patchbook/config.toml");
      const configBefore = read(config);
      const before = tree(t.repo.path);
      const out = t.pb(["track", "extra", extra.path, "--vendor", vendor], { cwd: t.repo.path, code: 1 });
      expect(out.stderr).toContain(`holds ${found}`);
      expect(read(config)).toBe(configBefore);
      expect(tree(t.repo.path)).toEqual(before);
    });

    if (what !== "a linked worktree") vendorTest(`sync refuses a vendored copy that became ${what} and leaves it whole`, (t) => {
      const extra = new Repo(join(t.tmp, "extra"));
      extra.write("a.md", "a\n");
      extra.commit("a");
      t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
      extra.write("b.md", "b\n");
      extra.commit("b");
      mkdirSync(join(t.repo.path, "vendor/extra/inner"), { recursive: true });
      make({ path: join(t.repo.path, "vendor/extra/inner") });
      const before = tree(t.repo.path);
      const out = t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
      expect(out.stderr).toContain(`holds vendor/extra/inner/${found}`);
      expect(tree(t.repo.path)).toEqual(before);
    });
  }

  for (const committed of [false]) {
    vendorTest(`status and build refuse a vendored copy that holds a repo of its own ${committed ? "with" : "without"} a commit`, (t) => {
      const extra = new Repo(join(t.tmp, "extra"));
      extra.write("a.md", "a\n");
      extra.commit("a");
      t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
      const inner = new Repo(join(t.repo.path, "vendor/extra/inner"));
      inner.write("s.txt", "mine\n");
      if (committed) inner.commit("mine");
      const before = tree(t.repo.path);
      for (const command of ["status", "build"]) {
        const out = t.pb([command], { cwd: t.repo.path, code: 1 });
        expect(out.stderr).toBe(
          "patchbook: the vendored copy of extra (vendor/extra) holds vendor/extra/inner/.git, a git repo of its own. "
            + "Every sync replaces the copy and would delete it. Move it out of the folder, or change vendor for extra.\n",
        );
      }
      expect(tree(t.repo.path)).toEqual(before);
    });
  }

  vendorTest("a vendor folder that is a link to a repo is not searched for git", (t) => {
    const outside = new Repo(join(t.tmp, "outside"));
    outside.write("keep.txt", "precious\n");
    outside.commit("start");
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "a\n");
    extra.commit("a");
    symlinkSync(outside.path, join(t.repo.path, "lnk"));
    t.pb(["track", "extra", extra.path, "--vendor", "lnk"], { cwd: t.repo.path });
    expect(isSymlink(join(t.repo.path, "lnk"))).toBe(false);
    expect(read(join(outside.path, "keep.txt"))).toBe("precious\n");
    expect(existsSync(join(outside.path, ".git"))).toBe(true);
  });

  const userFiles: [string, string, (repo: Repo) => void][] = [
    ["a file of your own", "vendor/extra/new.md", (repo) => repo.write("vendor/extra/new.md", "my notes\n")],
    ["a file git ignores", "vendor/extra/.env", (repo) => {
      appendFileSync(join(repo.path, ".gitignore"), ".env\n");
      repo.write("vendor/extra/.env", "SECRET=1\n");
    }],
    ["a file at a path upstream has with other bytes", "vendor/extra/a.md", (repo) => repo.write("vendor/extra/a.md", "mine, not upstream's\n")],
  ];

  for (const [what, found, make] of userFiles) {
    vendorTest(`track refuses a vendor folder that holds ${what} and keeps it`, (t) => {
      const extra = extraAt(t);
      make(t.repo);
      const config = join(t.repo.path, ".patchbook/config.toml");
      const configBefore = read(config);
      const lock = lockOf(t);
      const status = statusOf(t);
      const before = tree(t.repo.path);
      const out = t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path, code: 1 });
      expect(out.stderr).toContain("upstream extra");
      expect(out.stderr).toContain("vendor/extra");
      expect(out.stderr).toContain(found);
      expect(out.stderr).toContain("Nothing was changed.");
      expect(read(config)).toBe(configBefore);
      expect(read(config)).not.toContain("extra");
      expect(lockOf(t)).toBe(lock);
      expect(tree(t.repo.path)).toEqual(before);
      noJournal(t);
      expect(statusOf(t)).toBe(status);
    });

    test(`init refuses a vendor folder that holds ${what} and writes nothing`, () => {
      const t = new VendorCase();
      try {
        const repo = new Repo(join(t.tmp, "fresh"));
        repo.write("README.md", "mine\n");
        repo.commit("start");
        const extra = extraAt(t);
        make(repo);
        const before = tree(repo.path);
        const out = t.pb(["init", "--upstream", extra.path, "--name", "extra", "--output-to", "out", "--vendor", "vendor/extra"], { cwd: repo.path, code: 1 });
        expect(out.stderr).toContain(found);
        expect(out.stderr).toContain("Nothing was changed.");
        expect(existsSync(join(repo.path, ".patchbook"))).toBe(false);
        expect(tree(repo.path)).toEqual(before);
      } finally {
        t.cleanup();
      }
    }, TIMEOUT);

    if (!what.endsWith("other bytes")) {
      vendorTest(`sync refuses to replace a vendored copy that holds ${what}`, (t) => {
        const extra = extraAt(t);
        t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
        extra.write("b.md", "b\n");
        extra.commit("b");
        make(t.repo);
        const lock = lockOf(t);
        const before = tree(t.repo.path);
        const out = t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
        expect(out.stderr).toContain("upstream extra");
        expect(out.stderr).toContain(found);
        expect(out.stderr).toContain("Nothing was changed.");
        expect(lockOf(t)).toBe(lock);
        expect(tree(t.repo.path)).toEqual(before);
        noJournal(t);
      });

      vendorTest(`sync ${what === "a file git ignores" ? "leaves" : "refuses to rewrite"} a vendored copy that holds ${what}`, (t) => {
        const extra = extraAt(t);
        t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
        make(t.repo);
        const lock = lockOf(t);
        const before = tree(t.repo.path);
        if (what === "a file git ignores") {
          expect(t.pb(["sync", "extra"], { cwd: t.repo.path }).stdout).toContain("Nothing to do.");
          expect(tree(t.repo.path)).toEqual(before);
          return;
        }
        const out = t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
        expect(out.stderr).toContain("upstream extra");
        expect(out.stderr).toContain(found);
        expect(out.stderr).toContain("Nothing was changed.");
        expect(lockOf(t)).toBe(lock);
        expect(tree(t.repo.path)).toEqual(before);
        noJournal(t);
      });
    }
  }
});
