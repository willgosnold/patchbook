// Paths the other suites leave out: the codex provider, the first installed model CLI, a sync that fails
// partway, `check` before a pin, the hook inside another tool's pre-commit, and paragraph planning.

import { describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckJson, UpstreamCheck, UpstreamLock } from "../src/api.ts";
import { shellQuote as q } from "../src/lib/proc.ts";
import { Case, Repo, sh, words } from "./helpers";

const TIMEOUT = 120_000;

const read = (p: string): string => readFileSync(p, "utf8");
const checked = (stdout: string, name: string): UpstreamCheck => (JSON.parse(stdout) as CheckJson).upstreams.find((u) => u.name === name)!;
const lines = (text: string): string[] => text.split("\n").filter(Boolean);

/** A stand-in for a model CLI: it keeps its arguments and stdin under `logs`, counts its calls, then answers. */
function fakeCli(dir: string, name: string, logs: string, reply: string, code = 0, stderr = ""): void {
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, name);
  writeFileSync(fake, `#!/bin/sh
printf x >> ${q(join(logs, `${name}.calls`))}
printf '%s\\n' "$@" > ${q(join(logs, `${name}.args`))}
cat > ${q(join(logs, `${name}.prompt`))}
printf '%s\\n' ${q(reply)}
${stderr ? `printf '%s\\n' ${q(stderr)} >&2\n` : ""}exit ${code}
`);
  chmodSync(fake, 0o755);
}

const answer = (change: string, intent: string): string => JSON.stringify({ change, intent });

/** A case with no model settings from the environment, so each test sets the ones it means to use. */
class Sandbox extends Case {
  constructor() {
    super();
    for (const k of ["PATCHBOOK_PROVIDER", "PATCHBOOK_MODEL", "PATCHBOOK_EFFORT", "PATCHBOOK_INTENT"]) delete this.env[k];
  }

  get bin(): string {
    return join(this.tmp, "bin");
  }

  fake(name: string, reply: string, code = 0, stderr = ""): void {
    fakeCli(this.bin, name, this.tmp, reply, code, stderr);
  }

  args(name: string): string[] {
    return lines(read(join(this.tmp, `${name}.args`)));
  }

  called(name: string): boolean {
    return existsSync(join(this.tmp, `${name}.args`));
  }

  calls(name: string): number {
    return this.called(name) ? read(join(this.tmp, `${name}.calls`)).length : 0;
  }

  /** A PATH holding git, cat and these fake model CLIs, and nothing else. */
  pathWith(...names: string[]): string {
    const dir = join(this.tmp, `path-${names.join("-") || "none"}`);
    mkdirSync(dir, { recursive: true });
    for (const tool of ["git", "cat"]) symlinkSync(Bun.which(tool)!, join(dir, tool));
    for (const name of names) fakeCli(dir, name, this.tmp, answer(`from-${name}`, `${name} wrote this.`));
    return dir;
  }
}

/** A fork of an upstream with one file, ready for a hand edit. */
class Fork extends Sandbox {
  readonly up: Repo;
  readonly fork: Repo;

  constructor() {
    super();
    this.up = new Repo(join(this.tmp, "upstream"));
    this.up.write("app.txt", "one\ntwo\nthree\n");
    this.up.commit("start");
    this.pb(["clone", this.up.path, "fork"], { cwd: this.tmp });
    this.fork = new Repo(join(this.tmp, "fork"));
  }

  edit(): void {
    this.fork.write("app.txt", this.fork.read("app.txt").replaceAll("two", "TWO"));
  }

  record(args: string[] = [], code: number | null = 0) {
    return this.pb(["record", ...args], { cwd: this.fork.path, code });
  }

  /** Every change's name and CHANGE.md, to look for anything taken from a model answer. */
  changeText(): string {
    return this.changes().map((c) => `${c}\n${this.fork.read(`.patchbook/changes/${c}/CHANGE.md`)}`).join("\n");
  }

  changes(): string[] {
    const dir = join(this.fork.path, ".patchbook/changes");
    return existsSync(dir) ? readdirSync(dir).sort() : [];
  }
}

/** Two upstreams in the folder layout: `alpha` is followed from the start, `beta` is added by `trackBeta` or by hand. */
class Duo extends Sandbox {
  readonly alpha: Repo;
  readonly beta: Repo;
  readonly repo: Repo;

