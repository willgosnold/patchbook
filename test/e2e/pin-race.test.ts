import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CMD, Case, Repo, TIMEOUT, isRoot, sh, words } from "../helpers";
import { gc, lockPin, read } from "../e2e-fixtures.ts";

const inStore = (store: string, commit: string): boolean => sh(["git", "cat-file", "-e", `${commit}^{commit}`], { cwd: store, check: false }).code === 0;

const folderRepo = (t: Case, name: string, lib: Repo): Repo => {
  const repo = new Repo(join(t.tmp, name));
  repo.write("README.md", "mine\n");
  repo.commit("start");
  t.pb(["init", "--upstream", lib.path, "--name", "lib", "--output-from", "", "--output-to", "out"], { cwd: repo.path });
  return repo;
};

const pinOf = (repo: Repo, name = "lib"): string => lockPin(read(join(repo.path, ".patchbook/upstream.lock")), name).commit;

/**
 * Runs patchbook with a git that stops once it has written the store reference for `commit`, until the test lets it go,
 * so another run can pin the same commit while this one is still going.
 */
const pausedRun = async (t: Case, cwd: string, args: string[], commit: string, meanwhile: () => void): Promise<{ code: number | null; stderr: string }> => {
  const bin = join(t.tmp, "paused-bin");
  mkdirSync(bin, { recursive: true });
  const [paused, go] = [join(t.tmp, "paused"), join(t.tmp, "go")];
  const git = sh(["sh", "-c", "command -v git"], { cwd: t.tmp }).stdout.trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh
case "$*" in
  *"update-ref refs/"*" ${commit}")
    if [ ! -e '${paused}' ]; then
      '${git}' "$@"; code=$?
      touch '${paused}'
      while [ ! -e '${go}' ]; do sleep 0.05; done
      exit $code
    fi;;
