import { expect } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Case, Repo, sh } from "../helpers";
import { read, lockPin, VendorCase } from "../e2e-fixtures.ts";

export const pinOf = (t: { repo: Repo }): string => lockPin(read(join(t.repo.path, ".patchbook/upstream.lock")), "plugin").commit;

export const inStore = (store: string, commit: string): boolean => sh(["git", "cat-file", "-e", `${commit}^{commit}`], { cwd: store, check: false }).code === 0;
/** Whether any ref patchbook keeps, new or old, holds `commit` in the git dir `dir`. */
export const hasRef = (dir: string, commit: string): boolean =>
  sh(["git", "for-each-ref", "--points-at", commit, "refs/patchbook/pins", "refs/patchbook/holds", "refs/pins"], { cwd: dir }).stdout.trim() !== "";
export const dropRefs = (store: string): void => {
  for (const ref of sh(["git", "for-each-ref", "--format=%(refname)"], { cwd: store }).stdout.split("\n").filter(Boolean)) {
    sh(["git", "update-ref", "-d", ref], { cwd: store });
  }
};

export const extraWithAChange = (t: VendorCase, vendored: boolean): Repo => {
  t.missingScaffoldPatchBuild();
  const extra = new Repo(join(t.tmp, "extra"));
  extra.write("a.md", "one\ntwo\nthree\nfour\nfive\n");
  extra.commit("a");
  t.pb(["track", "extra", extra.path, ...(vendored ? ["--vendor", "vendor/extra"] : [])], { cwd: t.repo.path });
  const change = join(t.repo.path, ".patchbook/changes/tweak");
  mkdirSync(change, { recursive: true });
  writeFileSync(join(change, "CHANGE.md"), "# tweak\n\nintent: Shout the first line.\n\nedits:\n- file extra/a.md\n");
  mkdirSync(join(change, "base/extra"), { recursive: true });
  mkdirSync(join(change, "ours/extra"), { recursive: true });
  writeFileSync(join(change, "base/extra/a.md.pb"), "one\ntwo\nthree\nfour\nfive\n");
  writeFileSync(join(change, "ours/extra/a.md.pb"), "ONE\ntwo\nthree\nfour\nfive\n");
  writeFileSync(join(t.repo.path, ".patchbook/series"), "tweak\n");
  t.pb(["build"], { cwd: t.repo.path });
  extra.write("a.md", "one\ntwo\nthree\nfour\nFIVE\n");
  return extra;
};

export const changed = "upstream.lock has changed since";

export const setOutputFolder = (t: VendorCase, to: string): void => {
  const config = join(t.repo.path, ".patchbook/config.toml");
  writeFileSync(config, read(config).replace(/^to = .*$/m, () => `to = ${JSON.stringify(to)}`));
};

export const spellings: [string, (t: VendorCase, to: string) => string][] = [
  ["", (_, to) => to],
];

export const sentinelOf = (t: Case): string => join(t.tmp, "sibling", "keep.txt");

export const plantSentinel = (t: Case): void => {
  mkdirSync(join(t.tmp, "sibling"));
  writeFileSync(sentinelOf(t), "precious\n");
};

export const extraAt = (t: VendorCase): Repo => {
  const extra = new Repo(join(t.tmp, "extra"));
  extra.write("a.md", "a\n");
  extra.commit("a");
  return extra;
};

export const lockOf = (t: VendorCase): string => t.repo.read(".patchbook/upstream.lock");

export const statusOf = (t: VendorCase): string => {
  const r = t.pb(["status"], { cwd: t.repo.path, code: null });
  return `${r.code}\n${r.stdout}${r.stderr}`;
};

export const noJournal = (t: VendorCase): void => {
  expect(existsSync(join(t.repo.path, ".patchbook/sync-extra"))).toBe(false);
};