  constructor() {
    super();
    this.alpha = new Repo(join(this.tmp, "alpha-up"));
    this.alpha.write("a.md", "alpha\n");
    this.alpha.write("docs/b.md", "alpha docs\n");
    this.alpha.commit("start");
    this.beta = new Repo(join(this.tmp, "beta-up"));
    this.beta.write("c.md", "beta\n");
    this.beta.commit("start");
    this.repo = new Repo(join(this.tmp, "repo"));
    this.repo.write("README.md", "mine\n");
    this.repo.commit("start");
    this.pb(["init", "--upstream", this.alpha.path, "--name", "alpha", "--output-to", "out"], { cwd: this.repo.path });
  }

  get lockPath(): string {
    return join(this.repo.path, ".patchbook/upstream.lock");
  }

  lock(): Record<string, { commit: string; tree: string }> {
    const lock: UpstreamLock = JSON.parse(read(this.lockPath));
    return Object.fromEntries(lock.upstreams.map(({ name, ...pin }) => [name, pin]));
  }

  trackBeta(): void {
    this.pb(["track", "beta", this.beta.path, "--mount", "beta"], { cwd: this.repo.path });
  }

  /** Follow beta the way a hand edit of the config does, with no sync, so it has no pin. */
  followBetaByHand(): void {
    appendFileSync(join(this.repo.path, ".patchbook/config.toml"), `\n[[upstream]]\nname = "beta"\nremote = "${this.beta.path}"\nmount = "beta"\n`);
  }

  check(code: number) {
    return this.pb(["check"], { cwd: this.repo.path, code });
  }

  /** Both upstreams get a new commit. */
  moveBoth(): { alpha: string; beta: string } {
    this.alpha.write("a.md", "alpha moved\n");
    const alpha = this.alpha.commit("move alpha");
    this.beta.write("c.md", "beta moved\n");
    const beta = this.beta.commit("move beta");
    return { alpha, beta };
  }

  loseBeta(): void {
    renameSync(this.beta.path, `${this.beta.path}.gone`);
  }
}

