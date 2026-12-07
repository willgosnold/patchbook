import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Case, Repo, TIMEOUT, sh } from "../helpers";
import { checkedUpstream, tree, withPin } from "../e2e-fixtures.ts";

/** A commit on top of `up`'s head whose tree also holds a blob, or a submodule, at `path`, given as bytes. Only `git mktree` stores
 * a name that isn't UTF-8 on every filesystem, or a part git reads as `.git`. */
function withBlobAt(t: Case, up: Repo, path: Buffer, submodule = false): void {
  const git = (args: string[], input: Buffer = Buffer.alloc(0)): string => {
    const r = Bun.spawnSync(["git", ...args], { cwd: up.path, env: t.env, stdin: input, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  };
  const blob = git(["hash-object", "-w", "--stdin"], Buffer.from("x\n"));
  const parts: Buffer[] = [];
  for (let at = 0; ; ) {
    const slash = path.indexOf(0x2f, at);
    parts.push(path.subarray(at, slash < 0 ? undefined : slash));
    if (slash < 0) break;
    at = slash + 1;
  }
  const leaf = submodule ? `160000 commit ${git(["rev-parse", "HEAD"])}` : `100644 blob ${blob}`;
  const entry = (rest: Buffer[]): Buffer => rest.length === 1
    ? Buffer.concat([Buffer.from(`${leaf}\t`), rest[0]!])
    : Buffer.concat([Buffer.from(`040000 tree ${git(["mktree", "-z"], Buffer.concat([entry(rest.slice(1)), Buffer.from([0])]))}\t`), rest[0]!]);
  const listed = Bun.spawnSync(["git", "ls-tree", "-z", "HEAD"], { cwd: up.path, env: t.env, stdout: "pipe" }).stdout;
  const treeId = git(["mktree", "-z"], Buffer.concat([Buffer.from(listed), entry(parts), Buffer.from([0])]));
  git(["update-ref", "refs/heads/main", git(["commit-tree", treeId, "-p", "HEAD", "-m", "odd name"])]);
}

const KINDS = [
  { kind: "a file name that isn't UTF-8", path: Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74, 0x78, 0x74]), shown: '"bad\\377.txt", a file name that isn\'t UTF-8' },
  { kind: "a part git reads as .git", path: Buffer.from(".GIT/x"), shown: ".GIT/x, which git reads as .git" },
];

const upstreamAt = (t: Case, name: string): Repo => {
  const up = new Repo(join(t.tmp, name));
  up.write("a.txt", "a\n");
  up.commit("start");
  return up;
};

