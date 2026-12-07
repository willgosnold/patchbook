import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Case, Repo, TIMEOUT, permissionTest, sh, words } from "../helpers";
import { read, tree, checkedUpstream, lockPin, markerScript, setRemote, snapshot, ForkCase, forkTest, forkWith, withHook, committedFiles } from "../e2e-fixtures.ts";

const cloneFollowing = (t: ForkCase, remote: string): string => {
  const origin = join(t.tmp, "origin.git");
  sh(["git", "init", "-q", "--bare", origin], { cwd: t.tmp });
  t.up.write("app.txt", t.up.read("app.txt").replaceAll("six", "SIX"));
  t.up.commit("upstream edit");
  t.pb(["sync"], { cwd: t.fork.path });
  setRemote(join(t.fork.path, ".patchbook/config.toml"), remote);
  t.fork.commit("Sync upstream");
  sh(["git", "push", "-q", origin, "HEAD:main"], { cwd: t.fork.path });
  sh(["git", "clone", "-q", "-b", "main", origin, "fresh"], { cwd: t.tmp });
  return join(t.tmp, "fresh");
};

function caseTest(name: string, body: (t: Case) => void): void {
  test(name, () => {
    const t = new Case();
    try {
      body(t);
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);
}
import { intoKeptCommit, gitState, entry, BLOCK, syncedAt, reportOf } from "./fork-shared.ts";

describe("ForkTest", () => {
  // Each layout puts a vendored copy where its own upstream's build writes, so a build would land in it.
  for (const [where, mount, vendor] of [
    ["on", "lib", "lib"],
    ["around", "vendor/lib", "vendor"],
  ] as const) {
    forkTest(`a vendor folder ${where} its own mount is rejected`, (t) => {
      const lib = new Repo(join(t.tmp, "lib"));
      lib.write("a.txt", "a\n");
      lib.write("vendored/x.txt", "x\n");
      lib.commit("lib");
      const config = join(t.fork.path, ".patchbook/config.toml");
      const before = read(config);
      const tracked = t.pb(["track", "lib", lib.path, "--mount", mount, "--vendor", vendor], { cwd: t.fork.path, code: 1 });
      expect(tracked.stderr).toContain(`the vendored copy of lib (${vendor}) overlaps the folder lib builds into (${mount})`);
      expect(tracked.stderr).toContain("Change vendor or mount for lib");
      expect(read(config)).toBe(before);
      expect(existsSync(join(t.fork.path, vendor))).toBe(false);
      expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    });
  }

  for (const [path, then] of [
    ["docs/one.md", `Name the folder that holds it, "docs", instead.`],
  ] as const) {
    forkTest(`track refuses a --path ${path} that names a file and says to name a folder`, (t) => {
      const lib = new Repo(join(t.tmp, "lib"));
      lib.write(path, "one\n");
      lib.commit("lib");
      const before = tree(t.fork.path);
      const tracked = t.pb(["track", "lib", lib.path, "--path", path], { cwd: t.fork.path, code: 1 });
      expect(tracked.stderr).toBe(`patchbook: upstream lib's path "${path}" is a file, and patchbook takes a folder of an upstream, not one file. ${then} Nothing was changed.\n`);
      expect(tree(t.fork.path)).toEqual(before);
    });
  }

  forkTest("a vendor folder on the root upstream is rejected", (t) => {
    const config = join(t.fork.path, ".patchbook/config.toml");
    writeFileSync(config, read(config).replaceAll('mount = ""', 'mount = ""\nvendor = "vendor"'));
    const status = t.pb(["status"], { cwd: t.fork.path, code: 1 });
    expect(status.stderr).toContain("the vendored copy of upstream (vendor) overlaps the folder upstream builds into (the repo root)");
    expect(status.stderr).toContain("Change vendor for upstream.");
  });

  forkTest("a vendor folder over another upstream's mount is rejected", (t) => {
    const lib = new Repo(join(t.tmp, "lib"));
    lib.write("a.txt", "a\n");
    lib.commit("lib");
    const other = new Repo(join(t.tmp, "other"));
    other.write("b.txt", "b\n");
    other.commit("other");
    t.pb(["track", "lib", lib.path, "--vendor", "vendor"], { cwd: t.fork.path });
    const config = join(t.fork.path, ".patchbook/config.toml");
    const before = read(config);
    const tracked = t.pb(["track", "other", other.path, "--mount", "vendor/other"], { cwd: t.fork.path, code: 1 });
    expect(tracked.stderr).toContain("the vendored copy of lib (vendor) contains the folder other builds into (vendor/other)");
    expect(tracked.stderr).toContain("Change vendor for lib or mount for other");
    expect(read(config)).toBe(before);
  });

  forkTest("a track whose fetch fails leaves the book as it was", (t) => {
    const lib = new Repo(join(t.tmp, "lib"));
    lib.write("a.txt", "a\n");
    const commit = lib.commit("lib");
    const book = join(t.fork.path, ".patchbook");
    const before = snapshot(book);
    const tracked = t.pb(["track", "lib", join(t.tmp, "no-such-repo")], { cwd: t.fork.path, code: 1 });
    expect(tracked.stderr).toContain("git fetch");
    expect(snapshot(book)).toEqual(before);
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["track", "lib", lib.path], { cwd: t.fork.path });
    expect(lockPin(read(join(book, "upstream.lock")), "lib").commit).toBe(commit);
  });

  permissionTest("a vendored track that fails writing config puts the pin and the copy back, so another URL can be tried", (t) => {
    const lib = new Repo(join(t.tmp, "lib"));
    lib.write("a.txt", "lib\n");
    lib.commit("lib");
    const other = new Repo(join(t.tmp, "other"));
    other.write("b.txt", "other\n");
    const commit = other.commit("other");
    const book = join(t.fork.path, ".patchbook");
    const config = join(book, "config.toml");
    const before = snapshot(book);
    sh(["chmod", "a-w", config], { cwd: t.fork.path });
    try {
      t.pb(["track", "lib", lib.path, "--vendor", "vendor/lib"], { cwd: t.fork.path, code: 1 });
    } finally {
      sh(["chmod", "u+w", config], { cwd: t.fork.path });
    }
    expect(snapshot(book)).toEqual(before);
    expect(existsSync(join(t.fork.path, "vendor"))).toBe(false);
    t.pb(["track", "lib", other.path, "--vendor", "vendor/lib"], { cwd: t.fork.path });
    expect(lockPin(read(join(book, "upstream.lock")), "lib").commit).toBe(commit);
    expect(read(join(t.fork.path, "vendor/lib/b.txt"))).toBe("other\n");
    expect(existsSync(join(t.fork.path, "vendor/lib/a.txt"))).toBe(false);
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
  }, ForkCase);

  for (const [order, first, second] of [
    ["holding", "vendor/inner", "vendor"],
  ] as const) {
    forkTest(`a vendor folder ${order} another upstream's vendor folder is rejected`, (t) => {
      const one = new Repo(join(t.tmp, "one"));
      one.write("a.txt", "a\n");
      one.commit("one");
      const two = new Repo(join(t.tmp, "two"));
      two.write("b.txt", "b\n");
      two.commit("two");
      t.pb(["track", "one", one.path, "--mount", "m1", "--vendor", first], { cwd: t.fork.path });
      const config = join(t.fork.path, ".patchbook/config.toml");
      const before = read(config);
      const tracked = t.pb(["track", "two", two.path, "--mount", "m2", "--vendor", second], { cwd: t.fork.path, code: 1 });
      expect(tracked.stderr).toContain(`the vendored copy of two (${second}) overlaps the vendored copy of one (${first})`);
      expect(tracked.stderr).toContain("Change vendor for one or two");
      expect(read(config)).toBe(before);
    });
  }

  const withOwnPatchbook = (t: ForkCase): void => {
    t.up.write(".patchbook/series", "theirs\n");
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("six", "SIX"));
    t.up.commit("upstream adopts patchbook");
    t.pb(["sync"], { cwd: t.fork.path });
    t.fork.commit("sync");
  };

  forkTest("check ignores a change to upstream's own patchbook", (t) => {
    withOwnPatchbook(t);
    t.up.write(".patchbook/series", "theirs\nmore\n");
    t.up.write(".patchbook/notes.md", "notes\n");
    t.up.commit("only their patchbook");
    const checked = t.pb(["check"], { cwd: t.fork.path });
    expect(JSON.parse(checked.stdout).moved).toBe(false);
    expect(checkedUpstream(checked.stdout, "upstream").moved).toBe(false);
    expect(checkedUpstream(checked.stdout, "upstream").files).toEqual([]);
  });

  forkTest("sync still pins a commit that changes only upstream's own patchbook", (t) => {
    withOwnPatchbook(t);
    t.up.write(".patchbook/series", "theirs\nmore\n");
    const head = t.up.commit("only their patchbook");
    t.pb(["check"], { cwd: t.fork.path });
    const synced = t.pb(["sync"], { cwd: t.fork.path });
    expect(synced.stdout).toContain(`upstream: pinned ${head.slice(0, 7)}. 0 upstream files changed`);
    expect(lockPin(t.fork.read(".patchbook/upstream.lock"), "upstream").commit).toBe(head);
    expect(t.pb(["check"], { cwd: t.fork.path }).code).toBe(0);
  });

  forkTest("check reports a vendored upstream's patchbook as a change", (t) => {
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "extra\n");
    extra.write(".patchbook/series", "theirs\n");
    extra.commit("extra");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.fork.path });
    t.fork.commit("track");
    extra.write(".patchbook/series", "theirs\nmore\n");
    extra.commit("only its patchbook");
    const out = t.pb(["check"], { cwd: t.fork.path, code: 10 }).stdout;
    expect(checkedUpstream(out, "extra").moved).toBe(true);
    expect(checkedUpstream(out, "extra").files).toEqual(["changed extra/.patchbook/series"]);
    expect(checkedUpstream(out, "upstream").moved).toBe(false);
    t.pb(["sync", "extra"], { cwd: t.fork.path });
    expect(t.fork.read("vendor/extra/.patchbook/series")).toBe("theirs\nmore\n");
    expect(t.pb(["check"], { cwd: t.fork.path }).code).toBe(0);
  });

  for (const folder of [".patchbook/pbx"]) {
    forkTest(`a mount at ${folder} is rejected`, (t) => {
      const lib = new Repo(join(t.tmp, "lib"));
      lib.write("d/p.md", "p\n");
      lib.commit("lib");
      const config = join(t.fork.path, ".patchbook/config.toml");
      const before = read(config);
      const tracked = t.pb(["track", "lib", lib.path, "--mount", folder], { cwd: t.fork.path, code: 1 });
      expect(tracked.stderr).toContain(`lib mounts at ${folder}`);
      expect(tracked.stderr).toContain("patchbook never builds into");
      expect(read(config)).toBe(before);
    });
  }

  for (const mount of ["x/../../outside"]) {
    forkTest(`a mount ${mount} outside the repo is rejected`, (t) => {
      const lib = new Repo(join(t.tmp, "lib"));
      lib.write("d/p.md", "p\n");
      lib.commit("lib");
      const config = join(t.fork.path, ".patchbook/config.toml");
      const before = read(config);
      const tracked = t.pb(["track", "lib", lib.path, "--mount", mount], { cwd: t.fork.path, code: 1 });
      expect(tracked.stderr).toContain("must be a folder inside the staged tree");
      expect(read(config)).toBe(before);
    });
  }

  forkTest("two upstreams mounted at lib and ./lib/x are rejected", (t) => {
    const a = new Repo(join(t.tmp, "a"));
    a.write("a.txt", "a\n");
    a.commit("a");
    const b = new Repo(join(t.tmp, "b"));
    b.write("b.txt", "b\n");
    b.commit("b");
    t.pb(["track", "a", a.path, "--mount", "lib"], { cwd: t.fork.path });
    const tracked = t.pb(["track", "b", b.path, "--mount", "./lib/x"], { cwd: t.fork.path, code: 1 });
    expect(tracked.stderr).toContain("mount at overlapping folders");
  });

  forkTest("a vendor folder inside another upstream's mount leaves that upstream's files out", (t) => {
    const lib = new Repo(join(t.tmp, "lib"));
    lib.write("a.txt", "a\n");
    lib.write("vendored/z.txt", "z\n");
    lib.commit("lib");
    const bup = new Repo(join(t.tmp, "bup"));
    bup.write("b.txt", "b\n");
    bup.commit("bup");
    t.pb(["track", "lib", lib.path], { cwd: t.fork.path });
    t.pb(["track", "bup", bup.path, "--vendor", "lib/vendored"], { cwd: t.fork.path });
    const built = t.pb(["build"], { cwd: t.fork.path });
    expect(built.stderr).toContain("patchbook: left 1 upstream file out of the build because they would land in a vendored copy: lib/vendored (1).");
    expect(built.stderr.split("left ").length - 1).toBe(1);
    expect(t.fork.read("lib/a.txt")).toBe("a\n");
    expect(t.fork.read("lib/vendored/b.txt")).toBe("b\n");
    expect(existsSync(join(t.fork.path, "lib/vendored/z.txt"))).toBe(false);
    expect(t.fork.read("bup/b.txt")).toBe("b\n");
    t.fork.commit("build");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    t.pb(["build"], { cwd: t.fork.path });
  });

  const intoVendor = [
    ["add", "add vendor/extra/new.md"],
  ] as const;
  for (const [kind, edit] of intoVendor) {
    forkTest(`${kind} edit into a vendored copy is refused`, (t) => {
      const extra = new Repo(join(t.tmp, "extra"));
      extra.write("a.md", "extra\n");
      extra.commit("extra");
      t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.fork.path });
      t.pb(["build"], { cwd: t.fork.path });
      t.fork.commit("track");
      const change = join(t.fork.path, ".patchbook/changes/into-vendor");
      mkdirSync(join(change, "ours/vendor/extra"), { recursive: true });
      writeFileSync(join(change, "ours/vendor/extra/new.md.pb"), "ours\n");
      writeFileSync(join(change, "CHANGE.md"), `# into-vendor\n\nintent: Write into the vendored copy.\n\nedits:\n- ${edit}\n`);
      writeFileSync(join(t.fork.path, ".patchbook/series"), "into-vendor\n");
      const lock = t.fork.read(".patchbook/build.lock");
      const refused = t.pb(["build"], { cwd: t.fork.path, code: 1 });
      expect(refused.stderr).toContain(`changes/into-vendor ${edit}`);
      expect(refused.stderr).toContain("the vendored copy vendor/extra");
      expect(t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout).toContain(`changes/into-vendor ${edit}`);
      expect(t.fork.read(".patchbook/build.lock")).toBe(lock);
      expect(sh(["git", "status", "--porcelain", "--", "vendor", "app.txt", "docs"], { cwd: t.fork.path }).stdout).toBe("");
    });
  }

  const intoKept = [
    ["copy into .patchbook/config.toml", "copy app.txt -> .patchbook/config.toml", ".patchbook/config.toml", ".patchbook"],
    ["copy into .GIT", "copy app.txt -> .GIT/x", ".GIT/x", ".git"],
  ] as const;
  for (const [name, edit, dest, place] of intoKept) {
    forkTest(`${name} is invalid and nothing is written`, (t) => {
      const change = join(t.fork.path, ".patchbook/changes/into-kept");
      mkdirSync(change, { recursive: true });
      if (edit.startsWith("add ")) {
        mkdirSync(join(change, "ours", dirname(dest)), { recursive: true });
        writeFileSync(join(change, "ours", `${dest}.pb`), "ours\n");
      }
      writeFileSync(join(change, "CHANGE.md"), `# into-kept\n\nintent: Write into a place a build keeps.\n\nedits:\n- ${edit}\n`);
      writeFileSync(join(t.fork.path, ".patchbook/series"), "into-kept\n");
      const target = join(t.fork.path, dest);
      const was = existsSync(target) ? read(target) : null;
      const before = tree(t.fork.path);
      const detail = `${dest} would be written into ${place}`;
      const status = t.pb(["status"], { cwd: t.fork.path, code: 1 });
      const shown = (text: string) => text.replace("\u200c", "\\u200c");
      expect(status.stdout).toContain(`changes/into-kept ${shown(edit)}`);
      expect(status.stdout).toContain(shown(detail));
      const problems = JSON.parse(t.pb(["status", "--json"], { cwd: t.fork.path, code: 1 }).stdout).problems;
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatchObject({ problem: "invalid", file: "changes/into-kept", edit, refuse: true });
      expect(problems[0].detail).toBe(detail);
      const refused = t.pb(["build"], { cwd: t.fork.path, code: 1 });
      expect(refused.stderr).toContain(shown(detail));
      expect(refused.stderr).toContain("nothing built");
      expect(tree(t.fork.path)).toEqual(before);
      expect(existsSync(target) ? read(target) : null).toBe(was);
    });
  }
  const fixHint = "Edit or remove that line in the change's CHANGE.md, or skip the hook once with PATCHBOOK_HOOK=0.";

  const hookRefuses = [
    ["copy into .patchbook/config.toml", "copy app.txt -> .patchbook/config.toml", ".patchbook/config.toml", ".patchbook"],
  ] as const;
  for (const [name, edit, dest, place] of hookRefuses) {
    for (const pending of [true]) {
      forkTest(`hook refuses a ${name}${pending ? " with a hand edit pending" : ""} and leaves everything as it was`, (t) => {
        const change = join(t.fork.path, ".patchbook/changes/into-kept");
        mkdirSync(change, { recursive: true });
        if (edit.startsWith("add ")) {
          mkdirSync(join(change, "ours", dirname(dest)), { recursive: true });
          writeFileSync(join(change, "ours", `${dest}.pb`), "ours\n");
        }
        writeFileSync(join(change, "CHANGE.md"), `# into-kept\n\nintent: Write into a place a build keeps.\n\nedits:\n- ${edit}\n`);
        writeFileSync(join(t.fork.path, ".patchbook/series"), "into-kept\n");
        if (pending) t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
        sh(["git", "add", "-A"], { cwd: t.fork.path });
        const files = tree(t.fork.path);
        const state = gitState(t);
        const refused = intoKeptCommit(t);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("patchbook: refusing this commit");
        expect(refused.stderr).toContain(`  invalid   changes/into-kept ${edit}: ${dest} would be written into ${place}\n`);
        expect(refused.stderr).toContain(fixHint);
        expect(refused.stderr).not.toContain("wasn't rebuilt");
        expect(tree(t.fork.path)).toEqual(files);
        expect(gitState(t)).toBe(state);
        expect(readdirSync(join(t.fork.path, ".patchbook/changes"))).toEqual(["into-kept"]);
        if (pending) expect(t.fork.read("app.txt")).toContain("TWO");
      });
    }
  }

  const hookRefusesUnsafe = [
    ["add climbing out", "add ../outside.txt"],
  ] as const;
  for (const [name, edit] of hookRefusesUnsafe) {
    for (const pending of [true]) {
      forkTest(`hook refuses an unsafe ${name} edit${pending ? " with a hand edit pending" : ""} and leaves everything as it was`, (t) => {
        const change = join(t.fork.path, ".patchbook/changes/unsafe");
        mkdirSync(change, { recursive: true });
        writeFileSync(join(change, "CHANGE.md"), `# unsafe\n\nintent: Name a path outside the tree.\n\nedits:\n- ${edit}\n`);
        writeFileSync(join(t.fork.path, ".patchbook/series"), "unsafe\n");
        if (pending) t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
        sh(["git", "add", "-A"], { cwd: t.fork.path });
        const files = tree(t.fork.path);
        const state = gitState(t);
        const beside = readdirSync(t.tmp).sort();
        const refused = intoKeptCommit(t);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("patchbook: refusing this commit");
        expect(refused.stderr).toContain(`  invalid   changes/unsafe ${edit}: `);
        expect(refused.stderr).toContain("must be a path inside the tree: not absolute, with no empty, . or .. segment");
        expect(refused.stderr).toContain(fixHint);
        expect(refused.stderr).not.toContain("wasn't rebuilt");
        expect(tree(t.fork.path)).toEqual(files);
        expect(gitState(t)).toBe(state);
        expect(readdirSync(t.tmp).sort()).toEqual(beside);
        expect(readdirSync(join(t.fork.path, ".patchbook/changes"))).toEqual(["unsafe"]);
        if (pending) expect(t.fork.read("app.txt")).toContain("TWO");
      });
    }
  }

  test("record refuses a hand edit under an --output-from folder with a backslash in its name", () => {
    const t = new Case();
    try {
      const up = new Repo(join(t.tmp, "upstream"));
      up.write("odd\\dir/x.txt", "one\n");
      up.commit("start");
      const repo = new Repo(join(t.tmp, "adapted"));
      repo.write("README.md", "mine\n");
      repo.commit("start");
      t.pb(["init", "--upstream", up.path, "--output-from", "odd\\dir", "--output-to", "out"], { cwd: repo.path });
      t.pb(["build"], { cwd: repo.path });
      repo.write("out/x.txt", "edited\n");
      const files = tree(repo.path);
      const refused = t.pb(["record", "--intent", "Edit."], { cwd: repo.path, code: 1 });
      expect(refused.stderr).toContain("refusing to record: odd\\dir/x.txt has a backslash in its name");
      expect(tree(repo.path)).toEqual(files);
      expect(existsSync(join(repo.path, ".patchbook/changes"))).toBe(false);
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);

  forkTest("record refuses a hand edit to a file with a backslash in its name", (t) => {
    t.fork.write("odd\\name.txt", "ours\n");
    const files = tree(t.fork.path);
    const refused = t.pb(["record", "--intent", "Odd."], { cwd: t.fork.path, code: 1 });
    expect(refused.stderr).toContain("refusing to record: odd\\name.txt has a backslash in its name");
    expect(tree(t.fork.path)).toEqual(files);
    expect(existsSync(join(t.fork.path, ".patchbook/changes"))).toBe(false);
  });

  forkTest("hook still warns and commits for another problem", (t) => {
    const change = join(t.fork.path, ".patchbook/changes/gone");
    mkdirSync(change, { recursive: true });
    writeFileSync(join(change, "CHANGE.md"), "# gone\n\nintent: Delete a file upstream lacks.\n\nedits:\n- delete missing.txt\n");
    writeFileSync(join(t.fork.path, ".patchbook/series"), "gone\n");
    sh(["git", "add", "-A"], { cwd: t.fork.path });
    const before = sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout;
    const committed = intoKeptCommit(t);
    expect(committed.code).toBe(0);
    expect(committed.stderr).toContain("1 problems, so the output wasn't rebuilt.");
    expect(sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout).not.toBe(before);
    expect(t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout).toContain("gone      changes/gone delete missing.txt");
  });

  const escaping = [
    ["copy dest climbing out", "copy app.txt -> ../copied.txt"],
  ] as const;
  for (const [name, edit] of escaping) {
    forkTest(`${name} is invalid and nothing is read or written outside`, (t) => {
      const change = join(t.fork.path, ".patchbook/changes/esc");
      mkdirSync(join(change, "ours"), { recursive: true });
      const path = /^add (\S+)$/.exec(edit)?.[1];
      if (path) {
        mkdirSync(dirname(join(change, "ours", path)), { recursive: true });
        writeFileSync(join(change, "ours", `${path.replace(/^\//, "")}.pb`), "ours\n");
      }
      writeFileSync(join(change, "CHANGE.md"), `# esc\n\nintent: Reach outside.\n\nedits:\n- ${edit}\n`);
      writeFileSync(join(t.fork.path, ".patchbook/series"), "esc\n");
      const before = tree(t.fork.path);
      const beside = readdirSync(t.tmp).sort();
      const detail = "must be a path inside the tree: not absolute, with no empty, . or .. segment";
      const status = t.pb(["status"], { cwd: t.fork.path, code: 1 });
      expect(status.stdout).toContain(`changes/esc ${edit}`);
      expect(status.stdout).toContain(detail);
      const problems = JSON.parse(t.pb(["status", "--json"], { cwd: t.fork.path, code: 1 }).stdout).problems;
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatchObject({ problem: "invalid", file: "changes/esc", edit, refuse: true });
      expect(problems[0].detail).toContain(detail);
      const refused = t.pb(["build", "--force"], { cwd: t.fork.path, code: 1 });
      expect(refused.stderr).toContain("nothing built");
      expect(tree(t.fork.path)).toEqual(before);
      expect(readdirSync(t.tmp).sort()).toEqual(beside);
    });
  }

  forkTest("record refuses a bad change name with no hand edits", (t) => {
    const before = snapshot(join(t.fork.path, ".patchbook"));
    const refused = t.pb(["record", "Bad Name", "--intent", "x"], { cwd: t.fork.path, code: 1 });
    expect(refused.stderr).toContain(`"Bad Name" isn't a valid change name`);
    expect(refused.stdout).not.toContain("nothing to record");
    expect(snapshot(join(t.fork.path, ".patchbook"))).toEqual(before);
  });

  forkTest("a series line that is not a change name is invalid and its folder is not read", (t) => {
    mkdirSync(join(t.fork.path, ".patchbook/elsewhere"), { recursive: true });
    writeFileSync(join(t.fork.path, ".patchbook/elsewhere/CHANGE.md"), "# elsewhere\n\nintent: Not a change.\n\nedits:\n- delete app.txt\n");
    writeFileSync(join(t.fork.path, ".patchbook/series"), "../elsewhere\n..\n.\na/b\n/abs\n");
    const status = t.pb(["status"], { cwd: t.fork.path, code: 1 });
    for (const name of ["../elsewhere", "..", ".", "a/b", "/abs"]) {
      expect(status.stdout).toContain(`"${name}" isn't a valid change name`);
    }
    expect(status.stdout).toContain("0 edits apply");
    expect(status.stdout).toContain("5 invalid");
    const shown = t.pb(["show", "../elsewhere"], { cwd: t.fork.path, code: 1 });
    expect(shown.stderr).toContain("no change called ../elsewhere");
    expect(shown.stdout).not.toContain("Not a change");
    const before = tree(t.fork.path);
    t.pb(["build", "--force"], { cwd: t.fork.path, code: 1 });
    expect(tree(t.fork.path)).toEqual(before);
  });

  forkTest("a change folder that is not a change name is invalid and a strict one is just unlisted", (t) => {
    for (const name of ["we\\ird", "Loose_Name", "loose-name"]) {
      mkdirSync(join(t.fork.path, ".patchbook/changes", name), { recursive: true });
      writeFileSync(join(t.fork.path, ".patchbook/changes", name, "CHANGE.md"), `# ${name}\n\nintent: Loose.\n\nedits:\n- delete app.txt\n`);
    }
    const status = t.pb(["status"], { cwd: t.fork.path, code: 1 });
    expect(status.stdout).toContain(`"we\\\\ird" isn't a valid change name`);
    expect(status.stdout).toContain(`"Loose_Name" isn't a valid change name`);
    expect(status.stdout).toContain("change loose-name is not in the series");
    expect(status.stdout).toContain("3 invalid");
  });

  const badNames = [
    ["a series line", "My_Fix", true],
  ] as const;
  const badName = (t: ForkCase, name: string, listed: boolean): void => {
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    t.pb(["record", "tmp-fix", "--intent", "Shout the second line."], { cwd: t.fork.path });
    const changes = join(t.fork.path, ".patchbook/changes");
    renameSync(join(changes, "tmp-fix"), join(changes, name));
    writeFileSync(join(changes, name, "CHANGE.md"), read(join(changes, name, "CHANGE.md")).replace("# tmp-fix", `# ${name}`));
    writeFileSync(join(t.fork.path, ".patchbook/series"), listed ? `${name}\n` : "");
    t.fork.commit("bad name");
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("three", "THREE"));
  };

  for (const [what, name, listed] of badNames.slice(0, 1)) {
    forkTest(`hook refuses ${what} that is not a change name and loses no edit`, (t) => {
      badName(t, name, listed);
      sh(["git", "add", "-A"], { cwd: t.fork.path });
      const files = tree(t.fork.path);
      const state = gitState(t);
      const refused = intoKeptCommit(t);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("patchbook: refusing this commit");
      expect(refused.stderr).toContain(`${JSON.stringify(name)} isn't a valid change name`);
      expect(refused.stderr).toContain("Rename it to lowercase letters, digits and dashes in series and changes/, or skip the hook once with PATCHBOOK_HOOK=0.");
      expect(refused.stderr).not.toContain("wasn't rebuilt");
      expect(tree(t.fork.path)).toEqual(files);
      expect(gitState(t)).toBe(state);
      expect(t.fork.read("app.txt")).toContain("THREE");
      expect(readdirSync(join(t.fork.path, ".patchbook/changes"))).toEqual([name]);
    });

    forkTest(`record refuses ${what} that is not a change name and writes nothing`, (t) => {
      badName(t, name, listed);
      const files = tree(t.fork.path);
      for (const args of [["--intent", "Shout more."], ["my-fix", "--intent", "Shout more."]]) {
        const refused = t.pb(["record", ...args], { cwd: t.fork.path, code: 1 });
        expect(refused.stderr).toContain(`${JSON.stringify(name)} isn't a valid change name`);
        expect(tree(t.fork.path)).toEqual(files);
      }
    });
  }

  forkTest("record still takes a strict name and makes one from the intent", (t) => {
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    t.pb(["record", "my-fix", "--intent", "Shout the second line."], { cwd: t.fork.path });
    t.fork.write("extra.txt", "ours\n");
    t.pb(["record", "--intent", "Add an extra file."], { cwd: t.fork.path });
    expect(readdirSync(join(t.fork.path, ".patchbook/changes")).sort()).toEqual(["add-an-extra-file", "my-fix"]);
    expect(read(join(t.fork.path, ".patchbook/series"))).toBe("my-fix\nadd-an-extra-file\n");
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
    expect(t.pb(["show", "my-fix"], { cwd: t.fork.path }).stdout).toContain("+TWO");
  });

  const keepsRejected = (name: string, setup: (t: ForkCase) => void, edit: (t: ForkCase) => void, record: (t: ForkCase) => void): void => {
    forkTest(name, (t) => {
      setup(t);
      const file = join(t.fork.path, ".patchbook/changes/fix/CHANGE.md");
      writeFileSync(file, read(file) + "- add ../outside.txt\n- copy app.txt -> /abs.txt\n");
      edit(t);
      record(t);
      const after = read(file);
      expect(after).toContain("- add ../outside.txt\n");
      expect(after).toContain("- copy app.txt -> /abs.txt\n");
      expect(after).toMatch(/^# fix\n\nintent: .+\n\nedits:\n/);
      const status = t.pb(["status"], { cwd: t.fork.path, code: 1 });
      expect(status.stdout).toContain("changes/fix add ../outside.txt");
      expect(status.stdout).toContain("changes/fix copy app.txt -> /abs.txt");
      expect(existsSync(join(t.tmp, "outside.txt"))).toBe(false);
    });
  };
  const fix = (t: ForkCase): void => {
    t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
    t.pb(["record", "fix", "--intent", "Shout the second line."], { cwd: t.fork.path });
    t.pb(["build", "--force"], { cwd: t.fork.path });
    t.fork.commit("fix");
  };

  keepsRejected(
    "record keeps an edit line it rejected when it updates the change that owns the file",
    fix,
    (t) => t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("three", "THREE")),
    (t) => void t.pb(["record", "--intent", "Shout more."], { cwd: t.fork.path }),
  );

  forkTest("check and sync leave out what the build ignores", (t) => {
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("a.md", "extra\n");
    extra.commit("extra");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.fork.path });
    t.fork.commit("track");
    t.up.write(".patchbook/notes.md", "upstream's notes\n");
    t.up.write("vendor/extra/new.md", "new\n");
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("six", "SIX"));
    t.up.commit("upstream edit");
    const notice = "patchbook: left 1 upstream file out of the build because they would land in a vendored copy: vendor/extra (1).\n";
    const checked = t.pb(["check"], { cwd: t.fork.path, code: 10 });
    expect(checkedUpstream(checked.stdout, "upstream").files).toEqual(["changed app.txt"]);
    expect(checked.stderr).toBe(notice);
    const synced = t.pb(["sync", "upstream"], { cwd: t.fork.path });
    expect(synced.stderr).toBe(notice);
    const report = reportOf(t.fork.path);
    expect(report.upstream).toEqual(["changed app.txt"]);
  });

  forkTest("a move only into a vendored copy is not a move for check, and sync still pins it", (t) => {
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("x.md", "extra\n");
    extra.commit("extra");
    t.pb(["track", "extra", extra.path, "--vendor", "vendor/extra"], { cwd: t.fork.path });
    t.fork.commit("track");
    t.up.write("vendor/extra/b.md", "b\n");
    const head = t.up.commit("ship b into the vendored copy");
    const notice = "patchbook: left 1 upstream file out of the build because they would land in a vendored copy: vendor/extra (1).\n";
    const checked = t.pb(["check"], { cwd: t.fork.path });
    expect(checked.stderr).toBe(notice);
    expect(JSON.parse(checked.stdout).moved).toBe(false);
    expect(checkedUpstream(checked.stdout, "upstream")).toEqual({ name: "upstream", pinned: lockPin(read(join(t.fork.path, ".patchbook/upstream.lock")), "upstream").commit, head, moved: false, files: [] });
    expect(t.pb(["sync", "upstream"], { cwd: t.fork.path }).stderr).toBe(notice);
    expect(lockPin(read(join(t.fork.path, ".patchbook/upstream.lock")), "upstream").commit).toBe(head);
    expect(reportOf(t.fork.path).upstream).toEqual([]);
  });

  forkTest("clone keeps the history of the repo and pins the upstream", (t) => {
    const log = sh(["git", "log", "--oneline"], { cwd: t.fork.path }).stdout;
    expect(log).toContain("start");
    expect(sh(["git", "remote"], { cwd: t.fork.path }).stdout).toContain("upstream");
    expect(t.pb(["check"], { cwd: t.fork.path }).code).toBe(0);
  });

  forkTest("record writes the change and a build after it changes nothing", (t) => {
    t.recordFeature();
    const change = read(join(t.fork.path, ".patchbook/changes/feature/CHANGE.md"));
    expect(change).toContain("- file app.txt");
    expect(change).toContain("- add extra.txt");
    expect(change).toContain("- delete docs/guide.md");
    t.pb(["build"], { cwd: t.fork.path });
    expect(sh(["git", "status", "--porcelain"], { cwd: t.fork.path }).stdout).toBe("");
    expect(t.pb(["show", "feature"], { cwd: t.fork.path }).stdout).toContain("TWO");
  });

  forkTest("sync merges a clean upstream change and build --commit keeps upstream reachable", (t) => {
    t.recordFeature();
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("six", "SIX"));
    const head = t.up.commit("upstream edit");
    const check = t.pb(["check"], { cwd: t.fork.path, code: 10 });
    expect(check.stdout).toContain("changed app.txt");
    t.pb(["sync"], { cwd: t.fork.path });
    const report = reportOf(t.fork.path);
    expect(report.merged.map((m) => m.path)).toEqual(["app.txt"]);
    t.pb(["build", "--commit"], { cwd: t.fork.path });
    const text = t.fork.read("app.txt");
    expect(text).toContain("TWO");
    expect(text).toContain("SIX");
    const parents = words(sh(["git", "rev-list", "--parents", "-n1", "HEAD"], { cwd: t.fork.path }).stdout);
    expect(parents[2]).toBe(head); // the build merges upstream, so its history stays reachable
  });

  forkTest("clone init and track write a relative upstream path as an absolute one", (t) => {
    const up = realpathSync(t.up.path);
    const remotes = (repo: string): string[] => Array.from(read(join(repo, ".patchbook/config.toml")).matchAll(/^remote = "(.*)"$/gm), (m) => m[1]!);
    const sub = join(t.tmp, "sub");
    mkdirSync(sub);
    t.pb(["clone", "../upstream", "cloned"], { cwd: sub });
    expect(remotes(join(sub, "cloned"))).toEqual([up]);
    const mine = join(sub, "mine");
    sh(["git", "clone", "-q", t.up.path, mine], { cwd: t.tmp });
    mkdirSync(join(mine, "deep"));
    t.pb(["init", "--upstream", "../../../upstream"], { cwd: join(mine, "deep") });
    expect(remotes(mine)).toEqual([up]);
    t.pb(["track", "again", "../../upstream", "--mount", "again"], { cwd: join(t.fork.path, "docs") });
    expect(remotes(t.fork.path)).toEqual([t.up.path, up]);
  });

  forkTest("status reads a URL remote and refuses a relative path or an empty remote", (t) => {
    const config = join(t.fork.path, ".patchbook/config.toml");
    const original = read(config);
    const status = (remote: string, code: number) => {
      writeFileSync(config, original.replace(`remote = "${t.up.path}"`, `remote = "${remote}"`));
      return t.pb(["status"], { cwd: t.fork.path, code });
    };
    for (const remote of ["https://example.invalid/up.git", "ssh://example.invalid/up.git", "git@example.invalid:up.git", `file://${t.up.path}`]) {
      expect(status(remote, 0).stdout).toContain("no problems");
    }
    for (const remote of ["up", "./up", "../up", "sub/dir:up"]) {
      expect(status(remote, 1).stderr).toContain(`remote "${remote}" is a relative path`);
    }
    expect(status("", 1).stderr).toContain("an [[upstream]] needs a remote");
  });

  forkTest("a remote that starts with a dash fails sync status and check and pins nothing", (t) => {
    const config = join(t.fork.path, ".patchbook/config.toml");
    const original = read(config);
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("six", "SIX"));
    t.up.commit("upstream edit");
    const lock = t.fork.read(".patchbook/upstream.lock");
    for (const remote of ["--bogus", "-x", "--bogus=a:b"]) {
      writeFileSync(config, original.replace(`remote = "${t.up.path}"`, `remote = "${remote}"`));
      for (const command of ["sync", "status", "check"]) {
        const out = t.pb([command], { cwd: t.fork.path, code: 1 });
        expect(out.stderr).toContain(`upstream upstream's remote "${remote}" starts with "-", so git would read it as an option.`);
      }
    }
    expect(t.fork.read(".patchbook/upstream.lock")).toBe(lock);
  });

  forkTest("init and track refuse a remote that starts with a dash and change nothing", (t) => {
    const mine = join(t.tmp, "mine");
    sh(["git", "clone", "-q", t.up.path, mine], { cwd: t.tmp });
    const config = read(join(t.fork.path, ".patchbook/config.toml"));
    const lock = t.fork.read(".patchbook/upstream.lock");
    for (const remote of ["--bogus", "--bogus=a:b"]) {
      const message = `remote "${remote}" starts with "-", so git would read it as an option.`;
      expect(t.pb(["init", `--upstream=${remote}`], { cwd: mine, code: 1 }).stderr).toContain(message);
      expect(existsSync(join(mine, ".patchbook"))).toBe(false);
      expect(t.pb(["track", "again", "--", remote], { cwd: t.fork.path, code: 1 }).stderr).toContain(message);
      expect(read(join(t.fork.path, ".patchbook/config.toml"))).toBe(config);
      expect(t.fork.read(".patchbook/upstream.lock")).toBe(lock);
    }
  });

  forkTest("a remote helper in a cloned fork's config runs only if the user's git config allows it and ext never runs", (t) => {
    const helperRan = markerScript(t, "git-remote-pbtest");
    const extRan = markerScript(t, "pbtest-ext");
    const fresh = cloneFollowing(t, "pbtest::x");
    for (const command of ["check", "status"]) {
      expect(t.pb([command], { cwd: fresh, code: 1 }).stderr).toContain("transport 'pbtest' not allowed");
    }
    expect(existsSync(helperRan)).toBe(false);
    const gitconfig = join(t.tmp, "gitconfig");
    writeFileSync(gitconfig, '[protocol "pbtest"]\n\tallow = always\n[protocol "ext"]\n\tallow = always\n');
    t.env["GIT_CONFIG_GLOBAL"] = gitconfig;
    t.pb(["check"], { cwd: fresh, code: 1 });
    expect(existsSync(helperRan)).toBe(true);
    setRemote(join(fresh, ".patchbook/config.toml"), `ext::${join(t.tmp, "bin/pbtest-ext")}`);
    expect(t.pb(["check"], { cwd: fresh, code: 1 }).stderr).toContain("transport 'ext' not allowed");
    expect(existsSync(extRan)).toBe(false);
  });

  const CONTROL = /[\p{Cc}--[\n\t]]/v;

  forkTest("a committed remote with control characters reaches the terminal escaped", (t) => {
    const fresh = cloneFollowing(t, "https://example.invalid/\\u001b[31mRED\\u001b]0;TITLE\\u0007x\\u007f[31mDEL\\u009b31mC1\\u0085NEL");
    for (const command of ["check", "status"]) {
      const { stdout, stderr } = t.pb([command], { cwd: fresh, code: 1 });
      expect(stdout + stderr).not.toMatch(CONTROL);
      const [ours = "", git = ""] = stderr.split(" failed:\n");
      for (const shown of ["example.invalid/\\u001b[31mRED\\u001b]0;TITLE\\u0007x", "DEL", "\\u009b31mC1", "NEL"]) expect(ours).toContain(shown);
      for (const shown of ["\\u009b31mC1", "\\u0085NEL"]) expect(git).toContain(shown);
    }
  });

  forkTest("init and clone give git an option like branch or URL as a value and pin nothing", (t) => {
    for (const [i, value] of ["--bogus", "--bogus=a:b"].entries()) {
      const mine = join(t.tmp, `mine${i}`);
      sh(["git", "clone", "-q", t.up.path, mine], { cwd: t.tmp });
      const init = t.pb(["init", `--upstream=${t.up.path}`, `--branch=${value}`], { cwd: mine, code: 1 }).stderr;
      expect(init).not.toContain("unknown option");
      expect(init).toContain("couldn't find remote ref --bogus");
      expect(existsSync(join(mine, ".patchbook/upstream.lock"))).toBe(false);
      const dest = join(t.tmp, `clone${i}`);
      expect(t.pb(["clone", "--", value, dest], { cwd: t.tmp, code: 1 }).stderr).not.toContain("unknown option");
      expect(existsSync(dest)).toBe(false);
    }
  });

  forkTest("a shallow clone of the fork fetches only the pin", (t) => {
    const origin = join(t.tmp, "origin.git");
    sh(["git", "init", "-q", "--bare", origin], { cwd: t.tmp });
    let head = "";
    for (const word of ["four", "five", "six"]) {
      t.up.write("app.txt", t.up.read("app.txt").replaceAll(word, word.toUpperCase()));
      head = t.up.commit(`shout ${word}`);
    }
    t.pb(["sync"], { cwd: t.fork.path });
    t.fork.commit("Sync upstream");
    sh(["git", "push", "-q", origin, "HEAD:main"], { cwd: t.fork.path });
    sh(["git", "clone", "-q", "--depth", "1", "-b", "main", `file://${origin}`, "shallow"], { cwd: t.tmp });
    const shallow = join(t.tmp, "shallow");
    const commits = (): string => sh(["git", "rev-list", "--count", "--all"], { cwd: shallow }).stdout.trim();
    expect(commits()).toBe("1");
    // The sync commit skipped the hook, so the output is behind the pin, as the note says.
    expect(t.pb(["status"], { cwd: shallow }).stdout).toBe(
      "note      the output is behind the patchbook: app.txt differs from a build. Run `patchbook build`.\n"
      + `0 edits apply at upstream ${head.slice(0, 7)}; no problems\n`,
    );
    expect(t.pb(["build"], { cwd: shallow }).stdout).toContain(`from upstream ${head.slice(0, 7)}`);
    expect(commits()).toBe("2");
  });

  forkTest("sync leaves a conflict that status reports and build refuses", (t) => {
    t.recordFeature();
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("two", "deux"));
    t.up.commit("conflicting edit");
    t.pb(["sync"], { cwd: t.fork.path });
    const status = t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout;
    expect(status).toContain("conflict");
    t.pb(["build"], { cwd: t.fork.path, code: 1 });
  });

  for (const kind of ["replace"] as const) {
    forkTest(`the hook refuses markers in a ${kind} copy hidden by a later delete`, (t) => {
      t.recordFeature();
      const path = "app.txt";
      t.fork.write(".patchbook/changes/feature/CHANGE.md", t.fork.read(".patchbook/changes/feature/CHANGE.md").replace("- file app.txt", "- replace app.txt"));
      t.pb(["build"], { cwd: t.fork.path });
      t.fork.commit("replace app.txt");
      t.fork.write(".patchbook/changes/later/CHANGE.md", `# later\n\nintent: Remove the output file.\n\nedits:\n- delete ${path}\n`);
      appendFileSync(join(t.fork.path, ".patchbook/series"), "later\n");
      t.pb(["build"], { cwd: t.fork.path });
      t.fork.commit("later");
      const copy = `.patchbook/changes/feature/ours/${path}.pb`;
      t.fork.write(copy, "<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> upstream\n");
      t.fork.write("unrecorded.txt", "do not record this\n");
      sh(["git", "add", "-A"], { cwd: t.fork.path });
      const head = sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout;
      const index = sh(["git", "write-tree"], { cwd: t.fork.path }).stdout;
      const before = tree(t.fork.path);
      const commit = sh(["git", "commit", "-qm", "conflicted"], { cwd: t.fork.path, env: withHook(t), check: false });
      expect(commit.code).not.toBe(0);
      expect(commit.stderr).toContain(copy);
      expect(sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout).toBe(head);
      expect(sh(["git", "write-tree"], { cwd: t.fork.path }).stdout).toBe(index);
      expect(tree(t.fork.path)).toEqual(before);
    });
  }

  forkTest("the hook restores a new recording that introduces conflict markers", (t) => {
    t.fork.write("app.txt", "<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> upstream\n");
    sh(["git", "add", "app.txt"], { cwd: t.fork.path });
    const head = sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout;
    const index = sh(["git", "write-tree"], { cwd: t.fork.path }).stdout;
    const before = tree(t.fork.path);
    const commit = sh(["git", "commit", "-qm", "conflicted output"], { cwd: t.fork.path, env: { ...withHook(t), PATCHBOOK_INTENT: "Adapt app.txt." }, check: false });
    expect(commit.code).not.toBe(0);
    expect(commit.stderr).toContain("refusing this commit");
    expect(commit.stderr).toContain("  app.txt\n");
    expect(commit.stderr).not.toContain("adapt-app-txt");
    expect(commit.stdout).toBe("");
    expect(sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout).toBe(head);
    expect(sh(["git", "write-tree"], { cwd: t.fork.path }).stdout).toBe(index);
    expect(tree(t.fork.path)).toEqual(before);
  });

  caseTest("the hook records an edit to a file whose markers upstream already holds", (t) => {
    const fork = forkWith(t, { "doc.md": `intro\n${BLOCK}end\n` });
    fork.write("doc.md", `Intro\n${BLOCK}end\n`);
    sh(["git", "commit", "-qam", "capitalize"], { cwd: fork.path, env: { ...withHook(t), PATCHBOOK_INTENT: "Capitalize the intro." } });
    expect(committedFiles(fork)).toContain(".patchbook/changes/capitalize-the-intro/ours/doc.md.pb");
  });

  caseTest("the hook refuses an edit to a file with markers upstream holds when the edit adds a block", (t) => {
    const fork = forkWith(t, { "doc.md": `intro\n${BLOCK}end\n` });
    fork.write("doc.md", `intro\n${BLOCK}end\n${BLOCK}`);
    const commit = sh(["git", "commit", "-qam", "quote"], { cwd: fork.path, env: { ...withHook(t), PATCHBOOK_INTENT: "Quote a block." }, check: false });
    expect(commit.code).toBe(1);
    expect(commit.stderr).toContain("  doc.md\n");
  });

  caseTest("the hook commits a paragraph entry whose text holds the markers upstream holds", (t) => {
    const fork = forkWith(t, { "guide.md": `Use:\n${BLOCK}` });
    fork.write(".patchbook/blocks/guide.md.entries", entry(`Use this:\n${BLOCK.trimEnd()}`));
    sh(["git", "add", "-A"], { cwd: fork.path });
    sh(["git", "commit", "-qm", "scaffold"], { cwd: fork.path, env: withHook(t) });
    fork.write("app.txt", "one\nTWO\n");
    sh(["git", "commit", "-qam", "unrelated"], { cwd: fork.path, env: { ...withHook(t), PATCHBOOK_INTENT: "Shout two." } });
  });

  caseTest("the hook refuses a paragraph entry that adds a marker block to the paragraph", (t) => {
    const fork = forkWith(t, { "guide.md": `Use:\n${BLOCK}` });
    fork.write(".patchbook/blocks/guide.md.entries", entry(`Use:\n${BLOCK}${BLOCK.trimEnd()}`));
    sh(["git", "add", "-A"], { cwd: fork.path });
    const commit = sh(["git", "commit", "-qm", "quote"], { cwd: fork.path, env: withHook(t), check: false });
    expect(commit.code).toBe(1);
    expect(commit.stderr).toContain(".patchbook/blocks/guide.md.entries");
  });

  const syncedConflict = (t: Case) => {
    const fork = forkWith(t, { "doc.md": `intro\n${BLOCK}middle\nend\n` });
    fork.write("doc.md", "Intro\nmiddle\nEND-ours\n");
    sh(["git", "commit", "-qam", "drop the example"], { cwd: fork.path, env: { ...withHook(t), PATCHBOOK_INTENT: "Drop the example." } });
    const up = new Repo(join(t.tmp, "upstream"));
    up.write("doc.md", `intro\n${BLOCK}middle\nEND-theirs\n`);
    up.commit("reword the end");
    t.pb(["sync"], { cwd: fork.path });
    sh(["git", "add", "-A"], { cwd: fork.path });
    return fork;
  };

  caseTest("the hook refuses a synced conflict in a copy whose base holds upstream's marker block", (t) => {
    const fork = syncedConflict(t);
    const copy = ".patchbook/changes/drop-the-example/ours/doc.md.pb";
    const head = sh(["git", "rev-parse", "HEAD"], { cwd: fork.path }).stdout;
    const before = tree(fork.path);
    const commit = sh(["git", "commit", "-qm", "Sync upstream"], { cwd: fork.path, env: withHook(t), check: false });
    expect(commit.code).toBe(1);
    expect(commit.stderr).toContain(`  ${copy}\n`);
    expect(sh(["git", "rev-parse", "HEAD"], { cwd: fork.path }).stdout).toBe(head);
    expect(tree(fork.path)).toEqual(before);
    fork.write(copy, "Intro\nmiddle\nEND-both\n");
    sh(["git", "commit", "-qam", "Resolve upstream conflict"], { cwd: fork.path, env: withHook(t) });
    expect(committedFiles(fork)).toContain(copy);
    expect(fork.read("doc.md")).toBe("Intro\nmiddle\nEND-both\n");
    expect(t.pb(["status"], { cwd: fork.path }).stdout).toContain("no problems");
  });

  for (const report of ["deleted"] as const) {
    caseTest(`the hook counts marker lines in a synced copy when last-sync.json is ${report}`, (t) => {
      const fork = syncedConflict(t);
      if (report === "deleted") rmSync(join(fork.path, ".patchbook/last-sync.json"));
      else fork.write(".patchbook/last-sync.json", "not json\n");
      sh(["git", "commit", "-qm", "Sync upstream"], { cwd: fork.path, env: withHook(t) });
      expect(committedFiles(fork)).toContain(".patchbook/changes/drop-the-example/ours/doc.md.pb");
    });
  }

  for (const conflict of [true]) {
    forkTest(`the hook ${conflict ? "refuses" : "allows"} an off-series change ${conflict ? "with" : "without"} markers`, (t) => {
      t.recordFeature();
      t.fork.write(".patchbook/series", "");
      if (conflict) t.fork.write(".patchbook/changes/feature/ours/app.txt.pb", "<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> upstream\n");
      sh(["git", "add", "-A"], { cwd: t.fork.path });
      const head = sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout;
      const index = sh(["git", "write-tree"], { cwd: t.fork.path }).stdout;
      const before = tree(t.fork.path);
      const commit = sh(["git", "commit", "-qm", "off-series change"], { cwd: t.fork.path, env: withHook(t), check: false });
      expect(commit.code).toBe(conflict ? 1 : 0);
      if (conflict) {
        expect(commit.stderr).toContain(".patchbook/changes/feature/ours/app.txt.pb");
        expect(sh(["git", "rev-parse", "HEAD"], { cwd: t.fork.path }).stdout).toBe(head);
        expect(sh(["git", "write-tree"], { cwd: t.fork.path }).stdout).toBe(index);
        expect(tree(t.fork.path)).toEqual(before);
      }
    });
  }

  forkTest("sync names a file edit whose base copy is missing, changes nothing, and works again once they are back", (t) => {
    t.recordFeature();
    const book = join(t.fork.path, ".patchbook");
    const copy = join(book, "changes/feature/base/app.txt.pb");
    const saved = read(copy);
    rmSync(copy);
    t.up.write("app.txt", t.up.read("app.txt").replaceAll("six", "SIX"));
    t.up.commit("upstream edit");
    const before = snapshot(book);
    const failed = t.pb(["sync"], { cwd: t.fork.path, code: 1 });
    expect(failed.stderr).toContain("patchbook: can't sync upstream: change feature has no base copy of app.txt (.patchbook/changes/feature/base/app.txt.pb). ");
    expect(failed.stderr).toContain("Nothing was changed.");
    expect(failed.stderr).not.toContain("    at ");
    expect(snapshot(book)).toEqual(before);
    writeFileSync(copy, saved);
    t.pb(["sync"], { cwd: t.fork.path });
    expect(reportOf(t.fork.path).merged.map((m) => m.path)).toEqual(["app.txt"]);
    expect(t.pb(["status"], { cwd: t.fork.path }).stdout).toContain("no problems");
  });

  forkTest("sync reports an edited file upstream deleted as gone, with the file it moved to", (t) => {
    t.recordFeature();
    t.up.rm("app.txt");
    t.up.write("src/app.txt", "moved\n");
    t.up.commit("move");
    t.pb(["sync"], { cwd: t.fork.path });
    const report = reportOf(t.fork.path);
    expect(report.gone[0]!.maybe[0]).toBe("src/app.txt");
    expect(t.pb(["status"], { cwd: t.fork.path, code: 1 }).stdout).toContain("gone");
  });

  for (const [what, version, says] of [
    ["before versions", undefined, "has no version, so an older patchbook wrote it."],
  ] as const) {
    forkTest(`a last-sync.json from ${what} is refused by every command that reads it`, (t) => {
      t.recordFeature();
      t.up.write("app.txt", t.up.read("app.txt").replaceAll("six", "SIX"));
      t.up.commit("upstream edit");
      t.pb(["sync"], { cwd: t.fork.path });
      const path = join(t.fork.path, ".patchbook/last-sync.json");
      const { upstreams } = syncedAt(t.fork.path);
      writeFileSync(path, JSON.stringify({ version, upstreams: Object.fromEntries(upstreams.map(({ name, ...r }) => [name, r])) }, null, 2) + "\n");
      t.up.write("app.txt", t.up.read("app.txt").replaceAll("five", "FIVE"));
      t.up.commit("second edit");
      const before = tree(t.fork.path);
      for (const args of [["status", "--json"], ["sync"], ["upstream", "upstream", "--diff"]]) {
        const { stderr } = t.pb(args, { cwd: t.fork.path, code: 1 });
        expect(stderr).toContain(`patchbook: .patchbook/last-sync.json ${says} It only reports past syncs: delete it, and the next patchbook sync writes a new one.\n`);
      }
      expect(tree(t.fork.path)).toEqual(before);
    });
  }
});