function sandboxTest<T extends Case>(make: () => T, name: string, body: (t: T) => void): void {
  test(name, () => {
    const t = make();
    try {
      body(t);
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);
}

const forkTest = (name: string, body: (t: Fork) => void): void => sandboxTest(() => new Fork(), name, body);
const duoTest = (name: string, body: (t: Duo) => void): void => sandboxTest(() => new Duo(), name, body);
const docTest = (name: string, body: (t: Doc) => void): void => sandboxTest(() => new Doc(), name, body);

describe("the codex provider", () => {
  forkTest("record calls codex as configured and takes its name and intent from the answer", (t) => {
    t.env["PATCHBOOK_PROVIDER"] = "codex";
    t.fake("codex", answer("codex-shout", "Shout the second line."));
    t.edit();
    const out = t.record().stdout;
    const prompt = read(join(t.tmp, "codex.prompt"));
    expect(prompt).toContain("disk/app.txt");
    expect(prompt).toContain("-two\n+TWO");
    expect(prompt).toContain('Reply with only a JSON object: {"change": "<name>", "intent": "<intent>"}.');
    expect(out).toContain("codex-shout: Shout the second line.");
    expect(t.changes()).toEqual(["codex-shout"]);
    expect(t.fork.read(".patchbook/changes/codex-shout/CHANGE.md")).toContain("intent: Shout the second line.");
    expect(t.fork.read(".patchbook/series")).toContain("codex-shout");
    expect(t.called("claude")).toBe(false);
  });

  forkTest("a name given to record wins over the one codex picks", (t) => {
    t.env["PATCHBOOK_PROVIDER"] = "codex";
    t.fake("codex", JSON.stringify({ change: "codex-pick", intent: "Shout the second line." }));
    t.edit();
    t.record(["mine"]);
    expect(t.changes()).toEqual(["mine"]);
    expect(t.fork.read(".patchbook/changes/mine/CHANGE.md")).toContain("intent: Shout the second line.");
    expect(read(join(t.tmp, "codex.prompt"))).toContain('For these edits: they are a new change called mine. Write its intent in "intent".');
  });

  for (const reply of [
    "I could not decide.",
    answer("Not Kebab Case", "Shout."),
    '{"change": 5, "intent": "Shout."}',
    '{"intent": "Shout."}',
    '{"change": null, "intent": "Shout."}',
  ]) {
    forkTest(`an answer codex garbles (${reply}) is named in the note on patchbook's intent, and no change takes a name or intent from it`, (t) => {
      t.env["PATCHBOOK_PROVIDER"] = "codex";
      t.fake("codex", reply);
      t.edit();
      const out = t.record().stdout;
      expect(out).toContain("intent   by patchbook for edit-app-txt (codex didn't return a usable name and intent: codex's reply");
      expect(out).toContain(". To replace it, run `patchbook intent edit-app-txt` or edit its line to `intent: <yours>`");
      expect(t.called("codex")).toBe(true);
      expect(t.changes()).toEqual(["edit-app-txt"]);
      expect(t.fork.read(".patchbook/changes/edit-app-txt/CHANGE.md")).toContain("\nintent (by patchbook): Edits app.txt.\n");
      for (const taken of ["Not Kebab Case", "not-kebab-case", "codex-shout", "Shout."]) expect(t.changeText()).not.toContain(taken);
    });
  }
});

describe("the model CLI patchbook picks when no provider is set", () => {
  for (const [installed, picked] of [
    [["codex"], "codex"],
    [["claude", "codex"], "claude"],
  ] as const) {
    forkTest(`with ${installed.join(" and ")} installed, record uses ${picked}`, (t) => {
      t.env["PATH"] = t.pathWith(...installed);
      expect(t.pb(["config", "intent.provider"], { cwd: t.fork.path }).stdout).toMatch(new RegExp(`"${picked}" +default`));
      t.edit();
      t.record();
      expect(t.changes()).toEqual([`from-${picked}`]);
      expect(t.fork.read(`.patchbook/changes/from-${picked}/CHANGE.md`)).toContain(`intent: ${picked} wrote this.`);
      for (const name of installed) expect(t.called(name)).toBe(name === picked);
    });
  }
});

describe("a sync that fails partway", () => {
  duoTest("the upstream that can't be fetched is named, its pin stays, and the one before it is pinned", (t) => {
    t.trackBeta();
    const before = t.lock();
    const moved = t.moveBoth();
    t.loseBeta();
    const failed = t.pb(["sync"], { cwd: t.repo.path, code: 1 });
    expect(failed.stderr).toContain(t.beta.path);
    expect(failed.stdout).toContain("alpha: pinned");
    expect(t.lock()["alpha"]!.commit).toBe(moved.alpha);
    expect(t.lock()["beta"]).toEqual(before["beta"]!);
    expect(t.pb(["status"], { cwd: t.repo.path }).stdout).toContain("no problems");
  });
});

describe("check before a pin", () => {
  duoTest("an upstream followed but never synced counts as moved, and everything it ships as added", (t) => {
    t.followBetaByHand();
    const lock = read(t.lockPath);
    const head = sh(["git", "rev-parse", "HEAD"], { cwd: t.beta.path }).stdout.trim();
    const r = t.check(10);
    const report: CheckJson = JSON.parse(r.stdout);
    expect(report.moved).toBe(true);
    expect(checked(r.stdout, "alpha")).toMatchObject({ pinned: t.lock()["alpha"]!.commit, moved: false, files: [] });
    expect(checked(r.stdout, "beta")).toMatchObject({ pinned: null, head, moved: true, files: ["added beta/c.md"] });
    expect(report.upstreams.map((u) => u.name)).toEqual(["alpha", "beta"]);
    expect(read(t.lockPath)).toBe(lock);
    expect(existsSync(join(t.repo.path, ".patchbook/last-sync.json"))).toBe(false);
  });

  duoTest("an upstream with no pin that can't be reached is named, and its entry has an empty head", (t) => {
    t.followBetaByHand();
    t.loseBeta();
    const failed = t.check(1);
    expect(failed.stderr).toStartWith(`patchbook: upstream beta: git ls-remote "${t.beta.path}" refs/heads/main failed:\n`);
    expect(checked(failed.stdout, "beta")).toEqual({ name: "beta", pinned: null, head: "", moved: false, files: [], refused: failed.stderr.slice("patchbook: ".length, -1) });
    expect(checked(failed.stdout, "alpha")).toEqual({ name: "alpha", pinned: t.lock()["alpha"]!.commit, head: t.lock()["alpha"]!.commit, moved: false, files: [] });
  });
});

describe("check when one upstream can't be reached", () => {
  duoTest("an upstream ls-remote can't reach keeps its pin as head, and the other's move is still reported", (t) => {
    t.trackBeta();
    const pin = t.lock()["beta"]!.commit;
    t.moveBoth();
    t.loseBeta();
    const r = t.check(1);
    expect(r.stderr).toMatch(/^patchbook: upstream beta: git ls-remote "[^"]*beta-up" refs\/heads\/main failed:\n/);
    expect(r.stderr).not.toContain("    at ");
    const report: CheckJson = JSON.parse(r.stdout);
    expect(report).toMatchObject({ version: 2, moved: true });
    expect(checked(r.stdout, "alpha")).not.toHaveProperty("refused");
    expect(checked(r.stdout, "alpha")).toMatchObject({ moved: true, files: ["changed a.md"] });
    expect(checked(r.stdout, "beta")).toEqual({ name: "beta", pinned: pin, head: pin, moved: false, files: [], refused: r.stderr.slice("patchbook: ".length, -1) });
  });

  duoTest("an upstream whose head can't be fetched reports that head as moved, with no files", (t) => {
    t.trackBeta();
    const pin = t.lock()["beta"]!.commit;
    const moved = t.moveBoth();
    rmSync(join(t.beta.path, ".git/objects", moved.beta.slice(0, 2), moved.beta.slice(2)));
    const r = t.check(1);
    expect(r.stderr).toMatch(new RegExp(`^patchbook: upstream beta: git fetch "[^"]*beta-up" ${moved.beta} failed:\n`));
    expect(checked(r.stdout, "alpha")).toMatchObject({ moved: true, files: ["changed a.md"] });
    expect(checked(r.stdout, "beta")).toEqual({ name: "beta", pinned: pin, head: moved.beta, moved: true, files: [], refused: r.stderr.slice("patchbook: ".length, -1) });
  });
});

describe("the hook inside another tool's pre-commit", () => {
  const otherHook = (t: Fork): string => `#!/bin/sh
echo "other tool: lint" >> ${q(join(t.tmp, "other-tool.log"))}
patchbook hook run || exit $?
git diff --cached --name-only > ${q(join(t.tmp, "staged.txt"))}
`;

  const install = (t: Fork): { hook: string; script: string } => {
    const hook = join(t.fork.path, ".git/hooks/pre-commit");
    const script = otherHook(t);
    writeFileSync(hook, script);
    chmodSync(hook, 0o755);
    return { hook, script };
  };

  const commit = (t: Fork, hookOn: "0" | "1") =>
    sh(["git", "commit", "-qam", "shout"], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: hookOn } });

  forkTest("both run: the other tool's work, then a record and a build that are staged into the commit", (t) => {
    const { hook, script } = install(t);
    t.edit();
    commit(t, "1");
    expect(lines(read(join(t.tmp, "other-tool.log")))).toEqual(["other tool: lint"]);
    expect(lines(read(join(t.tmp, "staged.txt")))).toEqual(expect.arrayContaining(["app.txt", ".patchbook/changes/shout/CHANGE.md", ".patchbook/build.lock"]));
    const files = words(sh(["git", "show", "--name-only", "--format=", "HEAD"], { cwd: t.fork.path }).stdout);
    expect(files).toEqual(expect.arrayContaining(["app.txt", ".patchbook/changes/shout/CHANGE.md", ".patchbook/build.lock"]));
    expect(t.fork.read(".patchbook/changes/shout/CHANGE.md")).toContain("intent: Shout the second line.");
    expect(sh(["git", "status", "--porcelain"], { cwd: t.fork.path }).stdout).toBe("");
    expect(read(hook)).toBe(script);
  });
});

