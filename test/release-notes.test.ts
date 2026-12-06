import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { changelogSection } from "../scripts/release-notes.ts";

const CHANGELOG = `# Changelog

Intro paragraph.

## 0.0.10

### Ten

Notes for ten.

## 0.0.2

### Two

Notes for two.

\`\`\`sh
## not a heading
patchbook build
\`\`\`

After the fence.

## 0.0.1-rc.1

Notes for the release candidate.

## 0.0.1

The first release.
`;

const dir = mkdtempSync(join(tmpdir(), "release-notes-"));
const file = join(dir, "CHANGELOG.md");
writeFileSync(file, CHANGELOG);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(version: string) {
  const r = Bun.spawnSync(["bun", resolve(import.meta.dir, "../scripts/release-notes.ts"), version, "--changelog", file]);
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

describe("changelogSection", () => {
  test("returns a section up to the next heading, keeping a fenced ## line", () => {
    expect(changelogSection(CHANGELOG, "0.0.2")).toBe(
      "### Two\n\nNotes for two.\n\n```sh\n## not a heading\npatchbook build\n```\n\nAfter the fence.",
    );
  });

  test("returns the last section in the file", () => {
    expect(changelogSection(CHANGELOG, "0.0.1")).toBe("The first release.");
  });

  test("does not match a version that only starts with the one asked for", () => {
    expect(changelogSection(CHANGELOG, "0.0.1")).not.toContain("ten");
    expect(changelogSection(CHANGELOG, "0.0.10")).toBe("### Ten\n\nNotes for ten.");
    expect(changelogSection(CHANGELOG, "0.0")).toBeUndefined();
  });

  test("returns undefined for a missing or empty section", () => {
    expect(changelogSection(CHANGELOG, "0.0.3")).toBeUndefined();
    expect(changelogSection("## 1.0.0\n\n## 0.9.0\n\nOld.\n", "1.0.0")).toBeUndefined();
  });

  test("reads CRLF line endings", () => {
    expect(changelogSection(CHANGELOG.replaceAll("\n", "\r\n"), "0.0.1")).toBe("The first release.");
  });
});

describe("scripts/release-notes.ts", () => {
  test("prints a release's section", () => {
    expect(run("0.0.10")).toEqual({ code: 0, stdout: "### Ten\n\nNotes for ten.\n", stderr: "" });
  });

  test("refuses a release with no section and names the version", () => {
    const r = run("0.0.3");
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain('no "## 0.0.3" section');
    expect(r.stderr).toContain("v0.0.3");
  });

  test("prints nothing and passes for a pre-release with no section", () => {
    expect(run("0.0.4-dev.2")).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  test("prints a pre-release's own section when it has one", () => {
    expect(run("0.0.1-rc.1")).toEqual({ code: 0, stdout: "Notes for the release candidate.\n", stderr: "" });
  });
});
