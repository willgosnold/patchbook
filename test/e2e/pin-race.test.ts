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