/** A folder-layout repo over an upstream guide with five paragraphs, one of which names Cursor and is patched. */
class Doc extends Sandbox {
  readonly repo: Repo;
  readonly entries: string;

  constructor() {
    super();
    const up = new Repo(join(this.tmp, "upstream"));
    up.write("guide.md", "# Guide\n\nOpen Cursor and say hello.\n\nThen wave.\n\nThen sit.\n\nBye.\n");
    up.commit("start");
    this.repo = new Repo(join(this.tmp, "repo"));
    this.repo.write("README.md", "mine\n");
    this.repo.commit("start");
    this.pb(["init", "--upstream", up.path, "--name", "docs", "--output-to", "out"], { cwd: this.repo.path });
    appendFileSync(join(this.repo.path, ".patchbook/config.toml"), String.raw`
[[check]]
name = "cursor"
files = ["**/*.md"]
pattern = '\bCursor\b'
`);
    this.pb(["scaffold"], { cwd: this.repo.path });
    this.entries = join(this.repo.path, ".patchbook/blocks/guide.md.entries");
    const text = read(this.entries).replaceAll("rules: \nintent: \n", "rules: t3\nintent: Speak T3.\n");
    writeFileSync(this.entries, `${text.split("--- patched\n")[0]!}--- patched\nOpen T3 and say hello.\n`);
    this.pb(["build"], { cwd: this.repo.path });
  }

  get guide(): string {
    return "out/guide.md";
  }

  edit(old: string, repl: string): void {
    this.repo.write(this.guide, this.repo.read(this.guide).replaceAll(old, repl));
  }

  record(args: string[] = []) {
    return this.pb(["record", ...args], { cwd: this.repo.path });
  }

