import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fail } from "./fail.ts";
import { isolatedGit } from "./proc.ts";
import { decodeReplace } from "./text.ts";

/** The diff git prints from old to fresh with its default settings, under `--- from` and `+++ to`; empty when they are equal.
 *
 * Git runs isolated, so the hunks are the same on every machine. */
export function unifiedDiff(old: Uint8Array, fresh: Uint8Array, from: string, to: string): string {
  const tmp = mkdtempSync(join(tmpdir(), "tmp"));
  try {
    writeFileSync(join(tmp, "old"), old);
    writeFileSync(join(tmp, "new"), fresh);
    const result = isolatedGit(["diff", "--no-index", "--text", "--", "old", "new"], tmp);
    if (result.code === 0) return "";
    if (result.code !== 1) throw new Fail(`git diff failed:\n${decodeReplace(result.stderr).trim()}`);
    const out = decodeReplace(result.stdout);
    return `--- ${from}\n+++ ${to}\n${out.slice(out.indexOf("\n@@") + 1)}`;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
