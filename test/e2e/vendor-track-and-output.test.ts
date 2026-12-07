import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Case, Repo, TIMEOUT, crashCmd, dedent, sh, sourceOnlyDescribe } from "../helpers";
import { read, isSymlink, tree, checkedUpstream, withPin, VendorCase, vendorTest } from "../e2e-fixtures.ts";

import { setOutputFolder, plantSentinel, extraAt, lockOf, statusOf, noJournal } from "./vendor-shared.ts";

describe("VendorTest", () => {
  vendorTest("track refuses a vendor path that is a file of yours and keeps it", (t) => {
    const extra = extraAt(t);
    t.repo.write("vendor/extra", "my file\n");
    const config = join(t.repo.path, ".patchbook/config.toml");
    const configBefore = read(config);
    const before = tree(t.repo.path);
    const out = t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path, code: 1 });
    expect(out.stderr).toContain("upstream extra");
    expect(out.stderr).toContain("vendor/extra");
    expect(out.stderr).toContain("Nothing was changed.");
    expect(read(config)).toBe(configBefore);
    expect(tree(t.repo.path)).toEqual(before);
  });

  for (const [what, moves] of [["unchanged upstream", false]] as const) {
    vendorTest(`sync with a ${what} refuses a vendor path that is a file of yours and keeps it`, (t) => {
      const extra = extraAt(t);
      t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
      if (moves) {
        extra.write("b.md", "b\n");
        extra.commit("b");
      }
      rmSync(join(t.repo.path, "vendor/extra"), { recursive: true });
      t.repo.write("vendor/extra", "my file\n");
      const lock = lockOf(t);
      const before = tree(t.repo.path);
      const out = t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
      expect(out.stderr).toContain("upstream extra");
      expect(out.stderr).toContain("vendor/extra");
      expect(out.stderr).toContain("Nothing was changed.");
      expect(t.repo.read("vendor/extra")).toBe("my file\n");
      expect(lockOf(t)).toBe(lock);
      expect(tree(t.repo.path)).toEqual(before);
      noJournal(t);
    });
  }

  sourceOnlyDescribe("killed by a preload", () => {
    const killedSync = (t: VendorCase): Repo => {
      const extra = extraAt(t);
      t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
      extra.write("b.md", "b\n");
      extra.commit("b");
      const env = { ...t.env, CRASH_BEFORE_WRITE: "/.patchbook/sync-extra/lock" };
      sh([...crashCmd(), "sync", "extra"], { cwd: t.repo.path, env, check: false });
      expect(existsSync(join(t.repo.path, ".patchbook/sync-extra/old"))).toBe(true);
      return extra;
    };

    vendorTest("a sync after a killed sync refuses to delete a file added to the copy and keeps it", (t) => {
      killedSync(t);
      t.repo.write("vendor/extra/mine.md", "my notes\n");
      const before = tree(t.repo.path);
      const out = t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
      expect(out.stderr).toContain("vendor/extra/mine.md");
      expect(out.stderr).toContain("sync-extra");
      expect(t.repo.read("vendor/extra/mine.md")).toBe("my notes\n");
      expect(tree(t.repo.path)).toEqual(before);
      expect(existsSync(join(t.repo.path, ".patchbook/sync-extra/old"))).toBe(true);
    });

    vendorTest("a sync after a killed sync with nothing of yours in the copy still finishes", (t) => {
      killedSync(t);
      t.pb(["sync", "extra"], { cwd: t.repo.path });
      expect(t.repo.read("vendor/extra/b.md")).toBe("b\n");
      noJournal(t);
    });
  });

  vendorTest("track into a folder that holds exactly upstream's files still works", (t) => {
    const extra = extraAt(t);
    t.repo.write("vendor/extra/a.md", "a\n");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
    expect(t.repo.read("vendor/extra/a.md")).toBe("a\n");
    expect(statusOf(t)).not.toContain("differs from the pin");
  });

  vendorTest("sync of an untouched vendored copy still works", (t) => {
    const extra = extraAt(t);
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
    extra.write("b.md", "b\n");
    extra.commit("b");
    t.pb(["sync", "extra"], { cwd: t.repo.path });
    expect(t.repo.read("vendor/extra/b.md")).toBe("b\n");
    rmSync(join(t.repo.path, "vendor/extra/a.md"));
    t.pb(["sync", "extra"], { cwd: t.repo.path });
    expect(t.repo.read("vendor/extra/a.md")).toBe("a\n");
  });

  vendorTest("sync still rewrites an upstream path edited by hand", (t) => {
    const extra = extraAt(t);
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
    extra.write("b.md", "b\n");
    extra.commit("b");
    t.repo.write("vendor/extra/a.md", "edited by hand\n");
    t.pb(["sync", "extra"], { cwd: t.repo.path });
    expect(t.repo.read("vendor/extra/a.md")).toBe("a\n");
  });

  /** A commit on top of upstream's head whose tree also holds a blob at `path`, which `git add` refuses to stage for a `.git` and only `git mktree` can store. */
  const withBlobAt = (t: Case, up: Repo, path: string): void => {
    const git = (args: string[], input = ""): string => {
      const r = Bun.spawnSync(["git", ...args], { cwd: up.path, env: t.env, stdin: Buffer.from(input), stdout: "pipe" });
      return r.stdout.toString().trim();
    };
    const blob = git(["hash-object", "-w", "--stdin"], "a\n");
    const entry = (parts: string[]): string =>
      parts.length === 1 ? `100644 blob ${blob}\t${parts[0]}` : `040000 tree ${git(["mktree"], entry(parts.slice(1)) + "\n")}\t${parts[0]}`;
    const treeId = git(["mktree"], `${git(["ls-tree", "HEAD"])}\n${entry(path.split("/"))}\n`);
    git(["update-ref", "refs/heads/main", git(["commit-tree", treeId, "-p", "HEAD", "-m", `with ${path}`])]);
  };
  const upstreamWithDotGit = (t: Case, name: string, path = ".git"): Repo => {
    const up = new Repo(join(t.tmp, name));
    up.write("a.md", "a\n");
    up.commit("a");
    withBlobAt(t, up, path);
    return up;
  };

  vendorTest("an upstream that holds a .git is refused by track and sync before anything is written", (t) => {
    const other = extraAt(t);
    t.pb(["track", "other", other.path, "--vendor", "vendor/other"], { cwd: t.repo.path });
    const gentry = upstreamWithDotGit(t, "gentry");
    const refused = "upstream gentry holds .git";
    const config = join(t.repo.path, ".patchbook/config.toml");
    const kept = read(config);
    const out = t.pb(["track", "gentry", gentry.path, "--vendor", "vendor/gentry"], { cwd: t.repo.path, code: 1 });
    expect(out.stderr).toContain(refused);
    expect(out.stderr).toContain("vendor/gentry");
    expect(read(config)).toBe(kept);
    expect(readdirSync(join(t.repo.path, ".patchbook")).filter((n) => n.startsWith("sync-"))).toEqual([]);
    expect(existsSync(join(t.repo.path, "vendor/gentry/a.md"))).toBe(false);
    writeFileSync(config, `${kept}\n[[upstream]]\nname = "gentry"\nremote = ${JSON.stringify(gentry.path)}\nbranch = "main"\nmount = "gentry"\nvendor = "vendor/gentry"\n`);
    const before = tree(t.repo.path);
    const again = t.pb(["sync", "gentry"], { cwd: t.repo.path, code: 1 });
    expect(again.stderr).toContain(refused);
    expect(readdirSync(join(t.repo.path, ".patchbook")).filter((n) => n.startsWith("sync-"))).toEqual([]);
    expect(tree(t.repo.path)).toEqual(before);
    other.write("b.md", "b\n");
    other.commit("b");
    t.pb(["sync", "other"], { cwd: t.repo.path });
    expect(t.repo.read("vendor/other/b.md")).toBe("b\n");
  });

  vendorTest("check reports every upstream when one upstream's head is refused", (t) => {
    const extra = extraAt(t);
    t.pb(["track", "extra", extra.path, "--mount", "extra"], { cwd: t.repo.path });
    t.up.write("plugin/agents/new.md", "New.\n");
    t.up.commit("new agent");
    withBlobAt(t, extra, ".git/config");
    const refused = "upstream extra holds .git/config, which git reads as .git, so a build would put a git repo of its own in your tree.";
    const out = t.pb(["check"], { cwd: t.repo.path, code: 1 });
    expect(out.stderr).toContain(`patchbook: ${refused}`);
    expect(JSON.parse(out.stdout).moved).toBe(true);
    expect(checkedUpstream(out.stdout, "plugin")).toEqual({ name: "plugin", pinned: expect.any(String), head: expect.any(String), moved: true, files: ["added agents/new.md"] });
    expect(checkedUpstream(out.stdout, "extra")).toMatchObject({ moved: true, files: [], refused: `${refused} Nothing was changed.` });
  });

  describe("an upstream that is not vendored and holds a path git reads as .git", () => {
    const spellings = [".git/config"];

    const dotGitCase = (): { t: Case; repo: Repo; out: string; good: Repo } => {
      const t = new Case();
      const up = new Repo(join(t.tmp, "up"));
      up.write("README.md", "up\n");
      up.commit("start");
      const repo = new Repo(join(t.tmp, "mine"));
      repo.write("README.md", "mine\n");
      repo.commit("start");
      t.pb(["init", "--upstream", up.path, "--output-to", "out"], { cwd: repo.path });
      repo.commit("init");
      const good = new Repo(join(t.tmp, "good"));
      good.write("g.md", "g\n");
      good.commit("g");
      t.pb(["track", "good", good.path], { cwd: repo.path });
      t.pb(["build"], { cwd: repo.path });
      return { t, repo, out: join(repo.path, "out"), good };
    };

    for (const path of spellings) {
      const refused = (name: string): string => `upstream ${name} holds ${path}, which git reads as .git, so a build would put a git repo of its own in your tree. Nothing was changed.`;

      test(`every command that builds refuses a pin that holds ${path}`, () => {
        const { t, repo, out, good } = dotGitCase();
        try {
          withBlobAt(t, good, path);
          expect(t.pb(["check"], { cwd: repo.path, code: 1 }).stderr).toContain(refused("good"));
          expect(t.pb(["sync"], { cwd: repo.path, code: 1 }).stderr).toContain(refused("good"));
          const lockPath = join(repo.path, ".patchbook/upstream.lock");
          const head = sh(["git", "rev-parse", "HEAD", "HEAD^{tree}"], { cwd: good.path }).stdout.split("\n");
          writeFileSync(lockPath, withPin(read(lockPath), { name: "good", commit: head[0]!, tree: head[1]! }));
          const built = tree(out);
          const lock = read(lockPath);
          for (const args of [["build"], ["build", "--force"], ["status"], ["status", "--json"], ["scaffold"]]) {
            const r = t.pb(args, { cwd: repo.path, code: 1 });
            expect(r.stderr).toContain(refused("good"));
            expect(r.stderr).not.toMatch(/^\s+at /m);
          }
          sh(["git", "add", ".patchbook"], { cwd: repo.path });
          const hooked = sh(["git", "commit", "-q", "--allow-empty", "-m", "hook"], { cwd: repo.path, env: { ...t.env, PATCHBOOK_HOOK: "1" }, check: false });
          expect(hooked.code).not.toBe(0);
          expect(hooked.stderr).toContain(refused("good"));
          expect(existsSync(join(out, "good", path.split("/")[0]!))).toBe(false);
          expect(tree(out)).toEqual(built);
          expect(read(lockPath)).toBe(lock);
        } finally {
          t.cleanup();
        }
      }, TIMEOUT);
    }
  });

  const exportCase = (path: string | null): { t: Case; repo: Repo } => {
    const t = new Case();
    const base = new Repo(join(t.tmp, "base"));
    base.write("README.md", "base\n");
    base.commit("start");
    const repo = new Repo(join(t.tmp, "mine"));
    repo.write("README.md", "mine\n");
    repo.commit("start");
    t.pb(["init", "--upstream", base.path, "--output-to", "out"], { cwd: repo.path });
    repo.commit("init");
    const evil = new Repo(join(t.tmp, "evil"));
    evil.write("a.md", "a\n");
    evil.commit("a");
    t.pb(["track", "evil", evil.path], { cwd: repo.path });
    if (path !== null) {
      withBlobAt(t, evil, path);
      t.pb(["check"], { cwd: repo.path, code: null });
      const [commit, treeId] = sh(["git", "rev-parse", "HEAD", "HEAD^{tree}"], { cwd: evil.path }).stdout.split("\n");
      const lock = join(repo.path, ".patchbook/upstream.lock");
      writeFileSync(lock, withPin(read(lock), { name: "evil", commit: commit!, tree: treeId! }));
    }
    return { t, repo };
  };

  describe("an upstream tree path with a part of .., . or nothing", () => {
    const refusedPath = (path: string, part: string, name = "evil"): string =>
      `upstream ${name} holds ${path}, which has a part named ${JSON.stringify(part)}, so a write could land outside the folder it belongs in. Nothing was changed.`;
    const climbs: [string, string][] = [["../escape.txt", ".."]];

    const outside = (t: Case): string => join(t.tmp, "escape.txt");

    for (const [path, part] of climbs) {
      test(`export refuses an upstream that holds ${path} and writes nothing outside`, () => {
        const { t, repo } = exportCase(path);
        try {
          repo.write("d1/d2/d3/escape.txt", "mine\n");
          repo.write("d1/d2/d3/x.txt", "mine\n");
          const before = tree(repo.path);
          const dest = join(repo.path, "d1/d2/d3/exp");
          const out = t.pb(["upstream", "evil", "--export", dest], { cwd: repo.path, code: 1 });
          expect(out.stderr).toContain(refusedPath(path, part));
          expect(out.stdout).toBe("");
          expect(existsSync(dest)).toBe(false);
          expect(tree(repo.path)).toEqual(before);
          expect(existsSync(outside(t))).toBe(false);
        } finally {
          t.cleanup();
        }
      }, TIMEOUT);

      test(`track refuses an upstream that holds ${path} before it pins`, () => {
        const { t, repo } = exportCase(null);
        try {
          const bad = new Repo(join(t.tmp, "bad"));
          bad.write("a.md", "a\n");
          bad.commit("a");
          withBlobAt(t, bad, path);
          const before = tree(repo.path);
          const out = t.pb(["track", "evil2", bad.path], { cwd: repo.path, code: 1 });
          expect(out.stderr).toContain(refusedPath(path, part, "evil2"));
          expect(tree(repo.path)).toEqual(before);
          expect(existsSync(outside(t))).toBe(false);
        } finally {
          t.cleanup();
        }
      }, TIMEOUT);
    }

    const [path, part] = ["../escape.txt", ".."] as const;

    test("build refuses a pin that holds a path climbing out of its mount", () => {
      const { t, repo } = exportCase(path);
      try {
        const before = tree(repo.path);
        const out = t.pb(["build"], { cwd: repo.path, code: 1 });
        expect(out.stderr).toContain(refusedPath(path, part));
        expect(tree(repo.path)).toEqual(before);
        expect(existsSync(join(repo.path, "out/escape.txt"))).toBe(false);
      } finally {
        t.cleanup();
      }
    }, TIMEOUT);

    test("the hook refuses a commit while the pin holds a path climbing out of its mount", () => {
      const { t, repo } = exportCase(path);
      try {
        sh(["git", "add", ".patchbook"], { cwd: repo.path });
        const hooked = sh(["git", "commit", "-q", "--allow-empty", "-m", "hook"], { cwd: repo.path, env: { ...t.env, PATCHBOOK_HOOK: "1" }, check: false });
        expect(hooked.code).not.toBe(0);
        expect(hooked.stderr).toContain(refusedPath(path, part));
        expect(existsSync(join(repo.path, "out/escape.txt"))).toBe(false);
      } finally {
        t.cleanup();
      }
    }, TIMEOUT);

    test("check and sync refuse a new commit that holds a path climbing out of its mount", () => {
      const { t, repo } = exportCase(null);
      try {
        const evil = new Repo(join(t.tmp, "evil"));
        withBlobAt(t, evil, path);
        const lock = read(join(repo.path, ".patchbook/upstream.lock"));
        const before = tree(repo.path);
        expect(t.pb(["check"], { cwd: repo.path, code: 1 }).stderr).toContain(refusedPath(path, part));
        expect(t.pb(["sync", "evil"], { cwd: repo.path, code: 1 }).stderr).toContain(refusedPath(path, part));
        expect(read(join(repo.path, ".patchbook/upstream.lock"))).toBe(lock);
        expect(tree(repo.path)).toEqual(before);
        expect(existsSync(join(repo.path, "out/escape.txt"))).toBe(false);
      } finally {
        t.cleanup();
      }
    }, TIMEOUT);

    test("a fork init refuses a merge base that holds a climbing path and writes nothing", () => {
      const t = new Case();
      try {
        const up = new Repo(join(t.tmp, "upstream"));
        up.write("a.md", "a\n");
        up.commit("a");
        withBlobAt(t, up, path);
        const mine = new Repo(join(t.tmp, "mine"));
        mine.write("README.md", "mine\n");
        mine.commit("mine");
        sh(["git", "fetch", "-q", up.path, "main"], { cwd: mine.path });
        const bad = sh(["git", "rev-parse", "FETCH_HEAD"], { cwd: mine.path }).stdout.trim();
        const onBad = sh(["git", "commit-tree", "HEAD^{tree}", "-p", bad, "-m", "mine on upstream"], { cwd: mine.path }).stdout.trim();
        sh(["git", "update-ref", "refs/heads/main", onBad], { cwd: mine.path });
        const before = tree(mine.path);
        const out = t.pb(["init", "--upstream", up.path], { cwd: mine.path, code: 1 });
        expect(out.stderr).toContain(refusedPath(path, part, "upstream"));
        expect(existsSync(join(mine.path, ".patchbook"))).toBe(false);
        expect(tree(mine.path)).toEqual(before);
        expect(sh(["git", "remote"], { cwd: mine.path }).stdout).not.toContain("upstream");
      } finally {
        t.cleanup();
      }
    }, TIMEOUT);

    test("an upstream with dots in its names still tracks, builds and exports", () => {
      const { t, repo } = exportCase(null);
      try {
        const dots = new Repo(join(t.tmp, "dots"));
        for (const p of ["..a/b.md", ".hidden/x.md", "a..b", "...", "dir/.../y.md"]) dots.write(p, "d\n");
        dots.commit("dots");
        t.pb(["track", "dots", dots.path], { cwd: repo.path });
        t.pb(["build"], { cwd: repo.path });
        expect(repo.read("out/dots/..a/b.md")).toBe("d\n");
        expect(repo.read("out/dots/dir/.../y.md")).toBe("d\n");
        t.pb(["upstream", "dots", "--export", join(repo.path, "exp")], { cwd: repo.path });
        expect(repo.read("exp/.hidden/x.md")).toBe("d\n");
        expect(repo.read("exp/a..b")).toBe("d\n");
      } finally {
        t.cleanup();
      }
    }, TIMEOUT);
  });

  describe("upstream --export", () => {
    for (const path of [".git/config"]) {
      test(`export refuses an upstream that holds ${path} and writes nothing`, () => {
        const { t, repo } = exportCase(path);
        try {
          const dest = join(repo.path, "exp");
          const before = tree(repo.path);
          const config = repo.read(".git/config");
          const out = t.pb(["upstream", "evil", "--export", dest], { cwd: repo.path, code: 1 });
          expect(out.stderr).toContain(`upstream evil holds ${path}, which git reads as .git, so it can't be exported into ${join(realpathSync(repo.path), "exp")}. Nothing was changed.`);
          expect(out.stdout).toBe("");
          expect(existsSync(dest)).toBe(false);
          expect(tree(repo.path)).toEqual(before);
          expect(repo.read(".git/config")).toBe(config);
        } finally {
          t.cleanup();
        }
      }, TIMEOUT);
    }

    test("export refuses a folder that is not empty and writes nothing", () => {
      const { t, repo } = exportCase(null);
      try {
        const dest = join(repo.path, "exp");
        repo.write("exp/a.md", "mine, not upstream's\n");
        repo.write("exp/other.txt", "other\n");
        const before = tree(repo.path);
        const out = t.pb(["upstream", "evil", "--export", dest], { cwd: repo.path, code: 1 });
        expect(out.stderr).toContain(`can't export upstream evil into ${realpathSync(dest)}, which already exists and isn't empty. Name a new or empty folder. Nothing was changed.`);
        expect(out.stdout).toBe("");
        expect(tree(repo.path)).toEqual(before);
        expect(repo.read("exp/a.md")).toBe("mine, not upstream's\n");
      } finally {
        t.cleanup();
      }
    }, TIMEOUT);
  });

  test("init refuses an upstream that holds a .git and leaves no patchbook", () => {
    const t = new Case();
    try {
      const evil = upstreamWithDotGit(t, "evil");
      const repo = new Repo(join(t.tmp, "mine"));
      repo.write("README.md", "mine\n");
      repo.commit("start");
      const before = tree(repo.path);
      const out = t.pb(["init", "--upstream", evil.path, "--output-to", "out"], { cwd: repo.path, code: 1 });
      expect(out.stderr).toContain("upstream evil holds .git, which git reads as .git");
      expect(tree(repo.path)).toEqual(before);
      expect(existsSync(join(repo.path, ".patchbook"))).toBe(false);
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);

  const brokenLinks: [string, string, (t: Case, repo: Repo) => string][] = [
    ["out of the repo", "lnk/copy", (t, repo) => (symlinkSync(join(t.tmp, "gone/missing/deep"), join(repo.path, "lnk")), "lnk")],
  ];

  for (const [what, vendor, link] of brokenLinks) {
    test(`init refuses a vendor folder behind a broken link ${what} and writes nothing`, () => {
      const t = new VendorCase();
      try {
        const repo = new Repo(join(t.tmp, "fresh"));
        repo.write("README.md", "mine\n");
        repo.commit("start");
        const name = link(t, repo);
        const before = tree(repo.path);
        const out = t.pb(["init", "--upstream", t.up.path, "--output-to", "out", "--vendor", vendor], { cwd: repo.path, code: 1 });
        expect(out.stderr).toContain(`is under ${name}, which is a link to nothing`);
        expect(out.stderr).not.toContain("ENOENT");
        expect(existsSync(join(repo.path, ".patchbook"))).toBe(false);
        expect(tree(repo.path)).toEqual(before);
        expect(existsSync(join(t.tmp, "gone"))).toBe(false);
      } finally {
        t.cleanup();
      }
    }, TIMEOUT);
  }

  vendorTest("a config that vendors behind a broken link is refused before sync touches anything", (t) => {
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "a\n");
    extra.commit("a");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.repo.path });
    symlinkSync(join(t.tmp, "gone/missing"), join(t.repo.path, "lnk"));
    const config = join(t.repo.path, ".patchbook/config.toml");
    writeFileSync(config, read(config).replaceAll('vendor = "vendor/extra"', 'vendor = "lnk/copy"'));
    const before = tree(t.repo.path);
    const out = t.pb(["sync", "extra"], { cwd: t.repo.path, code: 1 });
    expect(out.stderr).toContain("is under lnk, which is a link to nothing");
    expect(tree(t.repo.path)).toEqual(before);
    expect(existsSync(join(t.tmp, "gone"))).toBe(false);
  });

  vendorTest("track refuses a vendored copy behind a link out of the repo", (t) => {
    plantSentinel(t);
    symlinkSync(join(t.tmp, "sibling"), join(t.repo.path, "out"));
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "a\n");
    extra.commit("a");
    const before = read(join(t.repo.path, ".patchbook/config.toml"));
    const out = t.pb(["track", "extra", extra.path, "--vendor", "out/copy"], { cwd: t.repo.path, code: 1 });
    expect(out.stderr).toContain("is outside the repo");
    expect(read(join(t.repo.path, ".patchbook/config.toml"))).toBe(before);
    expect(readdirSync(join(t.tmp, "sibling"))).toEqual(["keep.txt"]);
  });

  vendorTest("track refuses a vendored copy behind a link to the patchbook", (t) => {
    symlinkSync(".patchbook", join(t.repo.path, "alias"));
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "a\n");
    extra.commit("a");
    const before = tree(t.repo.path);
    const out = t.pb(["track", "extra", extra.path, "--vendor", "alias/copy"], { cwd: t.repo.path, code: 1 });
    expect(out.stderr).toContain("is inside .patchbook");
    expect(tree(t.repo.path)).toEqual(before);
  });

  vendorTest("build never changes the git dir of a linked worktree", (t) => {
    t.missingScaffoldPatchBuild();
    t.repo.write("skills/zz/config", "stale\n");
    t.repo.commit("a file under skills/zz");
    const worktree = join(t.tmp, "wt");
    sh(["git", "worktree", "add", "-q", worktree, "-b", "wt"], { cwd: t.repo.path });
    rmSync(join(worktree, "skills/zz"), { recursive: true });
    symlinkSync(join(t.repo.path, ".git"), join(worktree, "skills/zz"));
    writeFileSync(join(worktree, ".gitignore"), "/skills/zz\n");
    const config = t.repo.read(".git/config");
    const out = t.pb(["build", "--force"], { cwd: worktree, code: 1 });
    expect(out.stderr).toContain("is really inside .git");
    expect(t.repo.read(".git/config")).toBe(config);
    expect(isSymlink(join(worktree, "skills/zz"))).toBe(true);
  });

  for (const [how, ignored] of [["an ignored", true]] as const) {
    for (const [where, file, target] of [["the repo root", "README.md", ".."]] as const) {
      vendorTest(`build never deletes through ${how} link to ${where}`, (t) => {
        t.missingScaffoldPatchBuild();
        t.repo.write("notes/x.md", "keep\n");
        t.repo.write(`skills/zz/${file}`, "stale\n");
        t.repo.commit("a file under skills/zz");
        rmSync(join(t.repo.path, "skills/zz"), { recursive: true });
        symlinkSync(target, join(t.repo.path, "skills/zz"));
        if (ignored) t.repo.write(".gitignore", "/skills/zz\n");
        const before = tree(t.repo.path);
        const out = t.pb(["build", "--force"], { cwd: t.repo.path, code: 1 });
        expect(out.stderr).toContain("really goes to");
        expect(out.stderr).toContain("outside the output folder");
        expect(tree(t.repo.path)).toEqual(before);
      });
    }
  }

  vendorTest("commit in a refused state records nothing", (t) => {
    t.missingScaffoldPatchBuild();
    t.repo.write("skills/d/retired.md", "hand\n");
    t.repo.commit("a file under skills/d");
    rmSync(join(t.repo.path, "skills/d"), { recursive: true });
    symlinkSync("../.patchbook", join(t.repo.path, "skills/d"));
    t.repo.write(".gitignore", "/skills/d\n");
    t.repo.write("skills/hello/SKILL.md", t.repo.read("skills/hello/SKILL.md").replaceAll("Then wave.", "Then bow."));
    const before = tree(t.repo.path);
    const commit = sh(["git", "commit", "-q", "--allow-empty", "-m", "edit"], { cwd: t.repo.path, check: false, env: { ...t.env, PATCHBOOK_HOOK: "1" } });
    expect(commit.code).not.toBe(0);
    expect(commit.stderr).toContain("is really inside .patchbook");
    expect(commit.stderr).not.toContain("fatal");
    expect(tree(t.repo.path)).toEqual(before);
  });

  vendorTest("commit never writes the build through an output folder linked outside the repo", (t) => {
    t.missingScaffoldPatchBuild();
    t.repo.commit("built");
    const built = t.repo.read("skills/hello/SKILL.md");
    t.repo.write(".patchbook/snippets.md", "## greet\n\nSay hi in T3.\n");
    t.repo.write("skills/hello/SKILL.md", built.replace("Say hello in T3.", "Say hi in T3."));
    sh(["git", "add", "-A"], { cwd: t.repo.path });
    const outside = join(t.tmp, "outside-hello");
    renameSync(join(t.repo.path, "skills/hello"), outside);
    writeFileSync(join(outside, "SKILL.md"), built);
    symlinkSync(outside, join(t.repo.path, "skills/hello"));
    const head = sh(["git", "rev-parse", "HEAD"], { cwd: t.repo.path }).stdout;
    const commit = sh(["git", "commit", "-q", "-m", "say hi"], { cwd: t.repo.path, check: false, env: { ...t.env, PATCHBOOK_HOOK: "1" } });
    expect(commit.code).not.toBe(0);
    expect(commit.stderr).toContain(`hello/SKILL.md really goes to ${realpathSync(join(outside, "SKILL.md"))}, outside the output folder. Nothing was changed.`);
    expect(read(join(outside, "SKILL.md"))).toBe(built);
    expect(sh(["git", "rev-parse", "HEAD"], { cwd: t.repo.path }).stdout).toBe(head);
  });

  vendorTest("record in a refused state records nothing", (t) => {
    t.missingScaffoldPatchBuild();
    t.repo.write("skills/d/retired.md", "hand\n");
    t.repo.commit("a file under skills/d");
    rmSync(join(t.repo.path, "skills/d"), { recursive: true });
    symlinkSync("../.patchbook", join(t.repo.path, "skills/d"));
    t.repo.write(".gitignore", "/skills/d\n");
    t.repo.write("skills/hello/SKILL.md", t.repo.read("skills/hello/SKILL.md").replaceAll("Then wave.", "Then bow."));
    const before = tree(t.repo.path);
    const out = t.pb(["record"], { cwd: t.repo.path, code: 1 });
    expect(out.stderr).toContain("is really inside .patchbook");
    expect(tree(t.repo.path)).toEqual(before);
  });

  vendorTest("output folder cannot be under a file or a dangling link", (t) => {
    t.missingScaffoldPatchBuild();
    symlinkSync(".patchbook/nope", join(t.repo.path, "dangle"));
    for (const [to, why] of [
      ["README.md/out", "is under README.md, which is not a folder"],
      ["dangle/out", "is under dangle, which is a link to nothing"],
    ] as const) {
      setOutputFolder(t, to);
      const before = tree(t.repo.path);
      const out = t.pb(["build", "--force"], { cwd: t.repo.path, code: 1 });
      expect(out.stderr).toContain(why);
      expect(out.stderr).not.toContain("ENOTDIR");
      expect(out.stderr).not.toContain("EEXIST");
      expect(tree(t.repo.path)).toEqual(before);
    }
  });
});