for (const { kind, path, shown } of KINDS) {
  test(`clone refuses an upstream with ${kind}, and removes only the folder it made`, () => {
    const t = new Case();
    try {
      const up = upstreamAt(t, "up");
      withBlobAt(t, up, path);
      const refused = t.pb(["clone", up.path, "fork"], { cwd: t.tmp, code: 1 });
      expect(refused.stderr).toStartWith(`patchbook: upstream up holds ${shown}`);
      expect(refused.stderr).not.toContain("TypeError");
      expect(refused.stderr).not.toContain("invalid path");
      expect(existsSync(join(t.tmp, "fork"))).toBe(false);

      mkdirSync(join(t.tmp, "kept"));
      writeFileSync(join(t.tmp, "kept/mine.txt"), "mine\n");
      const nested = t.pb(["clone", up.path, "kept/fork"], { cwd: t.tmp, code: 1 });
      expect(nested.stderr).toStartWith(`patchbook: upstream up holds ${shown}`);
      expect(tree(join(t.tmp, "kept"))).toEqual({ "mine.txt": "mine\n" });
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);
}

const [notUtf8] = KINDS;
const { path: badName, shown: badShown } = notUtf8!;

test("init refuses an upstream with a file name that isn't UTF-8 and writes nothing", () => {
  const t = new Case();
  try {
    const up = upstreamAt(t, "up");
    withBlobAt(t, up, badName);
    const repo = upstreamAt(t, "adapted");
    const before = tree(repo.path);
    const refused = t.pb(["init", "--upstream", up.path, "--output-to", "out"], { cwd: repo.path, code: 1 });
    expect(refused.stderr).toStartWith(`patchbook: upstream up holds ${badShown}`);
    expect(tree(repo.path)).toEqual(before);
  } finally {
    t.cleanup();
  }
}, TIMEOUT);

test("init of a fork refuses an upstream with a file name that isn't UTF-8 and writes nothing", () => {
  const t = new Case();
  try {
    const up = upstreamAt(t, "up");
    withBlobAt(t, up, badName);
    sh(["git", "clone", "-q", "--no-checkout", up.path, "mine"], { cwd: t.tmp });
    const mine = join(t.tmp, "mine");
    const before = tree(mine);
    const refused = t.pb(["init", "--upstream", up.path], { cwd: mine, code: 1 });
    expect(refused.stderr).toStartWith(`patchbook: upstream up holds ${badShown}`);
    expect(tree(mine)).toEqual(before);
  } finally {
    t.cleanup();
  }
}, TIMEOUT);

test("track refuses an upstream with a file name that isn't UTF-8 and writes nothing", () => {
  const t = new Case();
  try {
    const up = upstreamAt(t, "up");
    t.pb(["clone", up.path, "fork"], { cwd: t.tmp });
    const fork = join(t.tmp, "fork");
    const extra = upstreamAt(t, "extra");
    withBlobAt(t, extra, badName);
    const before = tree(fork);
    const refused = t.pb(["track", "extra", extra.path], { cwd: fork, code: 1 });
    expect(refused.stderr).toStartWith(`patchbook: upstream extra holds ${badShown}`);
    expect(tree(fork)).toEqual(before);
  } finally {
    t.cleanup();
  }
}, TIMEOUT);

test("check and sync refuse an upstream head with a file name that isn't UTF-8, and check still reports the other upstreams", () => {
  const t = new Case();
  try {
    const up = upstreamAt(t, "up");
    t.pb(["clone", up.path, "fork"], { cwd: t.tmp });
    const fork = join(t.tmp, "fork");
    const extra = upstreamAt(t, "extra");
    t.pb(["track", "extra", extra.path], { cwd: fork });
    sh(["git", "add", "-A"], { cwd: fork });
    sh(["git", "commit", "-q", "-m", "track extra"], { cwd: fork, env: { ...t.env, PATCHBOOK_HOOK: "0" } });
    up.write("b.txt", "b\n");
    up.commit("b");
    withBlobAt(t, extra, badName);
    const refusal = `upstream extra holds ${badShown}`;

    const checked = t.pb(["check"], { cwd: fork, code: 1 });
    expect(checked.stderr).toStartWith(`patchbook: ${refusal}`);
    expect(checkedUpstream(checked.stdout, "up")).toMatchObject({ moved: true, files: ["added b.txt"] });
    expect(checkedUpstream(checked.stdout, "extra")).toMatchObject({ moved: true, files: [], refused: expect.stringContaining(refusal) });

    const before = tree(fork);
    const synced = t.pb(["sync", "extra"], { cwd: fork, code: 1 });
    expect(synced.stderr).toStartWith(`patchbook: ${refusal}`);
    expect(tree(fork)).toEqual(before);
  } finally {
    t.cleanup();
  }
}, TIMEOUT);

test("upstream refuses a pin with a file name that isn't UTF-8", () => {
  const t = new Case();
  try {
    const up = upstreamAt(t, "up");
    t.pb(["clone", up.path, "fork"], { cwd: t.tmp });
    const fork = join(t.tmp, "fork");
    withBlobAt(t, up, badName);
    const commit = sh(["git", "rev-parse", "HEAD"], { cwd: up.path }).stdout.trim();
    const lock = join(fork, ".patchbook/upstream.lock");
    writeFileSync(lock, withPin(readFileSync(lock, "utf8"), { name: "up", commit, tree: sh(["git", "rev-parse", `${commit}^{tree}`], { cwd: up.path }).stdout.trim() }));
    const refused = t.pb(["upstream", "up"], { cwd: fork, code: 1 });
    expect(refused.stderr).toStartWith(`patchbook: upstream up holds ${badShown}`);
  } finally {
    t.cleanup();
  }
}, TIMEOUT);

test("clone still refuses a submodule that is .patchbook on macOS and Windows, and removes the folder it made", () => {
  const t = new Case();
  try {
    const up = upstreamAt(t, "up");
    withBlobAt(t, up, Buffer.from(".PATCHBOOK"), true);
    const refused = t.pb(["clone", up.path, "fork"], { cwd: t.tmp, code: 1 });
    expect(refused.stderr).toContain('upstream has ".PATCHBOOK", which is .patchbook on macOS and Windows');
    expect(existsSync(join(t.tmp, "fork"))).toBe(false);
  } finally {
    t.cleanup();
  }
}, TIMEOUT);
