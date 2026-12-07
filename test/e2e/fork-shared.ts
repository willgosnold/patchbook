import { expect } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { sh, words } from "../helpers";
import { read, tree, ForkCase } from "../e2e-fixtures.ts";
import type { LastSync, SyncReport } from "../../src/api.ts";

export const syncedAt = (root: string): LastSync => JSON.parse(read(join(root, ".patchbook/last-sync.json")));
export const reportOf = (root: string, name = "upstream"): SyncReport => syncedAt(root).upstreams.find((r) => r.name === name)!;

export const intoKeptCommit = (t: ForkCase, ...args: string[]) =>
  sh(["git", "commit", "-qm", "into kept", ...args], { cwd: t.fork.path, env: { ...t.env, PATCHBOOK_HOOK: "1", PATCHBOOK_INTENT: "Shout two." }, check: false });

export const gitState = (t: ForkCase): string =>
  ["rev-parse HEAD", "ls-files -s", "diff --cached", "diff"].map((a) => sh(["git", ...a.split(" ")], { cwd: t.fork.path }).stdout).join("\n--\n");

export const BLOCK = "<<<<<<< ours\nx\n=======\ny\n>>>>>>> upstream\n";

export const entry = (patched: string) => {
  const upstream = `Use:\n${BLOCK.trimEnd()}`;
  const hash = createHash("sha256").update(upstream).digest("hex").slice(0, 12);
  return `=== entry ${hash}\nkind: policy\nrules: \nintent: Adapt the guide.\n--- upstream\n${upstream}\n--- patched\n${patched}\n`;
};

export const unlisted = (t: ForkCase, name: string): string => {
  const path = join(t.fork.path, ".patchbook/changes", name, "CHANGE.md");
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `# ${name}\n\nintent: Old intent.\n\nedits:\n- add old.txt\n`);
  sh(["git", "add", path], { cwd: t.fork.path });
  return path;
};

export const stale = (keys: string) => `intent   may be stale: ${keys} (the given intent is for the change being recorded). Edit them by hand to cover these edits\n`;

export const hookCommit = (t: ForkCase, args: string[], check = true) =>
  sh(["git", "commit", "-q", ...args], { cwd: t.fork.path, check, env: { ...t.env, PATCHBOOK_HOOK: "1" } });

export const committed = (t: ForkCase): string[] => words(sh(["git", "show", "--name-only", "--format=", "HEAD"], { cwd: t.fork.path }).stdout);

export const porcelain = (t: ForkCase): string => sh(["git", "status", "--porcelain"], { cwd: t.fork.path }).stdout;

export const syncAndBuild = (t: ForkCase) => {
  t.pb(["sync"], { cwd: t.fork.path });
  t.pb(["build"], { cwd: t.fork.path });
};

export const inHead = (t: ForkCase, ...paths: string[]): string => sh(["git", "ls-tree", "-r", "--name-only", "HEAD", "--", ...paths], { cwd: t.fork.path }).stdout;

export const shoutThenSync = (t: ForkCase, upstream: () => void) => {
  t.fork.write("app.txt", t.fork.read("app.txt").replaceAll("two", "TWO"));
  sh(["git", "add", "app.txt"], { cwd: t.fork.path });
  hookCommit(t, ["-m", "shout"]);
  upstream();
  t.up.commit("move app.txt");
  t.pb(["sync"], { cwd: t.fork.path });
};

export const headMode = (t: ForkCase, path: string): string => sh(["git", "ls-tree", "HEAD", path], { cwd: t.fork.path }).stdout.split(" ")[0]!;

/** Writes a change by hand and lists it in the series, with the ours copies of the files it adds or replaces. */
export const handChange = (t: ForkCase, name: string, intent: string, edits: string[], ours: Record<string, string> = {}): void => {
  const dir = join(t.fork.path, ".patchbook/changes", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "CHANGE.md"), `# ${name}\n\nintent: ${intent}\n\nedits:\n${edits.map((e) => `- ${e}\n`).join("")}`);
  for (const [path, text] of Object.entries(ours)) {
    mkdirSync(dirname(join(dir, "ours", `${path}.pb`)), { recursive: true });
    writeFileSync(join(dir, "ours", `${path}.pb`), text);
  }
  const series = join(t.fork.path, ".patchbook/series");
  writeFileSync(series, (existsSync(series) ? read(series) : "") + name + "\n");
};

export const changeText = (t: ForkCase, name: string): string => read(join(t.fork.path, ".patchbook/changes", name, "CHANGE.md"));

export const outputs = (t: ForkCase): Record<string, string> =>
  Object.fromEntries(Object.entries(tree(t.fork.path)).filter(([p]) => !p.startsWith(".patchbook/")));

export const without = (files: Record<string, string>, path: string): Record<string, string> =>
  Object.fromEntries(Object.entries(files).filter(([p]) => p !== path));

export const copiedApp = (t: ForkCase): void => {
  handChange(t, "second", "Copy the app.", ["copy app.txt -> app2.txt"]);
  t.pb(["build"], { cwd: t.fork.path });
  t.fork.commit("copy");
};

export const editedCopy = (t: ForkCase): void => {
  copiedApp(t);
  t.fork.write("app2.txt", t.fork.read("app2.txt").replace("six", "SIX"));
  expect(t.pb(["record", "copyedit", "--intent", "Shout six in the copy."], { cwd: t.fork.path }).stdout).toBe("file     app2.txt\n");
  t.pb(["build"], { cwd: t.fork.path });
  t.fork.commit("copyedit");
};

export const upstreamApp = (t: ForkCase, from: string, to: string): void => {
  t.up.write("app.txt", t.up.read("app.txt").replace(from, to));
  t.up.commit(to);
};

export const staged = (t: ForkCase): string[] => {
  sh(["git", "add", "-A"], { cwd: t.fork.path });
  const names = sh(["git", "diff", "--cached", "--name-only"], { cwd: t.fork.path }).stdout.split("\n").filter(Boolean);
  sh(["git", "reset", "-q"], { cwd: t.fork.path });
  return names;
};