describe("status and the hook catch what build refuses", () => {
  vendorTest("status reports an output path that build refuses because it leaves the output folder (#362)", (t) => {
    t.missingScaffoldPatchBuild();
    t.repo.write("notes/x.md", "keep\n");
    t.repo.write("skills/zz/x.md", "stale\n");
    t.repo.commit("a file under skills/zz");
    rmSync(join(t.repo.path, "skills/zz"), { recursive: true });
    symlinkSync("../notes", join(t.repo.path, "skills/zz"));
    t.repo.write(".gitignore", "/skills/zz\n");
    expect(t.pb(["build", "--force"], { cwd: t.repo.path, code: 1 }).stderr).toContain("outside the output folder");
    const status = t.pb(["status"], { cwd: t.repo.path, code: 1 }).stdout;
    expect(status).toContain("invalid   skills/zz/x.md: ");
    expect(status).toContain("outside the output folder, so `patchbook build` refuses it. Put a real folder in place of the link or file on its path");
    const json = JSON.parse(t.pb(["status", "--json"], { cwd: t.repo.path, code: 1 }).stdout);
    expect(json.problems).toContainEqual(expect.objectContaining({ problem: "invalid", file: "skills/zz/x.md" }));
  });

  vendorTest("a hooks.ts that is a link to nothing is an error that names it (#174)", (t) => {
    t.repo.write("gone-target.ts", "export function check() { return []; }\n");
    symlinkSync(join(t.repo.path, "gone-target.ts"), join(t.repo.path, ".patchbook/hooks.ts"));
    rmSync(join(t.repo.path, "gone-target.ts"));
    for (const args of [["status"], ["status", "--json"]]) {
      const out = t.pb(args, { cwd: t.repo.path, code: 1 });
      expect(out.stderr).toContain(".patchbook/hooks.ts is a link to nothing");
      expect(out.stdout).not.toContain("no problems");
      expect(out.stderr).not.toContain("    at ");
    }
  });

  vendorTest("commit refuses an output root staged as a file after the folder is put back (#181)", (t) => {
    t.missingScaffoldPatchBuild();
    sh(["git", "add", ".patchbook"], { cwd: t.repo.path });
    sh(["git", "commit", "-qm", "built"], { cwd: t.repo.path, env: { ...t.env, PATCHBOOK_HOOK: "1" } });
    const patchbook = tree(join(t.repo.path, ".patchbook"));
    rmSync(join(t.repo.path, "skills"), { recursive: true });
    t.repo.write("skills", "x");
    sh(["git", "add", "-A"], { cwd: t.repo.path });
    rmSync(join(t.repo.path, "skills"));
    mkdirSync(join(t.repo.path, "skills"));
    const head = sh(["git", "rev-parse", "HEAD"], { cwd: t.repo.path }).stdout;
    const commit = sh(["git", "commit", "-qm", "replace output root"], { cwd: t.repo.path, check: false, env: { ...t.env, PATCHBOOK_HOOK: "1" } });
    expect(commit.code).not.toBe(0);
    expect(commit.stderr).toContain("skills is a file now");
    expect(commit.stderr).toContain("can't record a folder turned into a file");
    expect(sh(["git", "rev-parse", "HEAD"], { cwd: t.repo.path }).stdout).toBe(head);
    expect(tree(join(t.repo.path, ".patchbook"))).toEqual(patchbook);
  });

  for (const [shown, value] of [["NaN", "NaN"]] as const) {
    vendorTest(`status refuses a check hook whose similarity is ${shown} (#220)`, (t) => {
      writeFileSync(join(t.repo.path, ".patchbook/hooks.ts"), dedent(`
        export function check() {
          return [{
            problem: "orphan", file: "skills/hello/SKILL.md", hash: "abc", kind: "keep", rules: "", intent: "Keep it.",
            upstream: "u", patched: "u", nearest: [{ line: 1, hash: "h", similarity: ${value} }],
          }];
        }
      `));
      for (const args of [["status"], ["status", "--json"]]) {
        const out = t.pb(args, { cwd: t.repo.path, code: 1 });
        expect(out.stderr).toContain(`.patchbook/hooks.ts: check()[0].nearest[0].similarity must be a number from 0 to 1, not ${shown}`);
        expect(out.stdout).not.toContain("NaN%");
        expect(out.stderr).not.toContain("    at ");
      }
    });
  }
});