  changes(): string[] {
    const dir = join(this.repo.path, ".patchbook/changes");
    return existsSync(dir) ? readdirSync(dir).sort() : [];
  }
}

describe("planning paragraph edits", () => {
  docTest("an edit to a patched paragraph updates its entry, keeps its kind, and has the model write its intent again, in one call", (t) => {
    const label = `guide.md [${/^=== entry (\S+)$/m.exec(read(t.entries))![1]}]`;
    t.fake("claude", JSON.stringify({ change: null, intents: { [label]: "Speak T3, and smile." } }));
    t.edit("Open T3 and say hello.", "Open T3 and say hello. Smile.");
    const out = t.record().stdout;
    expect(out).toContain(`entry    ${label} updated\nintent   ${label}: Speak T3, and smile.\n`);
    expect(read(t.entries)).toContain("kind: translation\nrules: t3\nintent: Speak T3, and smile.\n");
    expect(t.calls("claude")).toBe(1);
    const prompt = read(join(t.tmp, "claude.prompt"));
    expect(prompt).toContain("Speak T3.");
    expect(prompt).toContain("-Open Cursor and say hello.\n+Open T3 and say hello. Smile.\n");
    expect(read(t.entries)).toContain("--- patched\nOpen T3 and say hello. Smile.\n");
    expect(t.changes()).toEqual([]);
    t.pb(["build"], { cwd: t.repo.path });
    expect(t.repo.read(t.guide)).toContain("Open T3 and say hello. Smile.");
  });

  docTest("an edit across two neighbouring paragraphs goes into the first one's entry and empties the second's", (t) => {
    t.edit("Then wave.\n\nThen sit.", "Then wave and sit.");
    const out = t.record(["--intent", "Merge the last two steps."]).stdout;
    expect(out.match(/entry +guide\.md \[[0-9a-f]{12}\] added/g)).toHaveLength(2);
    const entries = read(t.entries);
    expect(entries).toContain("kind: policy\nrules: \nintent: Merge the last two steps.\n--- upstream\nThen wave.\n--- patched\nThen wave and sit.\n");
    expect(entries.endsWith("kind: policy\nrules: \nintent: Merge the last two steps.\n--- upstream\nThen sit.\n--- patched\n")).toBe(true);
    expect(entries).toContain("--- patched\nOpen T3 and say hello.\n");
    const edited = t.repo.read(t.guide);
    t.pb(["build"], { cwd: t.repo.path });
    expect(t.repo.read(t.guide)).toBe(edited);
    expect(t.pb(["status"], { cwd: t.repo.path }).stdout).toContain("no problems");
  });

  docTest("an edit to a paragraph upstream wrote gets a new entry with the model's intent", (t) => {
    t.edit("Then wave.", "Then wave twice.");
    const out = t.record().stdout;
    expect(out).toContain("intent: Shout the second line.");
    expect(read(t.entries)).toContain("kind: policy\nrules: \nintent: Shout the second line.\n--- upstream\nThen wave.\n--- patched\nThen wave twice.\n");
    expect(read(join(t.tmp, "prompt.txt"))).toContain("upstream/guide.md");
    expect(t.changes()).toEqual([]);
  });

  docTest("a paragraph put back as upstream wrote it loses its entry", (t) => {
    t.edit("Open T3 and say hello.", "Open Cursor and say hello.");
    const out = t.record().stdout;
    expect(out).toMatch(/entry +guide\.md \[[0-9a-f]{12}\] removed: the paragraph is upstream's again/);
    expect(existsSync(t.entries)).toBe(false);
  });

  for (const [what, old, repl] of [
    ["an extra blank line added between two paragraphs", "Then wave.\n\nThen sit.", "Then wave.\n\n\nThen sit."],
  ] as const) {
    docTest(`${what} doesn't map onto whole paragraphs, so record skips the file and changes no entry`, (t) => {
      const entries = read(t.entries);
      t.edit(old, repl);
      const out = t.record().stdout;
      expect(out).toContain("skipped  guide.md: the edit doesn't map onto whole paragraphs; edit its block entries directly");
      expect(read(t.entries)).toBe(entries);
      expect(t.changes()).toEqual([]);
    });
  }

  docTest("a file that stops being text is skipped, and its entries stay as they were", (t) => {
    const entries = read(t.entries);
    writeFileSync(join(t.repo.path, t.guide), Buffer.from([0x23, 0x00, 0x01, 0x02, 0x0a]));
    const out = t.record().stdout;
    expect(out).toContain("skipped  guide.md: it isn't text");
    expect(read(t.entries)).toBe(entries);
    expect(t.changes()).toEqual([]);
  });
});