esac
exec '${git}' "$@"
`, { mode: 0o755 });
  const p = Bun.spawn([...CMD, ...args], { cwd, env: { ...t.env, PATH: `${bin}:${t.env["PATH"]}` }, stdout: "ignore", stderr: "pipe" });
  const stderr = new Response(p.stderr).text();
  try {
    for (const deadline = Date.now() + 60_000; !existsSync(paused); await Bun.sleep(20)) {
      if (Date.now() > deadline || p.exitCode !== null) throw new Error(`the run never wrote a reference for ${commit}: ${await stderr}`);
    }
    meanwhile();
  } finally {
    writeFileSync(go, "");
  }
  return { code: await p.exited, stderr: await stderr };
};

/** The other repo's pin survives a gc of the store and reads with upstream gone, so nothing but the store holds it. */
const expectKept = (t: Case, other: Repo, commit: string, lib: Repo): void => {
  expect(pinOf(other)).toBe(commit);
  const stores = readdirSync(join(t.tmp, "store/upstreams")).map((d) => join(t.tmp, "store/upstreams", d));
  const store = stores.find((s) => inStore(s, commit))!;
  gc(store);
  expect(inStore(store, commit)).toBe(true);
  rmSync(lib.path, { recursive: true });
  expect(words(t.pb(["upstream", "lib"], { cwd: other.path }).stdout)).toEqual(["a.txt"]);
};

describe.skipIf(isRoot)("a failed run keeps a pin another repo made meanwhile", () => {
  test("a sync that fails after another repo pinned the same commit", async () => {
    const t = new Case();
    try {
      const lib = new Repo(join(t.tmp, "lib"));
      lib.write("a.txt", "one\n");
      lib.commit("one");
      const [one, two] = [folderRepo(t, "one", lib), folderRepo(t, "two", lib)];
      lib.write("a.txt", "two\n");
      const head = lib.commit("two");
      const lock = join(one.path, ".patchbook/upstream.lock");
      const failed = await pausedRun(t, one.path, ["sync"], head, () => {
        sh(["chmod", "a-w", lock], { cwd: t.tmp });
        t.pb(["sync"], { cwd: two.path });
      });
      sh(["chmod", "u+w", lock], { cwd: t.tmp });
      expect(failed.code).toBe(1);
      expect(pinOf(one)).not.toBe(head);
      expectKept(t, two, head, lib);
    } finally {
      sh(["chmod", "-R", "u+w", t.tmp], { cwd: t.tmp, check: false });
      t.cleanup();
    }
  }, TIMEOUT);

  test("a track that fails after another repo pinned the same commit", async () => {
    const t = new Case();
    try {
      const base = new Repo(join(t.tmp, "base"));
      base.write("b.txt", "base\n");
      base.commit("base");
      const lib = new Repo(join(t.tmp, "lib"));
      lib.write("a.txt", "one\n");
      const head = lib.commit("one");
      const [one, two] = ["one", "two"].map((name) => {
        const repo = new Repo(join(t.tmp, name));
        repo.write("README.md", "mine\n");
        repo.commit("start");
        t.pb(["init", "--upstream", base.path, "--name", "base", "--output-from", "", "--output-to", "out"], { cwd: repo.path });
        return repo;
      }) as [Repo, Repo];
      const config = join(one.path, ".patchbook/config.toml");
      const failed = await pausedRun(t, one.path, ["track", "lib", lib.path], head, () => {
        sh(["chmod", "a-w", config], { cwd: t.tmp });
        t.pb(["track", "lib", lib.path], { cwd: two.path });
      });
      sh(["chmod", "u+w", config], { cwd: t.tmp });
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("permission denied");
      expect(read(config)).not.toContain("lib");
      expectKept(t, two, head, lib);
    } finally {
      sh(["chmod", "-R", "u+w", t.tmp], { cwd: t.tmp, check: false });
      t.cleanup();
    }
  }, TIMEOUT);
});

describe("a store from an older patchbook", () => {
  /** Lay the store out as older patchbooks did: one refs/pins/ ref per pin, nothing else. */
  const oldLayout = (store: string): string[] => {
    const pinned = words(sh(["git", "for-each-ref", "--format=%(objectname)", "refs/patchbook/pins"], { cwd: store }).stdout);
    for (const ref of words(sh(["git", "for-each-ref", "--format=%(refname)"], { cwd: store }).stdout)) sh(["git", "update-ref", "-d", ref], { cwd: store });
    for (const commit of pinned) sh(["git", "update-ref", `refs/pins/${commit}`, commit], { cwd: store });
    return pinned;
  };

  const twoRepos = (t: Case) => {
    const lib = new Repo(join(t.tmp, "lib"));
    lib.write("a.txt", "one\n");
    const first = lib.commit("one");
    const repos = [folderRepo(t, "one", lib), folderRepo(t, "two", lib)] as const;
    const store = readdirSync(join(t.tmp, "store/upstreams")).map((d) => join(t.tmp, "store/upstreams", d))[0]!;
    return { lib, first, repos, store };
  };

  test("keeps its pins through gc, reads them and syncs past them", () => {
    const t = new Case();
    try {
      const { lib, first, repos: [one, two], store } = twoRepos(t);
      expect(oldLayout(store)).toEqual([first]);
      gc(store);
      expect(inStore(store, first)).toBe(true);
      lib.write("a.txt", "two\n");
      const head = lib.commit("two");
      t.pb(["sync"], { cwd: one.path });
      expect(pinOf(one)).toBe(head);
      gc(store);
      expect(inStore(store, first)).toBe(true);
      rmSync(lib.path, { recursive: true });
      expect(words(t.pb(["upstream", "lib"], { cwd: two.path }).stdout)).toEqual(["a.txt"]);
      expect(t.pb(["upstream", "lib", "a.txt"], { cwd: one.path }).stdout).toBe("two\n");
      expect(sh(["git", "rev-parse", `refs/pins/${first}`], { cwd: store }).stdout.trim()).toBe(first);
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);

  test.skipIf(isRoot)("reads a pin it holds under the old name without a warning when the new ref cannot be written", () => {
    const t = new Case();
    try {
      const { first, repos: [one], store } = twoRepos(t);
      oldLayout(store);
      mkdirSync(join(store, "refs/patchbook"), { recursive: true });
      writeFileSync(join(store, "refs/patchbook/pins"), "");
      const read = t.pb(["upstream", "lib"], { cwd: one.path });
      expect(read.stderr).toBe("");
      expect(sh(["git", "rev-parse", `refs/pins/${first}`], { cwd: store }).stdout.trim()).toBe(first);
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);

  test("a pin survives an older patchbook's failed run dropping its refs/pins/ ref", () => {
    const t = new Case();
    try {
      const { lib, repos: [one], store } = twoRepos(t);
      lib.write("a.txt", "two\n");
      const head = lib.commit("two");
      t.pb(["sync"], { cwd: one.path });
      sh(["git", "update-ref", "-d", `refs/pins/${head}`], { cwd: store });
      gc(store);
      expect(inStore(store, head)).toBe(true);
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);
});

describe("a failed run that shares its commit with nobody", () => {
  test.skipIf(isRoot)("leaves no reference behind, and a later run keeps the commit", () => {
    const t = new Case();
    try {
      const lib = new Repo(join(t.tmp, "lib"));
      lib.write("a.txt", "one\n");
      lib.commit("one");
      const one = folderRepo(t, "one", lib);
      const store = readdirSync(join(t.tmp, "store/upstreams")).map((d) => join(t.tmp, "store/upstreams", d))[0]!;
      lib.write("a.txt", "two\n");
      const head = lib.commit("two");
      const lock = join(one.path, ".patchbook/upstream.lock");
      sh(["chmod", "a-w", lock], { cwd: t.tmp });
      try {
        t.pb(["sync"], { cwd: one.path, code: 1 });
      } finally {
        sh(["chmod", "u+w", lock], { cwd: t.tmp });
      }
      expect(sh(["git", "for-each-ref", "--points-at", head], { cwd: store }).stdout).toBe("");
      t.pb(["sync"], { cwd: one.path });
      expect(sh(["git", "for-each-ref", "--format=%(refname)", "--points-at", head], { cwd: store }).stdout.trim()).toBe(`refs/patchbook/pins/${head}`);
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);
});

describe("a sync killed after it wrote the pin", () => {
  test("keeps that pin when a later track recovers it and then fails", () => {
    const t = new Case();
    try {
      const lib = new Repo(join(t.tmp, "lib"));
      lib.write("a.txt", "one\n");
      lib.commit("one");
      const one = folderRepo(t, "one", lib);
      lib.write("a.txt", "two\n");
      const head = lib.commit("two");
      const bin = join(t.tmp, "kill-bin");
      mkdirSync(bin, { recursive: true });
      const git = sh(["sh", "-c", "command -v git"], { cwd: t.tmp }).stdout.trim();
      writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *"update-ref refs/patchbook/pins/${head}"*) kill -9 $PPID; exit 1;; esac\nexec '${git}' "$@"\n`, { mode: 0o755 });
      const path = t.env["PATH"]!;
      t.env["PATH"] = `${bin}:${path}`;
      expect(t.pb(["sync"], { cwd: one.path, code: null }).code).not.toBe(0);
      t.env["PATH"] = path;
      expect(pinOf(one)).toBe(head);
      expect(existsSync(join(one.path, ".patchbook/sync-lib"))).toBe(true);
      const other = new Repo(join(t.tmp, "other"));
      other.write("b.txt", "b\n");
      other.commit("b");
      t.pb(["track", "other", other.path, "--branch", "nosuch"], { cwd: one.path, code: 1 });
      const store = readdirSync(join(t.tmp, "store/upstreams")).map((d) => join(t.tmp, "store/upstreams", d)).find((s) => inStore(s, head))!;
      gc(store);
      expect(inStore(store, head)).toBe(true);
      rmSync(lib.path, { recursive: true });
      expect(t.pb(["upstream", "lib", "a.txt"], { cwd: one.path }).stdout).toBe("two\n");
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);
});
