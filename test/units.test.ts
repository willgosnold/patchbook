import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import type { LastSync, Problem, SyncReport } from "../src/api.ts";
import type { Assembly } from "../src/assemble.ts";
import type { Reserved } from "../src/book.ts";
import type { Edit, Intent } from "../src/changes.ts";
import type { File, Seen } from "../src/lib/fs.ts";
import type { Edited, Snapshot } from "../src/record.ts";
import { CALLS, lefthookCommand, lefthookJob, lefthookJsonCommand, lefthookTomlCommand, PRE_COMMIT_RUNS_ALWAYS, preCommitHook, quoted } from "./helpers";

const sandbox = mkdtempSync(join(tmpdir(), "units"));
const ambientConfigHome = process.env["XDG_CONFIG_HOME"];
process.env["XDG_CONFIG_HOME"] = join(sandbox, "config");

const { applyStructure, describe: describeProblem, hasConflictMarker, parseBuildLock } = await import("../src/assemble.ts");
const { blockHash, blocksOf, blockSpans, checkEntry, formatEntry, nearest, parsePlaceholders, readEntries, Rules } = await import("../src/blocks.ts");
const { Book, globRe, lockText, parseLock, refuseFoldedUpstream, refuseNestedGit, unsafeVendor } = await import("../src/book.ts");
const { Change, editText, formatChange, parseChange } = await import("../src/changes.ts");
const { LEFTHOOK, PRE_COMMIT, PRESENT } = await import("../src/hookconfig.ts");
const { changeParts, intentFromEdits, intentFromParagraph, intentSettings, listDiffs, nameFromEdits, pendingParts, PROVIDERS, writeIntents } = await import("../src/intent.ts");
const { Fail } = await import("../src/lib/fail.ts");
const { meantMode, outputMode, recordedModes } = await import("../src/lib/fs.ts");
const { redact, refuseCredentials } = await import("../src/lib/proc.ts");
const { classify, needOf } = await import("../src/record.ts");
const { bytesEqual, encode, quote, quoteBytes } = await import("../src/lib/text.ts");
const { setting, SETTINGS, setToml, USER_CONFIG } = await import("../src/settings.ts");
const { lastSyncText, parseLastSync } = await import("../src/sync.ts");

type Entry = ReturnType<typeof readEntries> extends Map<string, infer E> ? E : never;
type Source = ReturnType<typeof applyStructure>["tree"] extends Map<string, infer S> ? S : never;
type Opened = Awaited<ReturnType<typeof Book.open>>;
type Layers = NonNullable<Parameters<typeof intentSettings>[2]>;
type Mode = ReturnType<typeof meantMode>;
type Change = InstanceType<typeof Change>;

if (ambientConfigHome === undefined) delete process.env["XDG_CONFIG_HOME"];
else process.env["XDG_CONFIG_HOME"] = ambientConfigHome;

let seq = 0;
const scratch = (): string => {
  const dir = join(sandbox, String(seq++));
  mkdirSync(dir, { recursive: true });
  return dir;
};
const put = (path: string, text: string): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const said = (text: string): Intent => ({ text, by: "author" });

afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

const spans = (text: string): [number, number][] => blockSpans(text.split("\n"));

describe("blockSpans", () => {
  test("nothing, or only blank lines, has no blocks", () => {
    expect(blockSpans([])).toEqual([]);
    expect(spans("\n\n")).toEqual([]);
  });

  test("each run of non-blank lines is a block", () => {
    expect(spans("a\nb\n\nc\n\n\n\nd")).toEqual([[0, 2], [3, 4], [7, 8]]);
  });

  test("a trailing newline leaves no extra block", () => {
    expect(spans("a\n\nb\n")).toEqual([[0, 1], [2, 3]]);
  });

  test("lines of only whitespace separate blocks", () => {
    expect(spans("a\n \t \nb")).toEqual([[0, 1], [2, 3]]);
  });

  test("whitespace is what JavaScript's \\s matches, so a no-break space or a BOM is blank and \\x1c or U+0085 is not", () => {
    expect(spans("a\n\u00a0\ufeff\u3000\nb")).toEqual([[0, 1], [2, 3]]);
    expect(spans("a\n\x1c\x85\nb")).toEqual([[0, 3]]);
  });

  test("frontmatter is its own block, closed by the next ---", () => {
    expect(spans("---\nname: x\n---\ntext\n\nmore")).toEqual([[0, 3], [3, 4], [5, 6]]);
  });

  test("frontmatter is cut at the closing line even when a blank line follows it", () => {
    expect(spans("---\nname: x\n---\n\ntext")).toEqual([[0, 3], [4, 5]]);
  });

  test("a leading --- with no closing one is part of the first block", () => {
    expect(spans("---\ntext\n\nmore")).toEqual([[0, 2], [3, 4]]);
  });

  test("a --- that is not on the first line is not frontmatter", () => {
    expect(spans("intro\n---\nx\n---\ny")).toEqual([[0, 5]]);
  });

  test("CRLF frontmatter is its own block, but only when every line of it ends in CR", () => {
    expect(spans("---\r\nname: x\r\n---\r\ntext\r\n")).toEqual([[0, 3], [3, 4]]);
    expect(spans("---\r\nname: x\n---\r\ntext\n")).toEqual([[0, 4]]);
  });

  test("blank lines inside a backtick fence do not end the block", () => {
    expect(spans("before\n\n```js\na\n\nb\n```\n\nafter")).toEqual([[0, 1], [2, 7], [8, 9]]);
  });

  test("a tilde fence works the same way", () => {
    expect(spans("~~~\na\n\nb\n~~~\n\nafter")).toEqual([[0, 5], [6, 7]]);
  });

  test("an indented fence still opens", () => {
    expect(spans("  ```\na\n\nb\n  ```\n\nafter")).toEqual([[0, 5], [6, 7]]);
  });

  test("a fence closes on a line of the same character that is at least as long", () => {
    expect(spans("````\na\n\n`````\n\nafter")).toEqual([[0, 4], [5, 6]]);
  });

  test("a shorter fence line does not close a longer fence", () => {
    expect(spans("````\na\n```\n\nb\n````\n\nafter")).toEqual([[0, 6], [7, 8]]);
  });

  test("the other fence character does not close a fence", () => {
    expect(spans("```\na\n~~~\n\nb\n```\n\nafter")).toEqual([[0, 6], [7, 8]]);
  });

  test("a closing fence line carrying text does not close", () => {
    expect(spans("```\na\n``` js\n\nb\n```\n\nafter")).toEqual([[0, 6], [7, 8]]);
  });

  test("an unclosed fence runs to the end of the file", () => {
    expect(spans("```\na\n\nb\n\nc")).toEqual([[0, 6]]);
  });

  test("a fence with no blank line before it stays in its block", () => {
    expect(spans("text\n```\ncode\n\nmore code\n```\nafter\n\nlast")).toEqual([[0, 7], [8, 9]]);
  });

  test("a fence after frontmatter opens as usual", () => {
    expect(spans("---\nk: v\n---\n```\na\n\nb\n```")).toEqual([[0, 3], [3, 8]]);
  });
});

test("bytesEqual compares views into a larger buffer by their own bytes", () => {
  const whole = new TextEncoder().encode("abcabd");
  const [abc, abc2, abd] = [whole.subarray(0, 3), new TextEncoder().encode("abc"), whole.subarray(3, 6)];
  expect(bytesEqual(abc, abc2)).toBe(true);
  expect(bytesEqual(abc, abd)).toBe(false);
  expect(bytesEqual(abc, whole)).toBe(false);
  expect(bytesEqual(whole.subarray(2, 2), new Uint8Array())).toBe(true);
});

describe("globRe", () => {
  const matches = (pattern: string, ...paths: string[]): boolean[] => paths.map((p) => globRe(pattern).test(p));

  test("a literal pattern matches only itself", () => {
    expect(matches("docs/guide.md", "docs/guide.md", "docs/guide.mdx", "x/docs/guide.md", "docs/guide-md")).toEqual([true, false, false, false]);
  });

  test("* stays within one folder", () => {
    expect(matches("*.md", "a.md", ".md", "dir/a.md", "a.mdx")).toEqual([true, true, false, false]);
    expect(matches("docs/*/x.md", "docs/a/x.md", "docs/x.md", "docs/a/b/x.md")).toEqual([true, false, false]);
  });

  test("? is one character that is not a slash", () => {
    expect(matches("a?c", "abc", "ac", "abbc", "a/c")).toEqual([true, false, false, false]);
  });

  test("? counts a character outside the BMP once", () => {
    expect(matches("a?", "a😀", "a")).toEqual([true, false]);
  });

  test("**/ matches no folder or any number of them", () => {
    expect(matches("**/*.md", "a.md", "d/a.md", "d/e/a.md", "d/a.txt")).toEqual([true, true, true, false]);
    expect(matches("a/**/b", "a/b", "a/x/b", "a/x/y/b", "a/xb", "b")).toEqual([true, true, true, false, false]);
  });

  test("a trailing ** matches everything below the folder", () => {
    expect(matches("docs/**", "docs/a", "docs/a/b.md", "docs", "other/a")).toEqual([true, true, false, false]);
  });

  test("a lone ** matches any path", () => {
    expect(matches("**", "", "a", "a/b/c")).toEqual([true, true, true]);
  });

  test("regex syntax in the pattern is literal", () => {
    expect(matches("a.b", "a.b", "axb")).toEqual([true, false]);
    expect(matches("(x)+[y]{2}|z^$", "(x)+[y]{2}|z^$", "xyyz")).toEqual([true, false]);
    expect(matches("a\\b", "a\\b", "ab")).toEqual([true, false]);
  });

  test("the match is anchored at both ends", () => {
    expect(matches("a", "a", "ba", "ab")).toEqual([true, false, false]);
  });
});

describe("setToml", () => {
  const file = (): string => join(scratch(), "nested", "config.toml");
  const read = (path: string): string => readFileSync(path, "utf8");

  test("creates the file and its folders with the section and key", () => {
    const path = file();
    setToml(path, "intent.model", "m");
    expect(read(path)).toBe('[intent]\nmodel = "m"\n');
  });

  test("appends a missing section after a blank line", () => {
    const path = put(file(), "[hook]\nenabled = false\n");
    setToml(path, "intent.model", "m");
    expect(read(path)).toBe('[hook]\nenabled = false\n\n[intent]\nmodel = "m"\n');
  });

  test("replaces the key where it is, keeping comments and other keys", () => {
    const path = put(file(), '# mine\n[intent]\nprovider = "claude"\nmodel = "old" # why\n# note\neffort = "high"\n');
    setToml(path, "intent.model", "new");
    expect(read(path)).toBe('# mine\n[intent]\nprovider = "claude"\nmodel = "new" # why\n# note\neffort = "high"\n');
  });

  test("adds a missing key to its section", () => {
    const path = put(file(), '[intent]\nprovider = "claude"\n\n[hook]\nenabled = true\n');
    setToml(path, "intent.model", "m");
    expect(read(path)).toBe('[intent]\nprovider = "claude"\nmodel = "m"\n\n[hook]\nenabled = true\n');
  });

  test("leaves a same-named key in another section alone", () => {
    const path = put(file(), '[a]\nmodel = "a"\n[intent]\nmodel = "old"\n[b]\nmodel = "b"\n');
    setToml(path, "intent.model", "new");
    expect(read(path)).toBe('[a]\nmodel = "a"\n[intent]\nmodel = "new"\n[b]\nmodel = "b"\n');
  });

  test("does not mistake a longer key for the one it sets", () => {
    const path = put(file(), '[intent]\nmodel_hint = "a"\nmodel = "b"\n');
    setToml(path, "intent.model", "c");
    expect(read(path)).toBe('[intent]\nmodel_hint = "a"\nmodel = "c"\n');
  });

  test("matches an indented key and keeps its indentation", () => {
    const path = put(file(), '[intent]\n  model   = "b"\n');
    setToml(path, "intent.model", "c");
    expect(read(path)).toBe('[intent]\n  model   = "c"\n');
  });

  test("removes a key and keeps the rest", () => {
    const path = put(file(), '[intent]\nprovider = "claude"\nmodel = "m"\n\n[hook]\nenabled = true\n');
    setToml(path, "intent.model", null);
    expect(read(path)).toBe('[intent]\nprovider = "claude"\n\n[hook]\nenabled = true\n');
  });

  test("removing a key that is not there changes nothing", () => {
    const text = '[intent]\nprovider = "claude"\n';
    const path = put(file(), text);
    setToml(path, "intent.model", null);
    setToml(path, "hook.enabled", null);
    expect(read(path)).toBe(text);
  });

  test("keeps the end of the file as it was, adding no newline", () => {
    const path = put(file(), '[intent]\nmodel = "m"\n');
    setToml(path, "intent.effort", "low");
    expect(read(path)).toBe('[intent]\nmodel = "m"\neffort = "low"\n');
    const blanks = put(file(), '[intent]\nmodel = "m"\n\n\n\n');
    setToml(blanks, "intent.effort", "low");
    expect(read(blanks)).toBe('[intent]\nmodel = "m"\neffort = "low"\n\n\n\n');
  });

  test("keeps the other sections valid TOML", () => {
    const path = put(file(), '[intent]\nprovider = "codex"\n\n[hook]\nenabled = true\n');
    setToml(path, "intent.model", "m");
    setToml(path, "hook.enabled", false);
    expect(Bun.TOML.parse(read(path))).toEqual({ intent: { provider: "codex", model: "m" }, hook: { enabled: false } });
  });

  test("keeps the endings and the end of a file with no final newline", () => {
    const set = (before: string, after: string) => {
      const path = put(file(), before);
      setToml(path, "intent.model", "new");
      expect(read(path)).toBe(after);
    };
    set('[intent]\n# c\r\nmodel = "old"\n[hook]\r\nenabled = true', '[intent]\n# c\r\nmodel = "new"\n[hook]\r\nenabled = true');
    set('[intent]\r\nprovider = "claude"', '[intent]\r\nprovider = "claude"\r\nmodel = "new"');
    set('[intent]\nmodel = "old"\n\n\n', '[intent]\nmodel = "new"\n\n\n');
    set('[intent]\r# c\rmodel = "old"\r', '[intent]\r# c\rmodel = "new"\r');
  });

  test("unset keeps a byte order mark and ignores a hash line in the deleted string", () => {
    const path = put(file(), '﻿start.agents = ["a"]\n[intent]\nmodel = "x"\n');
    setToml(path, "start.agents", null);
    expect(read(path)).toBe('﻿[intent]\nmodel = "x"\n');
    const string = put(file(), '[hook]\nenabled.t = """\n# inside\n"""\n');
    setToml(string, "hook.enabled", null);
    expect(read(string)).toBe("[hook]\n");
  });

  test("set keeps whitespace only lines at the end of a file", () => {
    for (const tail of ["\n  \n\n", "\n   "]) {
      const path = put(file(), `[intent]\nmodel = "old"${tail}`);
      setToml(path, "intent.model", "new");
      expect(read(path)).toBe(`[intent]\nmodel = "new"${tail}`);
    }
  });

  test("unset on a byte order mark line keeps the endings of the lines after it", () => {
    const path = put(file(), '﻿hook.enabled = true\nstart.agents = []\r\nintent.model = "x"\r\n');
    setToml(path, "hook.enabled", null);
    expect(read(path)).toBe('﻿start.agents = []\r\nintent.model = "x"\r\n');
    const mark = put(file(), "﻿");
    setToml(mark, "intent.model", "new");
    expect(read(mark)).toBe('﻿[intent]\nmodel = "new"\n');
  });

  test("set after a last line comment puts the file tail once after the new line", () => {
    const path = put(file(), "[intent]\n# none yet  \n\n  ");
    setToml(path, "intent.model", "new");
    expect(read(path)).toBe('[intent]\n# none yet\n\nmodel = "new"  \n\n  ');
  });

  test("set after a last comment that ends in a space does not count the line as blank", () => {
    for (const mark of [" ", " ", "　", "﻿"]) {
      const path = put(file(), `[intent]\n# c${mark}`);
      setToml(path, "intent.model", "new");
      expect(read(path)).toBe(`[intent]\n# c${mark}\n\nmodel = "new"`);
    }
  });

  test("set above a last comment that ends in a space keeps the line, as it is not blank", () => {
    for (const mark of [" ", " ", "　", "﻿"]) {
      const path = put(file(), `[intent]\nmodel = "old"\n# c${mark}\n`);
      setToml(path, "intent.model", "new");
      expect(read(path)).toBe(`[intent]\nmodel = "new"\n# c${mark}\n`);
    }
  });

  test("set on a file with a long run of spaces before the end is fast", () => {
    const path = put(file(), `[intent]\nmodel = "old"${" ".repeat(50000)}\n# end\n`);
    const start = Date.now();
    setToml(path, "intent.model", "new");
    expect(Date.now() - start).toBeLessThan(4000);
    expect(read(path)).toBe('[intent]\nmodel = "new"\n# end\n');
  });

  test("keeps each line's own ending in a file with mixed endings", () => {
    const before = '# my settings\r\n[start]\nagents = ["claude-code"]\r\nnote = """\na\nb"""\r\n[intent]\nmodel = "x"\n';
    const path = put(file(), before);
    setToml(path, "start.agents", ["codex"]);
    expect(read(path)).toBe(before.replaceAll('["claude-code"]', '["codex"]'));
    setToml(path, "intent.model", null);
    expect(read(path)).toBe('# my settings\r\n[start]\nagents = ["codex"]\r\nnote = """\na\nb"""\r\n[intent]\n');
  });

  test("keeps the line endings of a CRLF file", () => {
    const before = '# my settings\r\n[start]\r\n# agents\r\nagents = ["claude-code"]\r\nby_host = []\r\n';
    const path = put(file(), before);
    setToml(path, "start.agents", ["codex"]);
    expect(read(path)).toBe(before.replaceAll('["claude-code"]', '["codex"]'));
    setToml(path, "start.agents", null);
    expect(read(path)).toBe("# my settings\r\n[start]\r\n# agents\r\nby_host = []\r\n");
    setToml(path, "intent.model", "x");
    expect(read(path)).not.toMatch(/[^\r]\n/);
  });
});

describe("refuseCredentials and redact", () => {
  // [url, what redact shows when git would hand ssh a login with a colon, null when the url is kept, the password to hide]
  const spellings: readonly (readonly [string, string | null, string | null])[] = [
    ["ssh://u%3ASEKRIT@h/p", "ssh://u@h/p", "SEKRIT"],
    ["ssh://u%3aSEKRIT@h/p", "ssh://u@h/p", "SEKRIT"],
    ["ssh://u%3AsEKRIT@h/p", "ssh://u@h/p", "sEKRIT"],
    ["ssh://u%%3ASEKRIT@h/p", "ssh://u%@h/p", "SEKRIT"],
    ["ssh://%3ASEKRIT@h/p", "ssh://@h/p", "SEKRIT"],
    ["ssh://uSEKRIT%3A@h/p", "ssh://uSEKRIT@h/p", null],
    ["ssh://u:SEKRIT@h/p", "ssh://u@h/p", "SEKRIT"],
    ["git+ssh://u%3ASEKRIT@h/p", "git+ssh://u@h/p", "SEKRIT"],
    ["ssh+git://u%3ASEKRIT@h/p", "ssh+git://u@h/p", "SEKRIT"],
    ["ssh://u@h%3ASEKRIT%40x/p", "ssh://u@h%40x/p", "SEKRIT"],
    ["git+ssh://u@h%3ASEKRIT%40x/p", "git+ssh://u@h%40x/p", "SEKRIT"],
    ["ssh+git://u@h%3ASEKRIT%40x/p", "ssh+git://u@h%40x/p", "SEKRIT"],
    ["ssh://u%40h%3ASEKRIT%40x/p", "ssh://u%40h%40x/p", "SEKRIT"],
    ["ssh://u%253ASEKRIT@h/p", null, null],
    ["ssh://uSEKRIT%3@h/p", null, null],
    ["ssh://uSEKRIT%G1@h/p", null, null],
    ["ssh://uSEKRIT%@h/p", null, null],
    ["ssh://u%2540SEKRIT@h/p", null, null],
    ["ssh://u%40SEKRIT@h/p", null, null],
    ["ssh://u%5CSEKRIT@h/p", null, null],
    ["ssh://u%2FSEKRIT@h/p", null, null],
    ["ssh://u@h%40x%3ASEKRIT/p", "ssh://u@h%40x/p", "SEKRIT"],
    ["ssh://u@h%3ASEKRIT/p", "ssh://u@h/p", "SEKRIT"],
    ["ssh://u@h:SEKRIT/p", "ssh://u@h/p", "SEKRIT"],
    ["ssh://u@[::1]:SEKRIT/p", "ssh://u@[::1]/p", "SEKRIT"],
    ["ssh://u%2Fx%3ASEKRIT@h/p", "ssh://h/p", "SEKRIT"],
    ["ssh://u%3ASEKRIT%2Fx@h/p", "ssh://h/p", "SEKRIT"],
    ["http://u:SEK/RIT@h/p", "http://h/p", "RIT"],
    ["http://h?u=SEKRIT@b", "http://h", "SEKRIT"],
    ["http://h:1#SEKRIT@b", "http://h:1", "SEKRIT"],
    ["https://user:SEK?RIT@h/p", "https://h/p", "RIT"],
    ["http:///u:SEKRIT@h/p", "http://h/p", "SEKRIT"],
    ["ssh://git@h/p", null, null],
    ["ssh://g%69t@h/p", null, null],
    ["ssh://u%3ASEKRIT/p", "ssh://u/p", "SEKRIT"],
    ["https://user:SEKRIT@h/p", "https://h/p", "SEKRIT"],
    ["https://SEKRIT@h/p", "https://h/p", "SEKRIT"],
    ["git+https://SEKRIT@h/p", "git+https://h/p", "SEKRIT"],
    ["https://h/p", null, null],
    ["https://h:8443/p?q=1", null, null],
    ["https://h/@scope/p", null, null],
    ["ssh://git@h:2222/p", null, null],
    ["ssh://git@[::1]:22/p", null, null],
    ["ssh://h/a@b", null, null],
    ["file:///tmp/u%3ASEKRIT@h/p", null, null],
  ];

  for (const [url, shown, secret] of spellings) {
    test(`${shown === null ? "keeps" : "refuses"} ${url}`, () => {
      if (shown === null) {
        expect(() => refuseCredentials(url)).not.toThrow();
        expect(redact(url)).toBe(url);
        return;
      }
      expect(() => refuseCredentials(url)).toThrow(Fail);
      expect(redact(url)).toBe(shown);
      if (secret !== null) {
        expect(redact(url)).not.toContain(secret);
        try {
          refuseCredentials(url);
        } catch (error) {
          expect((error as Error).message).not.toContain(secret);
        }
      }
    });
  }
});

test("redact keeps up on long text with no spaces", () => {
  const started = performance.now();
  expect(redact("ssh://u:p@h:".repeat(16000) + "/x")).not.toContain(":p@");
  expect(redact("ssh://a@".repeat(16000) + "h:SEKRIT/x")).not.toContain("SEKRIT");
  expect(performance.now() - started).toBeLessThan(2000);
});

test("redact leaves git's error for a url with no password as it is", () => {
  const text = "git clone --quiet --end-of-options ssh://git@h:2222/team/up /tmp/x failed:\nfatal: unable to access 'https://h:8443/team/up/': Could not resolve host: h";
  expect(redact(text)).toBe(text);
});

describe("refuseCredentials on a url git does not read as a url", () => {
  // [url, the password it must not print]
  const malformed: readonly (readonly [string, string])[] = [
    ["https:/u:SEKRIT@h/x", "SEKRIT"],
    ["u:SEKRIT@h:x", "SEKRIT"],
    ["ssh:u:SEKRIT@h:x", "SEKRIT"],
    ["1http://u:SEKRIT@h/x", "SEKRIT"],
    ["_http://u:SEKRIT@h/x", "SEKRIT"],
    ["https:://u:SEKRIT@h/x", "SEKRIT"],
    ["-https://u:SEKRIT@h/x", "SEKRIT"],
    ["git@h:a:SEKRIT@b", "SEKRIT"],
    ["gcrypt::u:SEKRIT@h:x", "SEKRIT"],
  ];
  for (const [url, secret] of malformed) {
    test(`refuses ${url} without printing its password`, () => {
      expect(() => refuseCredentials(url)).toThrow(Fail);
      try {
        refuseCredentials(url);
      } catch (error) {
        expect((error as Error).message).not.toContain(secret);
        expect((error as Error).message).toContain("has credentials that patchbook would not keep");
      }
    });
  }

  for (const url of ["git@github.com:owner/repo.git", "h:owner/repo", "/tmp/a:b@c", "./a@b", "file:///tmp/u:SEKRIT@h/p", "codecommit::us-east-1://profile@repo", "gcrypt::rsync://h/p", "gcrypt::git@github.com:o/r.git", "ext::ssh git@h %S"]) {
    test(`keeps ${url}`, () => expect(() => refuseCredentials(url)).not.toThrow());
  }
});

describe("blocksOf", () => {
  test("a block's text drops the CR of each line, and identical blocks count their occurrences", () => {
    expect(blocksOf("a\r\nb\r\n\r\nc\r\n\r\na\r\nb\r\n".split("\n")).map(({ start, end, text, nth, of }) => [start, end, text, nth, of])).toEqual([
      [0, 2, "a\nb", 1, 2], [3, 4, "c", 1, 1], [5, 7, "a\nb", 2, 2],
    ]);
  });

  test("an identical block is told apart by the blocks between it and the identical ones beside it", () => {
    const between = (text: string) => blocksOf(text.split("\n")).filter((b) => b.text === "S").map((b) => b.between);
    const before = between("S\n\nA\n\nS\n\nB\n\nS");
    expect(new Set(before).size).toBe(3);
    expect(between("T\n\nS\n\nA\n\nS\n\nB\n\nS")[1]).toBe(before[1]!);
    expect(between("S\n\nA\n\nB\n\nS\n\nS")[1]).not.toBe(before[1]!);
  });
});

describe("entries", () => {
  const entry = (over: Partial<Entry> = {}): Entry => ({
    hash: "0123456789ab", kind: "translation", rules: "t3", intent: said("Say T3."), upstream: "Open Cursor.", patched: "Open T3.", ...over,
  });
  const file = (...entries: Entry[]): string => put(join(scratch(), "x.entries"), entries.map(formatEntry).join("\n"));
  const roundTrip = (...entries: Entry[]): Entry[] => Array.from(readEntries(file(...entries)).values());

  test("formatEntry writes the head, the fields, then both texts", () => {
    expect(formatEntry(entry())).toBe(
      "=== entry 0123456789ab\nkind: translation\nrules: t3\nintent: Say T3.\n--- upstream\nOpen Cursor.\n--- patched\nOpen T3.\n",
    );
  });

  test("an entry survives a round trip", () => {
    expect(roundTrip(entry())).toEqual([entry()]);
  });

  test("several entries keep their order", () => {
    const all = [entry({ hash: "aaaaaaaaaaaa" }), entry({ hash: "bbbbbbbbbbbb", kind: "policy", rules: "" }), entry({ hash: "cccccccccccc", kind: "keep", patched: "Open Cursor." })];
    expect(roundTrip(...all)).toEqual(all);
  });

  test("multi-line texts with blank lines survive", () => {
    const e = entry({ upstream: "one\n\n  two\n```\nx\n\ny\n```", patched: "uno\n\n  dos" });
    expect(roundTrip(e)).toEqual([e]);
  });

  test("an empty patched text, a deleted block, survives", () => {
    const e = entry({ patched: "" });
    expect(roundTrip(e)).toEqual([e]);
  });

  test("an entry with an empty patched text is followed by one blank line, as any other is", () => {
    const text = [entry({ hash: "aaaaaaaaaaaa", patched: "" }), entry({ hash: "bbbbbbbbbbbb" })].map(formatEntry).join("\n");
    expect(text).toContain("--- patched\n\n=== entry bbbbbbbbbbbb\n");
    expect(text).not.toContain("\n\n\n");
  });

  test("a blank line around a text is trimmed", () => {
    const path = put(join(scratch(), "x.entries"), "=== entry 0123456789ab\nkind: keep\nrules: \nintent: Same.\n--- upstream\n\nkeep\n\n--- patched\n\nkeep\n\n");
    expect(readEntries(path).get("0123456789ab")).toEqual(entry({ kind: "keep", rules: "", intent: said("Same."), upstream: "keep", patched: "keep" }));
  });

  test("a wrapped intent is joined with single spaces", () => {
    const path = put(join(scratch(), "x.entries"), "=== entry 0123456789ab\nkind: policy\nrules: \nintent: First part\n  second part\n\n   third\n--- upstream\nu\n--- patched\np\n");
    expect(readEntries(path).get("0123456789ab")?.intent).toEqual(said("First part second part third"));
  });

  test("the fields can come in any order", () => {
    const path = put(join(scratch(), "x.entries"), "=== entry 0123456789ab\nintent: I\nrules: r\nkind: translation\n--- upstream\nu\n--- patched\np\n");
    expect(readEntries(path).get("0123456789ab")).toEqual(entry({ intent: said("I"), rules: "r", upstream: "u", patched: "p" }));
  });

  test("an entry with an empty intent reads back empty, and checkEntry says it has none", () => {
    const upstream = "Open Cursor.";
    const e = entry({ hash: blockHash(upstream), upstream, intent: said("") });
    const written = formatEntry(e);
    expect(written).toContain("\nintent: \n");
    expect(written).not.toContain("None");
    const [read] = roundTrip(e);
    expect(read?.intent).toEqual(said(""));
    expect(checkEntry(read!)).toBe("it has no intent; fill it with `patchbook intent`");
  });

  test("an intent patchbook wrote keeps its label through a round trip, and checkEntry takes it", () => {
    const upstream = "Open Cursor.";
    const e = entry({ hash: blockHash(upstream), upstream, intent: { text: "Rewrites the paragraph that starts \"Open Cursor.\" in a.md.", by: "patchbook" } });
    expect(formatEntry(e)).toContain("\nintent (by patchbook): Rewrites the paragraph that starts \"Open Cursor.\" in a.md.\n");
    expect(roundTrip(e)).toEqual([e]);
    expect(checkEntry(roundTrip(e)[0]!)).toBeNull();
  });

  test("a wrapped intent patchbook wrote keeps its label", () => {
    const path = put(join(scratch(), "x.entries"), "=== entry 0123456789ab\nkind: policy\nrules: \nintent (by patchbook): Rewrites\n  a paragraph.\n--- upstream\nu\n--- patched\np\n");
    expect(readEntries(path).get("0123456789ab")?.intent).toEqual({ text: "Rewrites a paragraph.", by: "patchbook" });
  });

  test("a label with no intent after it is no intent", () => {
    const path = put(join(scratch(), "x.entries"), "=== entry 0123456789ab\nkind: policy\nrules: \nintent (by patchbook):\n--- upstream\nu\n--- patched\np\n");
    expect(readEntries(path).get("0123456789ab")?.intent).toEqual(said(""));
  });

  test("an edit of the label to intent: makes the intent someone's", () => {
    const path = put(join(scratch(), "x.entries"), "=== entry 0123456789ab\nkind: policy\nrules: \nintent: Mine.\n--- upstream\nu\n--- patched\np\n");
    expect(readEntries(path).get("0123456789ab")?.intent).toEqual(said("Mine."));
  });

  test("status shows an orphan entry with no intent as (no intent yet)", () => {
    const orphan: Problem = { problem: "orphan", file: "a.md", hash: "0123456789ab", kind: "policy", rules: "", intent: "", upstream: "u", patched: "p", nearest: [] };
    expect(describeProblem(orphan)).toStartWith("orphan    a.md [0123456789ab] intent: (no intent yet)\n");
  });

  test("status escapes a problem's file, edit and detail, so an escape sequence or a format character never reaches the terminal raw", () => {
    const check: Problem = { problem: "check", file: "a\u202e.md", detail: "x\x1b[2Jy\u202ez\u009b\n é中😀" };
    expect(describeProblem(check)).toBe("check     a\\u202e.md: x\\u001b[2Jy\\u202ez\\u009b\\n é中😀");
    const invalid: Problem = { problem: "invalid", file: "changes/x", edit: "- add a\u202eb", detail: "it \x1b[2J" };
    expect(describeProblem(invalid)).toBe("invalid   changes/x - add a\\u202eb: it \\u001b[2J");
  });

  test("an empty file has no entries", () => {
    expect(readEntries(put(join(scratch(), "x.entries"), "")).size).toBe(0);
  });

  test("a duplicate hash is refused, with its line", () => {
    const path = file(entry(), entry());
    expect(() => readEntries(path)).toThrow(Fail);
    expect(() => readEntries(path)).toThrow(`${path}:10: duplicate entry 0123456789ab`);
  });

  test("an entry for one of several identical paragraphs keeps its place in its head", () => {
    const e = entry({ at: { nth: 2, of: 3, between: "89abcdef0123" } });
    expect(formatEntry(e)).toStartWith("=== entry 0123456789ab 2 of 3 between 89abcdef0123\nkind: translation\n");
    const path = file(entry(), e);
    expect(Array.from(readEntries(path))).toEqual([["0123456789ab", entry()], ["0123456789ab 2 of 3 between 89abcdef0123", e]]);
    expect(() => readEntries(file(e, e))).toThrow(":10: duplicate entry 0123456789ab 2 of 3 between 89abcdef0123");
  });

  test("text before the first entry is refused", () => {
    const path = put(join(scratch(), "x.entries"), "stray\n=== entry 0123456789ab\n");
    expect(() => readEntries(path)).toThrow(`${path}:1: text before the first entry`);
  });

  test("a line that is not a field is refused", () => {
    const path = put(join(scratch(), "x.entries"), "=== entry 0123456789ab\nkind: keep\nbogus: 1\n");
    expect(() => readEntries(path)).toThrow(`${path}:3: expected one of kind, rules, intent`);
  });

  test("a head that is not 12 hex digits is not an entry", () => {
    const path = put(join(scratch(), "x.entries"), "=== entry XYZ\n");
    expect(() => readEntries(path)).toThrow("text before the first entry");
  });
});

describe("nearest", () => {
  test("gives the similarity as similarity rounds it", () => {
    expect(nearest("abcdefgh", [{ line: 3, hash: "h", upstream: "abcdeXYZ" }])).toEqual([{ line: 3, hash: "h", similarity: 0.63 }]);
  });

  test("keeps the two most alike from 0.4, ties in the order of the candidates", () => {
    const candidates = [
      { line: 1, hash: "far", upstream: "zzzzzzzz" },
      { line: 2, hash: "tie-a", upstream: "abcdXXXX" },
      { line: 3, hash: "close", upstream: "abcdefgX" },
      { line: 4, hash: "tie-b", upstream: "XXXXefgh" },
    ];
    expect(nearest("abcdefgh", candidates).map((n) => [n.hash, n.similarity])).toEqual([["close", 0.88], ["tie-a", 0.5]]);
    expect(nearest("abcdefgh", candidates, 3).map((n) => n.hash)).toEqual(["close", "tie-a", "tie-b"]);
  });

  test("keeps a candidate at exactly 0.4 and drops one that rounds to 0.39", () => {
    const candidates = [
      { line: 1, hash: "below", upstream: "abcdef" + "X".repeat(17) },
      { line: 2, hash: "at", upstream: "ab" },
    ];
    expect(nearest("abcdefgh", candidates)).toEqual([{ line: 2, hash: "at", similarity: 0.4 }]);
  });
});

describe("pendingParts", () => {
  const MARKER = "\n[diff truncated]\n";
  const built = { out: new Map() } as unknown as Assembly;
  const onDisk = (files: Record<string, string>) => new Map(Object.entries(files).map(([p, text]) => [p, { data: new TextEncoder().encode(text), mode: 0o644 as const }]));
  const length = (text: string) => Array.from(text).length;

  test("cuts a diff past 40000 characters without splitting one", () => {
    const [diff] = listDiffs([pendingParts(built, onDisk({ ab: "😀".repeat(50000) + "\n" }), ["ab"])]) as [string];
    const list = "Changed paths:\nab: added, +1 -0 lines\n\n";
    expect(diff.startsWith(list)).toBe(true);
    expect(diff.endsWith("😀\n[diff truncated]\n")).toBe(true);
    expect(length(diff)).toBe(length(list) + 40000 + length(MARKER));
  });

  test("lists every path and gives each file's diff an equal share of 40000 characters", () => {
    const names = Array.from({ length: 10 }, (_, i) => `big${i}`);
    const lines = (n: string) => Array.from({ length: 250 }, (_, i) => `The ${n} skill, line ${i}: it handles ${n} work in its own way.`).join("\n") + "\n";
    const [diff] = listDiffs([pendingParts(built, onDisk({ small: "one\ntwo\n", ...Object.fromEntries(names.map((n) => [n, lines(n)])) }), ["small", ...names])]) as [string];
    const list = "Changed paths:\nsmall: added, +2 -0 lines\n" + names.map((n) => `${n}: added, +250 -0 lines\n`).join("") + "\n";
    expect(diff.startsWith(list)).toBe(true);
    const diffs = diff.slice(list.length);
    expect(diffs.startsWith("--- /dev/null\n+++ disk/small\n@@ -0,0 +1,2 @@\n+one\n+two\n--- /dev/null\n+++ disk/big0\n")).toBe(true);
    for (const n of names) expect(diffs).toContain(`--- /dev/null\n+++ disk/${n}\n@@ -0,0 +1,250 @@\n+The ${n} skill, line 0:`);
    expect(diffs.split(MARKER).length - 1).toBe(10);
    expect(length(diffs)).toBe(40000 + 10 * length(MARKER));
  });

  test("shares one 40000-character budget across every group, and lists each group's paths on its own", () => {
    const groups = listDiffs([pendingParts(built, onDisk({ a: "😀".repeat(30000) + "\n" }), ["a"]), pendingParts(built, onDisk({ b: "😀".repeat(30000) + "\n" }), ["b"])]);
    expect(groups.map((g) => g.split("\n\n")[0])).toEqual(["Changed paths:\na: added, +1 -0 lines", "Changed paths:\nb: added, +1 -0 lines"]);
    expect(groups.map((g) => g.endsWith(MARKER))).toEqual([true, true]);
    expect(length(groups.join("")) - 2 * length("Changed paths:\na: added, +1 -0 lines\n\n")).toBe(40000 + 2 * length(MARKER));
  });
});

describe("changeParts", () => {
  test("lists the edits in order, with a diff for each file", () => {
    const bytes = (s: string) => new TextEncoder().encode(s);
    const c = new Change("c", scratch(), said("intent"), [
      { kind: "file", path: "a.md" },
      { kind: "add", path: "new.md" },
      { kind: "delete", path: "gone.md" },
    ]);
    c.write("base", "a.md", bytes("old\nkeep\n"));
    c.write("ours", "a.md", bytes("new\nkeep\n"));
    c.write("ours", "new.md", bytes("fresh\n"));
    const [diff] = listDiffs([changeParts(c)]) as [string];
    const list = "Changed paths:\na.md: changed, +1 -1 lines\nnew.md: added, +1 -0 lines\ndelete gone.md\n\n";
    expect(diff.startsWith(list)).toBe(true);
    expect(diff.slice(list.length)).toBe(
      "--- upstream/a.md\n+++ ours/a.md\n@@ -1,2 +1,2 @@\n-old\n+new\n keep\n"
      + "--- /dev/null\n+++ ours/new.md\n@@ -0,0 +1 @@\n+fresh\n",
    );
  });

  test("reads a copy from the overlay in place of the change's own", () => {
    const c = new Change("c", scratch(), said("intent"), [{ kind: "add", path: "new.md" }]);
    c.write("ours", "new.md", new TextEncoder().encode("fresh\n"));
    const [diff] = listDiffs([changeParts(c, new Map([["new.md", new TextEncoder().encode("fresher\n")]]))]) as [string];
    expect(diff).toContain("+fresher\n");
    expect(diff).not.toContain("+fresh\n");
  });
});

describe("applyStructure", () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const upstream = (...paths: string[]) => new Map(paths.map((p) => [p, { data: bytes(p), mode: 0o644 as const }]));
  const up = (path: string): Source => ({ kind: "up", path });
  const ours = (change: string, path: string): Source => ({ kind: "ours", change, path });
  const none = (): Reserved | null => null;
  const vendored = (p: string): Reserved | null => (p.startsWith("vendor/") ? { place: "the vendored copy vendor", refuse: false } : null);
  const change = (name: string, edits: ConstructorParameters<typeof Change>[3], withOurs: string[] = []) => {
    const c = new Change(name, scratch(), said("intent"), edits);
    for (const p of withOurs) c.write("ours", p, bytes(`ours ${p}`));
    return c;
  };
  const apply = (changes: InstanceType<typeof Change>[], files: ReturnType<typeof upstream>, held: (p: string) => Reserved | null = none) => {
    const problems: Problem[] = [];
    const { tree } = applyStructure(changes, files, problems, held);
    return { tree: Object.fromEntries([...tree].sort(([a], [b]) => (a < b ? -1 : 1))), problems };
  };
  const applied = (changes: InstanceType<typeof Change>[], files: ReturnType<typeof upstream>) => applyStructure(changes, files, [], none).applied;

  test("with no changes every file comes from upstream", () => {
    expect(apply([], upstream("a", "d/b")).tree).toEqual({ a: up("a"), "d/b": up("d/b") });
  });

  test("a file edit leaves the structure alone", () => {
    const r = apply([change("c", [{ kind: "file", path: "a" }])], upstream("a"));
    expect(r).toEqual({ tree: { a: up("a") }, problems: [] });
  });

  describe("applied", () => {
    test("counts each add, replace, delete, move and copy that applies", () => {
      const edits: Parameters<typeof change>[1] = [
        { kind: "add", path: "new.txt" },
        { kind: "replace", path: "a" },
        { kind: "delete", path: "b" },
        { kind: "move", path: "c", dest: "c2" },
        { kind: "copy", path: "d", dest: "d2" },
      ];
      expect(applied([change("c", edits, ["new.txt", "a"])], upstream("a", "b", "c", "d"))).toBe(5);
    });

    test("counts a folder copy or move as one edit", () => {
      const files = upstream("d/x", "d/y", "e/x", "e/y");
      const edits: Parameters<typeof change>[1] = [{ kind: "copy", path: "d", dest: "d2" }, { kind: "move", path: "e", dest: "e2" }];
      expect(applied([change("c", edits)], files)).toBe(2);
    });

    test("leaves out an edit that is refused, and a file edit", () => {
      const edits: Parameters<typeof change>[1] = [{ kind: "file", path: "a" }, { kind: "add", path: "a" }, { kind: "delete", path: "gone" }];
      expect(applied([change("c", edits, ["a"])], upstream("a"))).toBe(0);
    });
  });

  describe("add", () => {
    test("puts the change's ours copy at a new path", () => {
      const r = apply([change("c", [{ kind: "add", path: "new.txt" }], ["new.txt"])], upstream("a"));
      expect(r).toEqual({ tree: { a: up("a"), "new.txt": ours("c", "new.txt") }, problems: [] });
    });

    test("refuses a path upstream already has", () => {
      const r = apply([change("c", [{ kind: "add", path: "a" }], ["a"])], upstream("a"));
      expect(r.tree).toEqual({ a: up("a") });
      expect(r.problems).toEqual([{ problem: "invalid", file: "changes/c", edit: "add a", detail: "a already exists; use replace" }]);
    });

    test("refuses a path that is inside a folder upstream has at that name", () => {
      const r = apply([change("c", [{ kind: "add", path: "d" }], ["d"])], upstream("d/b"));
      expect(r.problems).toMatchObject([{ problem: "invalid", detail: "d already exists; use replace" }]);
    });

    test("needs the ours copy", () => {
      const r = apply([change("c", [{ kind: "add", path: "new.txt" }])], upstream("a"));
      expect(r.tree).toEqual({ a: up("a") });
      expect(r.problems).toMatchObject([{ problem: "invalid", edit: "add new.txt", detail: "its ours copy is missing" }]);
    });

    test("refuses a path inside a vendored copy", () => {
      const r = apply([change("c", [{ kind: "add", path: "vendor/x" }], ["vendor/x"])], upstream("a"), vendored);
      expect(r.tree).toEqual({ a: up("a") });
      expect(r.problems).toMatchObject([{ problem: "invalid", detail: "vendor/x would be written into the vendored copy vendor" }]);
    });
  });

  describe("replace", () => {
    test("swaps the source of an existing path", () => {
      const r = apply([change("c", [{ kind: "replace", path: "a" }], ["a"])], upstream("a", "b"));
      expect(r).toEqual({ tree: { a: ours("c", "a"), b: up("b") }, problems: [] });
    });

    test("reports a path upstream no longer has", () => {
      const r = apply([change("c", [{ kind: "replace", path: "gone" }], ["gone"])], upstream("a"));
      expect(r.tree).toEqual({ a: up("a") });
      expect(r.problems).toEqual([{ problem: "gone", file: "changes/c", edit: "replace gone", detail: "gone no longer exists" }]);
    });

    test("needs the ours copy", () => {
      const r = apply([change("c", [{ kind: "replace", path: "a" }])], upstream("a"));
      expect(r.tree).toEqual({ a: up("a") });
      expect(r.problems).toMatchObject([{ problem: "invalid", detail: "its ours copy is missing" }]);
    });
  });

  describe("delete", () => {
    test("drops a file", () => {
      expect(apply([change("c", [{ kind: "delete", path: "a" }])], upstream("a", "b"))).toEqual({ tree: { b: up("b") }, problems: [] });
    });

    test("drops everything under a folder, and not a sibling with the same prefix", () => {
      const r = apply([change("c", [{ kind: "delete", path: "d" }])], upstream("d/x", "d/e/y", "dd/z"));
      expect(r).toEqual({ tree: { "dd/z": up("dd/z") }, problems: [] });
    });

    test("reports a path that is not there", () => {
      const r = apply([change("c", [{ kind: "delete", path: "nope" }])], upstream("a"));
      expect(r.tree).toEqual({ a: up("a") });
      expect(r.problems).toEqual([{ problem: "gone", file: "changes/c", edit: "delete nope", detail: "nope no longer exists" }]);
    });
  });

  describe("move", () => {
    test("renames a file and keeps its source", () => {
      const r = apply([change("c", [{ kind: "move", path: "a", dest: "z" }])], upstream("a", "b"));
      expect(r).toEqual({ tree: { b: up("b"), z: up("a") }, problems: [] });
    });

    test("renames a folder's contents", () => {
      const r = apply([change("c", [{ kind: "move", path: "d", dest: "e/f" }])], upstream("d/x", "d/g/y", "k"));
      expect(r).toEqual({ tree: { "e/f/g/y": up("d/g/y"), "e/f/x": up("d/x"), k: up("k") }, problems: [] });
    });

    test("refuses to land on an existing path", () => {
      const r = apply([change("c", [{ kind: "move", path: "a", dest: "b" }])], upstream("a", "b"));
      expect(r.tree).toEqual({ a: up("a"), b: up("b") });
      expect(r.problems).toEqual([{ problem: "invalid", file: "changes/c", edit: "move a -> b", detail: "b already exists" }]);
    });

    test("refuses to land in a vendored copy", () => {
      const r = apply([change("c", [{ kind: "move", path: "a", dest: "vendor/a" }])], upstream("a"), vendored);
      expect(r.tree).toEqual({ a: up("a") });
      expect(r.problems).toMatchObject([{ problem: "invalid", detail: "vendor/a would be written into the vendored copy vendor" }]);
    });

    test("reports a path that is not there", () => {
      const r = apply([change("c", [{ kind: "move", path: "nope", dest: "z" }])], upstream("a"));
      expect(r.problems).toMatchObject([{ problem: "gone", detail: "nope no longer exists" }]);
    });
  });

  describe("copy", () => {
    test("keeps the original and adds the copy", () => {
      const r = apply([change("c", [{ kind: "copy", path: "a", dest: "z" }])], upstream("a"));
      expect(r).toEqual({ tree: { a: up("a"), z: up("a") }, problems: [] });
    });

    test("refuses to land on an existing path", () => {
      const r = apply([change("c", [{ kind: "copy", path: "a", dest: "b" }])], upstream("a", "b"));
      expect(r.tree).toEqual({ a: up("a"), b: up("b") });
      expect(r.problems).toMatchObject([{ problem: "invalid", detail: "b already exists" }]);
    });
  });

  test("a later edit sees the tree an earlier one left", () => {
    const first = change("one", [{ kind: "move", path: "a", dest: "b" }]);
    const second = change("two", [{ kind: "replace", path: "b" }, { kind: "delete", path: "c" }], ["b"]);
    expect(apply([first, second], upstream("a", "c"))).toEqual({ tree: { b: ours("two", "b") }, problems: [] });
  });

  test("one failed edit does not stop the rest", () => {
    const c = change("c", [{ kind: "delete", path: "nope" }, { kind: "delete", path: "a" }]);
    const r = apply([c], upstream("a", "b"));
    expect(r.tree).toEqual({ b: up("b") });
    expect(r.problems).toHaveLength(1);
  });

  describe("unread", () => {
    test("marks an upstream-path file edit unread when a later replace or delete supersedes it", () => {
      const edit = change("edit", [{ kind: "file", path: "a" }], ["a"]);
      const replaced = applyStructure([edit, change("over", [{ kind: "replace", path: "a" }], ["a"])], upstream("a"), [], none);
      expect(replaced.unread).toEqual(new Set(["edit\0a"]));
      const deleted = applyStructure([edit, change("drop", [{ kind: "delete", path: "a" }])], upstream("a"), [], none);
      expect(deleted.unread).toEqual(new Set(["edit\0a"]));
    });

    test("keeps an upstream-path file edit read when a copy still builds from it after a replace", () => {
      const edit = change("edit", [{ kind: "file", path: "a" }], ["a"]);
      const over = change("over", [{ kind: "copy", path: "a", dest: "b" }, { kind: "replace", path: "a" }], ["a"]);
      const r = applyStructure([edit, over], upstream("a"), [], none);
      expect(r.unread).toEqual(new Set());
    });
  });
});

describe("formats", () => {
  const refusal = (run: () => unknown): string => {
    try {
      run();
    } catch (e) {
      if (e instanceof Fail) return e.message;
      throw e;
    }
    throw new Error("expected a refusal");
  };

  const ID = "a".repeat(40);
  const OTHER = "b".repeat(40);
  const pin = (name: string, commit = ID, tree = OTHER) => ({ name, commit, tree });

  describe("build.lock", () => {
    const line = (mode: string, oid: string, path: string) => `${mode} ${oid.repeat(40)} ${path}\n`;

    test("merge conflict markers are not entries", () => {
      const text = "<<<<<<< HEAD\n" + line("100644", "a", "a.txt") + "||||||| base\n" + line("100644", "c", "a.txt") + "=======\n"
        + line("100755", "b", "b.sh") + ">>>>>>> b2\n";
      expect([...parseBuildLock(text)].map(([path, stamp]) => [path, stamp.oid[0]])).toEqual([["a.txt", "c"], ["b.sh", "b"]]);
      expect(parseBuildLock("<<<<<<<\n=======\r\n>>>>>>>\n").size).toBe(0);
    });

    test("a path that only looks like a marker is still an entry", () => {
      expect([...parseBuildLock(line("100644", "a", "======= x") + line("100644", "b", "<<<<<<<x"))].map(([path]) => path)).toEqual(["======= x", "<<<<<<<x"]);
    });
  });

  describe("hasConflictMarker", () => {
    test.each([
      ["<<<<<<<\n", true],
      [">>>>>>>\n", true],
      ["<<<<<<<\r\n", true],
      [">>>>>>>\r\n", true],
      ["<<<<<<<\r", true],
      [">>>>>>>\r", true],
      ["<<<<<<< ours\n", true],
      [">>>>>>> theirs\r\n", true],
      ["<<<<<<<foo\n", false],
      ["<<<<<<<foo\r\n", false],
      ["<<<<<<<\rfoo\n", false],
      ["<<<<<<<\r\r\n", false],
      ["a <<<<<<< b\n", false],
    ])("checks %j as %s", (text, expected) => {
      expect(hasConflictMarker(text)).toBe(expected);
    });
  });

  describe("upstream.lock", () => {
    const entry = (name: string) => `    {\n      "name": ${JSON.stringify(name)},\n      "commit": "${ID}",\n      "tree": "${OTHER}"\n    }`;

    test("writes the pins sorted by name by code point, name first, as UTF-8", () => {
      const text = lockText([pin("lib"), pin("é"), pin("2"), pin("Zed")]);
      expect(text).toBe(`{\n  "version": 1,\n  "upstreams": [\n${["2", "Zed", "lib", "é"].map(entry).join(",\n")}\n  ]\n}\n`);
    });

    test("reads back what it writes", () => {
      const pins = [pin("2"), pin("Zed"), pin("lib", OTHER, ID), pin("é")];
      expect(parseLock(lockText([...pins].reverse()))).toEqual(pins);
    });

    test("writes no pins as an empty list", () => {
      expect(lockText([])).toBe('{\n  "version": 1,\n  "upstreams": []\n}\n');
    });

    const lock = (upstreams: string, version = '"version": 1, ') => `{${version}"upstreams": [${upstreams}]}`;
    const lib = `{"name": "lib", "commit": "${ID}", "tree": "${OTHER}"}`;
    const lockFix = 'It holds {"version": 1, "upstreams": [{"name": ..., "commit": ..., "tree": ...}]}, one entry per upstream, sorted by name.';

    test("refuses text that isn't JSON, naming the file", () => {
      expect(refusal(() => parseLock("<<<<<<< HEAD\n"))).toBe(`.patchbook/upstream.lock isn't JSON: line 1, column 1: "<<<<<<<" is not a JSON value. ${lockFix}`);
    });

    test("refuses NaN as a value", () => {
      expect(refusal(() => parseLock(lock(`{"name": "lib", "commit": NaN, "tree": "${OTHER}"}`))))
        .toBe(`.patchbook/upstream.lock isn't JSON: line 1, column 56: "NaN" is not a JSON value. ${lockFix}`);
    });

    test("refuses a value of the wrong type, naming its path", () => {
      expect(refusal(() => parseLock(lock(`${lib}, {"name": "x", "commit": 7, "tree": "${OTHER}"}`))))
        .toStartWith(".patchbook/upstream.lock: upstreams[1].commit must be a full object id (40 or 64 lowercase hex digits), not 7. ");
    });

    test("refuses an id that isn't a full lowercase hex id", () => {
      expect(refusal(() => parseLock(lock(`{"name": "lib", "commit": "abc", "tree": "${OTHER}"}`)))).toContain("upstreams[0].commit must be a full object id");
    });

    test("refuses a missing field", () => {
      expect(refusal(() => parseLock(lock(`${lib}, {"name": "x", "commit": "${ID}"}`)))).toStartWith(".patchbook/upstream.lock: upstreams[1].tree is missing. ");
    });

    test("refuses a name twice", () => {
      expect(refusal(() => parseLock(lock(`${lib}, ${lib}`)))).toStartWith(".patchbook/upstream.lock: upstreams[1] names lib, as upstreams[0] does. ");
    });

    test("refuses the lock from before it had a version, saying how to fix it", () => {
      const old = JSON.stringify({ lib: { commit: ID, tree: OTHER } });
      expect(refusal(() => parseLock(old))).toBe(
        '.patchbook/upstream.lock has no version, so an older patchbook wrote it. It holds {"version": 1, "upstreams": [{"name": ..., "commit": ..., "tree": ...}]}, one entry per upstream, sorted by name.',
      );
    });

    test("refuses another version", () => {
      expect(refusal(() => parseLock(lock(lib, '"version": 2, ')))).toStartWith(".patchbook/upstream.lock is version 2, from a newer patchbook; this one reads version 1. ");
    });

    test("ignores a key it doesn't know", () => {
      expect(parseLock(`{"version": 1, "note": "x", "upstreams": [{"name": "lib", "commit": "${ID}", "tree": "${OTHER}", "extra": 1}]}`)).toEqual([pin("lib")]);
    });
  });

  describe("last-sync.json", () => {
    const report = (name: string, from: string | null): SyncReport => ({
      name, from, to: ID, upstream: ["changed café/é.txt"], merged: [{ change: "shout", path: "a.txt" }],
      conflicts: [{ change: "shout", path: "b.txt", count: 2 }, { change: "shout", path: "c.bin", detail: "binary file changed upstream" }],
      gone: [{ change: "shout", path: "d.txt", maybe: ["e.txt"] }], replacedUpstreamChanged: ["shout: f.txt"],
    });
    const doc: LastSync = { version: 2, upstreams: [report("lib", null), report("2", OTHER)] };
    const entry = (name: string, from: string) => [
      "    {",
      `      "name": "${name}",`,
      `      "from": ${from},`,
      `      "to": "${ID}",`,
      '      "upstream": [',
      '        "changed café/é.txt"',
      "      ],",
      '      "merged": [',
      "        {",
      '          "change": "shout",',
      '          "path": "a.txt"',
      "        }",
      "      ],",
      '      "conflicts": [',
      "        {",
      '          "change": "shout",',
      '          "path": "b.txt",',
      '          "count": 2',
      "        },",
      "        {",
      '          "change": "shout",',
      '          "path": "c.bin",',
      '          "detail": "binary file changed upstream"',
      "        }",
      "      ],",
      '      "gone": [',
      "        {",
      '          "change": "shout",',
      '          "path": "d.txt",',
      '          "maybe": [',
      '            "e.txt"',
      "          ]",
      "        }",
      "      ],",
      '      "replacedUpstreamChanged": [',
      '        "shout: f.txt"',
      "      ]",
      "    }",
    ].join("\n");

    test("writes the reports in the order given, name first, as UTF-8", () => {
      expect(lastSyncText(doc)).toBe(`{\n  "version": 2,\n  "upstreams": [\n${entry("lib", "null")},\n${entry("2", `"${OTHER}"`)}\n  ]\n}\n`);
    });

    test("reads back what it writes, both kinds of conflict included", () => {
      expect(parseLastSync(lastSyncText(doc))).toEqual(doc);
    });

    const text = (change: (r: Record<string, unknown>) => void, version: unknown = 2): string => {
      const r: Record<string, unknown> = JSON.parse(lastSyncText(doc)).upstreams[1];
      change(r);
      return JSON.stringify({ version, upstreams: [r] });
    };
    const what = ".patchbook/last-sync.json";
    const fix = "It only reports past syncs: delete it, and the next patchbook sync writes a new one.";

    test("refuses text that isn't JSON", () => {
      expect(refusal(() => parseLastSync("{ not json"))).toBe(`${what} isn't JSON: line 1, column 3: expected a key in double quotes, not "n". ${fix}`);
      expect(refusal(() => parseLastSync('{"version": 2, "upstreams": [{"count": NaN}]}')))
        .toBe(`${what} isn't JSON: line 1, column 40: "NaN" is not a JSON value. ${fix}`);
    });

    test("refuses a field of the wrong type, naming its path, and says how to fix the file", () => {
      expect(refusal(() => parseLastSync(text((r) => (r["merged"] = {}))))).toBe(`${what}: upstreams[0].merged must be a list, not an object. ${fix}`);
      expect(refusal(() => parseLastSync(text((r) => (r["from"] = 7))))).toStartWith(`${what}: upstreams[0].from must be a full object id`);
    });

    test("refuses a missing field", () => {
      expect(refusal(() => parseLastSync(text((r) => delete r["to"])))).toBe(`${what}: upstreams[0].to is missing. ${fix}`);
    });

    test("refuses a count that isn't a whole number", () => {
      const bad = text((r) => (r["conflicts"] = [{ change: "x", path: "y", count: 0 }])).replace('"count":0', '"count":1e400');
      expect(refusal(() => parseLastSync(bad))).toBe(`${what}: upstreams[0].conflicts[0].count must be a whole number from 0, not Infinity. ${fix}`);
    });

    test("refuses a conflict that is neither kind, naming the field it lacks", () => {
      expect(refusal(() => parseLastSync(text((r) => (r["conflicts"] = [{ change: "x", path: "y" }]))))).toBe(`${what}: upstreams[0].conflicts[0].detail is missing. ${fix}`);
    });

    test("refuses a name twice", () => {
      const twice = JSON.stringify({ version: 2, upstreams: [JSON.parse(lastSyncText(doc)).upstreams[0], JSON.parse(lastSyncText(doc)).upstreams[0]] });
      expect(refusal(() => parseLastSync(twice))).toBe(`${what}: upstreams[1] names lib, as upstreams[0] does. ${fix}`);
    });

    test("refuses the first version and the report from before versions", () => {
      expect(refusal(() => parseLastSync(text(() => {}, 1)))).toBe(`${what} is version 1, and this patchbook reads version 2. ${fix}`);
      const unversioned = JSON.stringify({ upstreams: { upstream: { from: null, to: ID } } });
      expect(refusal(() => parseLastSync(unversioned))).toBe(`${what} has no version, so an older patchbook wrote it. ${fix}`);
    });

    test("refuses the old snake_case key", () => {
      expect(refusal(() => parseLastSync(text((r) => ((r["replaced_upstream_changed"] = r["replacedUpstreamChanged"]), delete r["replacedUpstreamChanged"])))))
        .toBe(`${what}: upstreams[0].replacedUpstreamChanged is missing. ${fix}`);
    });
  });

  describe("a placeholder file with format = json", () => {
    test("gives each key a string, or a list of strings joined with a comma and a space", () => {
      const read = parsePlaceholders('{"greet": "Say hello.", "tools": ["a", "b"], "none": [], "naïve": "é"}', "strings.json");
      expect([...read]).toEqual([["greet", "Say hello."], ["tools", "a, b"], ["none", ""], ["naïve", "é"]]);
    });

    test("skips a key that starts with an underscore, whatever it holds", () => {
      expect([...parsePlaceholders('{"_note": 5, "_list": [1, {}], "a": "x"}', "strings.json")]).toEqual([["a", "x"]]);
    });

    test("takes constructor as a name like any other, and __proto__ as a comment", () => {
      expect([...parsePlaceholders('{"__proto__": 1, "constructor": "x"}', "strings.json")]).toEqual([["constructor", "x"]]);
    });

    test("refuses text that isn't JSON, naming the file", () => {
      expect(refusal(() => parsePlaceholders("greet: hi", "strings.json"))).toBe('strings.json isn\'t JSON: line 1, column 1: "greet" is not a JSON value.');
      expect(refusal(() => parsePlaceholders('{"a": NaN}', "strings.json"))).toBe('strings.json isn\'t JSON: line 1, column 7: "NaN" is not a JSON value.');
    });

    test("refuses a document that isn't an object", () => {
      expect(refusal(() => parsePlaceholders('["a"]', "strings.json"))).toBe("strings.json must be an object, not a list.");
    });

    test("refuses a value that is neither, naming the key and what it is", () => {
      expect(refusal(() => parsePlaceholders('{"enabled": true}', "strings.json"))).toBe('strings.json: "enabled" must be a string or a list of strings, not true.');
      expect(refusal(() => parsePlaceholders('{"n": 1}', "strings.json"))).toBe('strings.json: "n" must be a string or a list of strings, not 1.');
      expect(refusal(() => parsePlaceholders('{"n": null}', "strings.json"))).toBe('strings.json: "n" must be a string or a list of strings, not null.');
      expect(refusal(() => parsePlaceholders('{"n": {"a": "b"}}', "strings.json"))).toBe('strings.json: "n" must be a string or a list of strings, not an object.');
    });

    test("refuses a list with something other than a string in it, naming the item", () => {
      expect(refusal(() => parsePlaceholders('{"a": ["x", 1]}', "strings.json"))).toBe('strings.json: "a"[1] must be a string, not 1.');
    });
  });
});

const SANDBOX_CONFIG = join(sandbox, "config", "patchbook", "config.toml");
const inSandbox = USER_CONFIG === SANDBOX_CONFIG;

test("settings.ts reads the user config from the sandbox", () => {
  expect({ actual: USER_CONFIG, expectedSandbox: SANDBOX_CONFIG }).toEqual({ actual: SANDBOX_CONFIG, expectedSandbox: SANDBOX_CONFIG });
});

test("no other test file loads a module outside src/lib, which could read settings before this file's sandbox", () => {
  const others = readdirSync(new URL(".", import.meta.url)).filter((f) => f.endsWith(".ts") && f !== "units.test.ts");
  const loading = /^import (?!type )[^;]*?from "\.\.\/src\/(?!lib\/)|import\("\.\.\/src\/(?!lib\/)/m;
  expect(others.filter((f) => loading.test(readFileSync(new URL(f, import.meta.url), "utf8")))).toEqual([]);
});

describe.skipIf(!inSandbox)("intentSettings", () => {
  const VARS = ["PATCHBOOK_PROVIDER", "PATCHBOOK_MODEL", "PATCHBOOK_EFFORT"];
  const claude = PROVIDERS.get("claude")!;
  const codex = PROVIDERS.get("codex")!;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries([...VARS, "PATH"].map((k) => [k, process.env[k]]));
    for (const k of VARS) delete process.env[k];
    if (inSandbox) rmSync(USER_CONFIG, { force: true });
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const user = (text: string): void => void put(USER_CONFIG, text);
  const project = async (intent = ""): Promise<Opened> => {
    const root = scratch();
    put(join(root, ".patchbook", "config.toml"), `[[upstream]]\nremote = "https://example.com/x.git"\nmount = ""\n${intent}`);
    return Book.open(root);
  };
  const sources = (book: Opened | null) => {
    const map: Layers = new Map();
    const chosen = intentSettings(book, true, map);
    return { chosen, map: Object.fromEntries(map) };
  };

  test("with nothing set it uses the provider's own defaults", () => {
    process.env["PATCHBOOK_PROVIDER"] = "codex";
    expect(sources(null)).toEqual({
      chosen: ["codex", codex.model, codex.effort],
      map: { "intent.provider": "env" },
    });
  });

  test("the env var beats the project, and the project beats the user", async () => {
    user('[intent]\nmodel = "from-user"\neffort = "user-effort"\n');
    const book = await project('[intent]\nmodel = "from-project"\neffort = "project-effort"\n');
    process.env["PATCHBOOK_PROVIDER"] = "claude";
    process.env["PATCHBOOK_MODEL"] = "from-env";
    expect(sources(book)).toEqual({
      chosen: ["claude", "from-env", "project-effort"],
      map: { "intent.provider": "env", "intent.model": "env", "intent.effort": "project" },
    });
  });

  test("the user config applies when nothing above it does", async () => {
    user('[intent]\nprovider = "codex"\nmodel = "from-user"\n');
    const book = await project();
    expect(sources(book)).toEqual({
      chosen: ["codex", "from-user", codex.effort],
      map: { "intent.provider": "user", "intent.model": "user" },
    });
  });

  test("the project's provider beats the user's", async () => {
    user('[intent]\nprovider = "codex"\n');
    const book = await project('[intent]\nprovider = "claude"\n');
    expect(sources(book).chosen).toEqual(["claude", claude.model, claude.effort]);
    expect(sources(book).map["intent.provider"]).toBe("project");
  });

  test("a model written for another provider is skipped", async () => {
    const book = await project('[intent]\nprovider = "claude"\nmodel = "claude-only"\neffort = "max"\n');
    process.env["PATCHBOOK_PROVIDER"] = "codex";
    expect(sources(book)).toEqual({
      chosen: ["codex", codex.model, codex.effort],
      map: { "intent.provider": "env" },
    });
  });

  test("the skip falls through to the next layer that fits", async () => {
    user('[intent]\nmodel = "for-anyone"\n');
    const book = await project('[intent]\nprovider = "claude"\nmodel = "claude-only"\n');
    process.env["PATCHBOOK_PROVIDER"] = "codex";
    expect(sources(book).chosen).toEqual(["codex", "for-anyone", codex.effort]);
    expect(sources(book).map["intent.model"]).toBe("user");
  });

  test("a model with no provider beside it applies to whichever provider is chosen", async () => {
    const book = await project('[intent]\nmodel = "any"\n');
    process.env["PATCHBOOK_PROVIDER"] = "codex";
    expect(sources(book).chosen).toEqual(["codex", "any", codex.effort]);
  });

  test("a model written for this provider applies", async () => {
    const book = await project('[intent]\nprovider = "codex"\nmodel = "mine"\n');
    expect(sources(book).chosen).toEqual(["codex", "mine", codex.effort]);
  });

  test("an env var does not need to match the provider", () => {
    process.env["PATCHBOOK_PROVIDER"] = "claude";
    process.env["PATCHBOOK_EFFORT"] = "low";
    expect(sources(null).chosen).toEqual(["claude", claude.model, "low"]);
  });

  test("an empty env var counts as unset", async () => {
    const book = await project('[intent]\nmodel = "from-project"\n');
    process.env["PATCHBOOK_PROVIDER"] = "claude";
    process.env["PATCHBOOK_MODEL"] = "";
    expect(sources(book).chosen[1]).toBe("from-project");
  });

  test("the model and the effort are chosen on their own", async () => {
    const book = await project('[intent]\neffort = "project-effort"\n');
    process.env["PATCHBOOK_PROVIDER"] = "claude";
    process.env["PATCHBOOK_MODEL"] = "env-model";
    expect(sources(book).chosen).toEqual(["claude", "env-model", "project-effort"]);
  });

  test("an unknown provider is refused", () => {
    process.env["PATCHBOOK_PROVIDER"] = "gemini";
    expect(() => intentSettings(null, true)).toThrow(Fail);
    expect(() => intentSettings(null, true)).toThrow('intent.provider is one of claude, codex, none, not "gemini"');
  });

  test("an unknown provider is quoted as written, whatever it holds", () => {
    process.env["PATCHBOOK_PROVIDER"] = "a'b";
    expect(() => intentSettings(null, true)).toThrow('intent.provider is one of claude, codex, none, not "a\'b"');
    process.env["PATCHBOOK_PROVIDER"] = "gem ini ";
    expect(() => intentSettings(null, true)).toThrow('intent.provider is one of claude, codex, none, not "gem ini "');
  });

  test("a setting of the wrong type is refused, naming the file", async () => {
    process.env["PATCHBOOK_PROVIDER"] = "claude";
    const book = await project("[intent]\nmodel = 3\n");
    expect(() => intentSettings(book, true)).toThrow(`intent.model in ${join(book.dir, "config.toml")} can't be 3`);
  });
});

describe("recordedModes", () => {
  const regular: Mode[] = [0o644, 0o755];
  const file = (mode: Mode) => ({ data: new Uint8Array(), mode });
  const worlds = regular.flatMap((now) => [true, false].flatMap((chosen) => [...regular, undefined].flatMap((up) =>
    ([null, ...regular] as (Mode | null)[]).flatMap((ours) => ([null, ...regular] as (Mode | null)[]).flatMap((base) => {
      if (ours === null && base !== null) return [];
      const built = ours === null ? up : outputMode(file(ours), base === null ? null : file(base), up === undefined ? undefined : file(up));
      return [{ now: { ...file(now), chosen }, built, up, had: { ours, base } }];
    })))));

  test("the recorded copies build the meant mode", () => {
    for (const w of worlds) {
      const { ours, base } = recordedModes(w.now, w.built, w.up, w.had);
      const builds = outputMode(file(ours), base === null ? null : file(base), w.up === undefined ? undefined : file(w.up));
      expect({ ...w, builds }).toEqual({ ...w, builds: meantMode(w.now, w.built) });
    }
  });

  test("a bit that isn't the user's leaves the copies as they were", () => {
    for (const w of worlds.filter((w) => !w.now.chosen && w.had.ours !== null)) {
      const left: { ours: Mode | null; base: Mode | null } = recordedModes(w.now, w.built, w.up, w.had);
      expect({ ...w, left }).toEqual({ ...w, left: w.had });
    }
  });
});

describe.skipIf(!inSandbox)("writeIntents", () => {
  const ambient = process.env["PATCHBOOK_PROVIDER"];

  afterEach(() => {
    PROVIDERS.delete("sh");
    if (ambient === undefined) delete process.env["PATCHBOOK_PROVIDER"];
    else process.env["PATCHBOOK_PROVIDER"] = ambient;
  });

  const X = { name: "x", named: true, parts: [] };

  const answering = async (script: string): Promise<Opened> => {
    PROVIDERS.set("sh", { model: "m", effort: "e", command: () => ["sh", "-c", `cat >/dev/null; ${script}`] });
    process.env["PATCHBOOK_PROVIDER"] = "sh";
    rmSync(USER_CONFIG, { force: true });
    const root = scratch();
    put(join(root, ".patchbook", "config.toml"), '[[upstream]]\nremote = "https://example.com/x.git"\nmount = ""\n');
    return Book.open(root);
  };

  test("shows the last 500 characters of a failed model's errors without splitting one", async () => {
    const book = await answering(`printf '${"😀".repeat(600)}!' >&2; exit 1`);
    expect(() => writeIntents(book, new Map(), X, [])).toThrow(`sh failed: "${"😀".repeat(499)}!".`);
  });

  test("quotes a failed model's errors, so an escape sequence or a format character in them never reaches the terminal raw", async () => {
    const book = await answering(`printf 'x\\033[2Jy \\342\\200\\256 z \\302\\233 é中😀' >&2; exit 1`);
    expect(() => writeIntents(book, new Map(), X, [])).toThrow(`sh failed: "x\\u001b[2Jy \\u202e z \\u009b é中😀".`);
  });

  test("shows the first 500 characters of an unusable reply without splitting one", async () => {
    const book = await answering(`printf '!${"😀".repeat(600)}'`);
    expect(() => writeIntents(book, new Map(), X, [])).toThrow(`.\n!${"😀".repeat(499)}`);
  });

  test("lists a change with no intent as (no intent yet) in the prompt, never None or nothing", async () => {
    const book = await answering("true");
    const prompt = join(scratch(), "prompt.txt");
    PROVIDERS.set("sh", { model: "m", effort: "e", command: () => ["sh", "-c", `cat >${prompt}; echo '{"intent": "Do x."}'`] });
    const changes = new Map([
      ["blank", new Change("blank", "", null)],
      ["said", new Change("said", "", said("Say it."))],
    ]);
    writeIntents(book, changes, X, []);
    const text = readFileSync(prompt, "utf8");
    expect(text).toContain("blank: (no intent yet)\nsaid: Say it.");
    expect(text).not.toContain("None");
  });

  describe("the reply shape", () => {
    const PICK = { name: null, named: true, parts: [{ line: "a.txt: added, +1 -0 lines", diff: "" }] };
    const PARAGRAPHS = { name: null, named: false, parts: [] };
    const R = { key: "r", was: "Old r.", parts: [] };

    const asking = async (reply: string) => {
      const book = await answering("true");
      const prompt = join(scratch(), "prompt.txt");
      PROVIDERS.set("sh", { model: "m", effort: "e", command: () => ["sh", "-c", `cat >${prompt}; echo '${reply}'`] });
      return { book, prompt };
    };

    test("a picked change's intent is the reply's intent, not a key of intents", async () => {
      const { book } = await asking('{"change": "new-name", "intent": "Do it."}');
      const got = writeIntents(book, new Map(), PICK, []);
      expect(got.change).toBe("new-name");
      expect([...got.intents]).toEqual([["new-name", "Do it."]]);
    });

    test("an intents key for a path is no substitute for the intent", async () => {
      const { book } = await asking('{"change": "new-name", "intents": {"a.txt": "Do it."}}');
      expect(() => writeIntents(book, new Map(), PICK, [])).toThrow("intent is missing");
    });

    test("a blank or null intent is unusable", async () => {
      for (const [intent, why] of [['""', "blank"], ["null", "null"]]) {
        const { book } = await asking(`{"change": "new-name", "intent": ${intent}}`);
        expect(() => writeIntents(book, new Map(), PICK, [])).toThrow(`intent is ${why}`);
      }
    });

    test("new block entries take their intent from intent, and each refresh from intents under its own key", async () => {
      const { book } = await asking('{"intent": "Tweak.", "intents": {"r": "New r."}}');
      expect([...writeIntents(book, new Map(), PARAGRAPHS, [R]).intents]).toEqual([["paragraphs", "Tweak."], ["r", "New r."]]);
    });

    test("a refresh with no fresh edits is read from intents alone", async () => {
      const { book } = await asking('{"intents": {"r": "New r."}}');
      expect([...writeIntents(book, new Map(), null, [R]).intents]).toEqual([["r", "New r."]]);
    });

    test("a refresh that intents leaves out is unusable", async () => {
      const { book } = await asking('{"change": "new-name", "intent": "Do it."}');
      expect(() => writeIntents(book, new Map(), PICK, [R])).toThrow("intents.r is missing");
    });

    test("a picked change that is also a refresh gets the one intent in intent, and intents need not repeat it", async () => {
      const { book } = await asking('{"change": "r", "intent": "Old r, and a.txt."}');
      const got = writeIntents(book, new Map([["r", new Change("r", "", said("Old r."))]]), PICK, [R]);
      expect([...got.intents]).toEqual([["r", "Old r, and a.txt."]]);
    });

    test("intent wins over a contradicting intents entry for the change it picked", async () => {
      const { book } = await asking('{"change": "r", "intent": "Old r, and a.txt.", "intents": {"r": "Other."}}');
      expect(writeIntents(book, new Map(), PICK, [R]).intents.get("r")).toBe("Old r, and a.txt.");
    });

    test("the prompt asks for intent beside change, and for intents only when a refresh is named", async () => {
      const alone = await asking('{"change": "n", "intent": "i"}');
      writeIntents(alone.book, new Map(), PICK, []);
      expect(readFileSync(alone.prompt, "utf8")).toContain('Reply with only a JSON object: {"change": "<name>", "intent": "<intent>"}.');
      const joined = await asking('{"change": "n", "intent": "i", "intents": {"r": "j"}}');
      writeIntents(joined.book, new Map(), PICK, [R]);
      const text = readFileSync(joined.prompt, "utf8");
      expect(text).toContain('{"change": "<name>", "intent": "<intent>", "intents": {"<name>": "<intent>", ...}}');
      expect(text).toContain('If you pick a change named below, put its intent in "intent" and leave it out of "intents".');
    });
  });
});

describe("a message quotes a value from outside in double quotes", () => {
  const refusal = (fn: () => unknown): string => {
    try {
      fn();
    } catch (e) {
      if (e instanceof Fail) return e.message;
      throw e;
    }
    throw new Error("expected a refusal");
  };
  const book = async (config: string, hooks?: string): Promise<Opened> => {
    const root = scratch();
    put(join(root, ".patchbook", "config.toml"), `${config}[[upstream]]\nremote = "https://example.com/x.git"\nmount = ""\n`);
    if (hooks !== undefined) put(join(root, ".patchbook", "hooks.ts"), hooks);
    return Book.open(root);
  };

  describe.skipIf(!inSandbox)("a setting's env var", () => {
    const ambient = process.env["PATCHBOOK_HOOK"];
    afterEach(() => {
      if (ambient === undefined) delete process.env["PATCHBOOK_HOOK"];
      else process.env["PATCHBOOK_HOOK"] = ambient;
    });

    test("that is not true or false is quoted as written", () => {
      for (const [raw, shown] of [["maybe", '"maybe"'], ["a'b", `"a'b"`], ["maybe ", '"maybe "']] as const) {
        process.env["PATCHBOOK_HOOK"] = raw;
        expect(refusal(() => setting("hook.enabled"))).toBe(`hook.enabled is true or false, not ${shown}`);
      }
    });
  });

  test("a placeholder no source holds is quoted", async () => {
    const b = await book('[placeholders.snip]\nfile = ".patchbook/snip.json"\nformat = "json"\n');
    put(join(b.root, ".patchbook", "snip.json"), "{}");
    const unknown: string[] = [];
    new Rules(b, new Set()).expand("{{snip:a'b}} {{snip:greet }}", (detail) => unknown.push(detail));
    expect(unknown).toEqual([`unknown snip "a'b"`, 'unknown snip "greet "']);
  });

  test("a placeholder hook's answer that is not a string names the kind and the key in quotes", async () => {
    const b = await book("", "export const placeholder = () => 1;\n");
    expect(refusal(() => b.hooks.placeholder!("a'b", "n"))).toContain(`placeholder("a'b", "n") returned number, not a string`);
  });

  test("an export of hooks.ts that is not a hook is quoted", async () => {
    await expect(book("", "export const blockterms = () => [];\n")).rejects.toThrow('"blockterms" isn\'t a hook; did you mean `blockTerms`?');
    await expect(book("", 'const x = 1;\nexport { x as "a\'b " };\n')).rejects.toThrow(`"a'b " isn't a hook.`);
  });

  test("a layout that is neither folder nor fork is quoted, or shown as JSON when it is not text", async () => {
    for (const [value, shown] of [['"bogus"', '"bogus"'], [`"a'b"`, `"a'b"`], ['"fork "', '"fork "'], ["3", "3"]] as const) {
      await expect(book(`layout = ${value}\n`)).rejects.toThrow(`layout must be folder or fork, not ${shown}`);
    }
  });

  test("an [output] folder is quoted as written in what is wrong with it", async () => {
    for (const [to, shown, why] of [
      ["../a'b", `"../a'b"`, "is outside the repo."],
      ["../out ", '"../out "', "is outside the repo."],
      [".", '"."', "is the repo root."],
      [".patchbook/o'ut", `".patchbook/o'ut"`, "is inside .patchbook."],
    ] as const) {
      await expect(book(`layout = "folder"\n[output]\nto = ${JSON.stringify(to)}\n`)).rejects.toThrow(`[output] to ${shown} ${why}`);
    }
  });
});

describe("formatChange", () => {
  const roundTrip = (intent: Intent | null) => {
    const text = formatChange(new Change("c", "", intent));
    return { text, read: parseChange(put(join(scratch(), "c", "CHANGE.md"), text), () => {}).intent };
  };

  test("writes a change with no intent as an empty intent line that reads back as none, never None", () => {
    expect(roundTrip(null)).toEqual({ text: "# c\n\nintent:\n\nedits:\n", read: null });
  });

  test("writes an intent someone wrote on the intent line", () => {
    expect(roundTrip({ text: "Shout.", by: "author" })).toEqual({ text: "# c\n\nintent: Shout.\n\nedits:\n", read: { text: "Shout.", by: "author" } });
  });

  test("marks an intent patchbook wrote on its line, and reads the mark back", () => {
    expect(roundTrip({ text: "Adds a.md.", by: "patchbook" })).toEqual({
      text: "# c\n\nintent (by patchbook): Adds a.md.\n\nedits:\n",
      read: { text: "Adds a.md.", by: "patchbook" },
    });
  });
});

describe("parseChange reads the intent", () => {
  const intentOf = (body: string) => parseChange(put(join(scratch(), "c", "CHANGE.md"), `# c\n\n${body}\n\nedits:\n- add a.md\n`), () => {}).intent;

  test("of a CHANGE.md written before patchbook marked its own intents as someone's", () => {
    expect(intentOf("intent: Ship a.md.")).toEqual({ text: "Ship a.md.", by: "author" });
  });

  test("on more than one line, joined with spaces, with or without the mark", () => {
    expect(intentOf("intent: Ship\n  a.md.")).toEqual({ text: "Ship a.md.", by: "author" });
    expect(intentOf("intent (by patchbook): Adds\na.md.")).toEqual({ text: "Adds a.md.", by: "patchbook" });
  });

  test("blank, with or without the mark, as none", () => {
    expect(intentOf("intent:")).toBeNull();
    expect(intentOf("intent:   ")).toBeNull();
    expect(intentOf("intent (by patchbook):")).toBeNull();
  });
});

test("the intent settings' help says patchbook writes the intent when no model does (#352)", () => {
  expect(SETTINGS["intent.timeout"].help).toBe("seconds to wait for the model before patchbook writes the intent from the edits");
  expect(SETTINGS["intent.provider"].help).toEndWith("or none so record writes intents from the edits");
});

describe("an intent patchbook writes from the edits", () => {
  const cases: [string, Edit[], string, string][] = [
    ["a file edit", [{ kind: "file", path: "skills/a/SKILL.md" }], "Edits skills/a/SKILL.md.", "edit-skills-a-skill-md"],
    ["an add", [{ kind: "add", path: "skills/b/SKILL.md" }], "Adds skills/b/SKILL.md.", "add-skills-b-skill-md"],
    ["a replace", [{ kind: "replace", path: "logo.png" }], "Replaces logo.png.", "replace-logo-png"],
    ["a delete", [{ kind: "delete", path: "skills/old" }], "Deletes skills/old.", "delete-skills-old"],
    ["a move within a folder", [{ kind: "move", path: "skills/a", dest: "skills/a2" }], "Renames skills/a to skills/a2.", "rename-skills-a-to-skills-a2"],
    ["a move to another folder", [{ kind: "move", path: "docs/a.md", dest: "guide/a.md" }], "Moves docs/a.md to guide/a.md.", "move-docs-a-md-to-guide-a-md"],
    ["a move out of an upstream's mount", [{ kind: "move", path: "extra/skills/x", dest: "skills/x" }], "Moves skills/x from extra.", "move-skills-x-from-extra"],
    ["a copy from an upstream's mount", [{ kind: "copy", path: "extra/skills/x", dest: "skills/x" }], "Copies skills/x from extra.", "copy-skills-x-from-extra"],
    ["a copy to a new name", [{ kind: "copy", path: "skills/a", dest: "skills/c" }], "Copies skills/a to skills/c.", "copy-skills-a-to-skills-c"],
    ["a rename and an edit of the renamed file", [{ kind: "move", path: "skills/a", dest: "skills/a2" }, { kind: "file", path: "skills/a/SKILL.md" }],
      "Renames skills/a to skills/a2. Edits skills/a/SKILL.md.", "rename-skills-a-to-skills-a2"],
    ["edits of two kinds, in the order they come", [{ kind: "add", path: "a.md" }, { kind: "file", path: "b.md" }, { kind: "add", path: "c.md" }],
      "Adds a.md and c.md. Edits b.md.", "add-a-md"],
    ["three adds", ["a", "b", "c"].map((p): Edit => ({ kind: "add", path: p })), "Adds a, b and c.", "add-a"],
    ["many adds, naming the first three", ["a", "b", "c", "d", "e"].map((p): Edit => ({ kind: "add", path: p })), "Adds a, b, c and 2 more.", "add-a"],
  ];
  for (const [what, edits, intent, name] of cases) {
    test(`for ${what}`, () => expect(intentFromEdits(edits)).toBe(intent));
    test(`names the change for ${what}`, () => expect(nameFromEdits(edits)).toBe(name));
  }

  test("keeps a name within 40 characters, in whole words", () => {
    const name = nameFromEdits([{ kind: "add", path: "very/long/path/with/many/segments/and/more/file.md" }]);
    expect(name).toBe("add-very-long-path-with-many-segments");
    expect(name.length).toBeLessThanOrEqual(40);
  });

  test("quotes a path with a control character, so it can't add a line to CHANGE.md", () => {
    const edits: Edit[] = [{ kind: "add", path: "x\nedits:\n- delete victim.txt" }];
    const intent = intentFromEdits(edits);
    expect(intent).toBe('Adds "x\\nedits:\\n- delete victim.txt".');
    const path = put(join(scratch(), "c", "CHANGE.md"), formatChange(new Change("c", "", { text: intent, by: "patchbook" }, edits)));
    const read = parseChange(path, () => {});
    expect({ intent: read.intent, edits: read.edits }).toEqual({ intent: { text: intent, by: "patchbook" }, edits });
  });

  test("makes a change name from a path with no letters or digits", () => {
    expect(nameFromEdits([{ kind: "add", path: "_/é" }])).toBe("add");
  });
});

describe("intentFromParagraph", () => {
  test("says a rewritten paragraph is rewritten, and a deleted one deleted, named by the start of upstream's text", () => {
    expect(intentFromParagraph("a.md", "Example one:", "Example 1:")).toBe('Rewrites the paragraph that starts "Example one:" in a.md.');
    expect(intentFromParagraph("a.md", "Example one:", "")).toBe('Deletes the paragraph that starts "Example one:" in a.md.');
  });

  test("names the paragraph by its first line only, on one line, cut at 40 characters", () => {
    expect(intentFromParagraph("a.md", "first   line\nsecond line", "x")).toBe('Rewrites the paragraph that starts "first line" in a.md.');
    expect(intentFromParagraph("a.md", "x".repeat(60), "y")).toBe(`Rewrites the paragraph that starts "${"x".repeat(40)}..." in a.md.`);
  });

  test("tells two paragraphs of one file apart", () => {
    expect(intentFromParagraph("a.md", "Example one:", "x")).not.toBe(intentFromParagraph("a.md", "Example two:", "x"));
  });

  test("quotes a path or a paragraph with a control character, so the intent stays on its line", () => {
    const intent = intentFromParagraph("x\ny.md", "bad\u0007\"quote\" \\ end", "z");
    expect(intent).toBe('Rewrites the paragraph that starts "bad\\u0007\\"quote\\" \\\\ end" in "x\\ny.md".');
    expect(intent).not.toContain("\n");
  });
});

describe("parseChange", () => {
  const parse = (edits: string[]) => {
    const dir = scratch();
    const path = put(join(dir, "edits", "CHANGE.md"), `# edits\n\nintent: Try paths.\n\nedits:\n${edits.join("\n")}\n`);
    const refused: [string, string][] = [];
    const change = parseChange(path, (edit, detail) => refused.push([edit, detail]));
    return { edits: change.edits, held: change.held, refused };
  };

  const KINDS = ["file", "add", "replace", "delete"] as const;

  const AWKWARD = (() => {
    const tokens = [" ", "\t", "\n", "\r", '"', "\\", "-", ">", " -> ", " ->", " ", "﻿", "\u0085", " ", "\0", "\x01", "\x1b", "\x1f", "\x7f", "😀", "é", "/", ".", "a", "b"];
    let seed = 155;
    const random = () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let r = Math.imul(seed ^ (seed >>> 15), seed | 1);
      r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
    const names = ["a ->", "a -> b", "-> b", '"a', '"a"', "a\rb", "a\nb", " a", "a ", "﻿a", "a\tb", 'a"b', "a\\b", "/a", "a/", "a//b", ".", "a/../b", "", "a\0b"];
    for (let i = 0; i < 1000; i++) names.push(Array.from({ length: 1 + Math.floor(random() * 6) }, () => tokens[Math.floor(random() * tokens.length)]).join(""));
    return names;
  })();
  const clean = (path: string) => !path.includes("\0") && !path.includes("\\") && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
  const fuzz = join(scratch(), "fuzz", "CHANGE.md");
  const readLine = (line: string): Edit[] | "held" | "failed" => {
    put(fuzz, `# fuzz\n\nintent: Try paths.\n\nedits:\n${line}\n`);
    try {
      const change = parseChange(fuzz, () => {});
      return change.held.length ? "held" : change.edits;
    } catch (e) {
      if (!(e instanceof Fail)) throw e;
      return "failed";
    }
  };

  test("reads a quoted path with nothing cut at either end", () => {
    const edits = [
      '- file " lead"', '- file "trail "', '- add "\uFEFFbom-lead"', '- delete "bom-trail\uFEFF"',
      '- replace "a/ b /c"', '- move " from\uFEFF " -> " to "', '- copy "from -> x" -> "\uFEFFto\uFEFF"',
    ];
    expect(parse(edits).edits).toEqual([
      { kind: "file", path: " lead" },
      { kind: "file", path: "trail " },
      { kind: "add", path: "\uFEFFbom-lead" },
      { kind: "delete", path: "bom-trail\uFEFF" },
      { kind: "replace", path: "a/ b /c" },
      { kind: "move", path: " from\uFEFF ", dest: " to " },
      { kind: "copy", path: "from -> x", dest: "\uFEFFto\uFEFF" },
    ]);
  });

  test("reads a bare path as written, so a space inside it or a quote or backslash that does not start it is part of it", () => {
    const got = parse(["- add a b/c d", '- add a"b', "- delete a\\b", "- move a -> b -> c"]);
    expect(got.edits).toEqual([
      { kind: "add", path: "a b/c d" },
      { kind: "add", path: 'a"b' },
      { kind: "move", path: "a", dest: "b -> c" },
    ]);
    expect(got.held).toEqual(["- delete a\\b"]);
    expect(got.refused[0]![1]).toStartWith(`${JSON.stringify("a\\b")} must be a path inside the tree`);
  });

  test("refuses a bare path that starts or ends with whitespace, for every kind, naming the file, the line and the quoted form", () => {
    for (const ws of [" ", "\t", "\uFEFF", "\u00A0", "\u3000"]) {
      for (const kind of KINDS) {
        const quoted = editText({ kind: "add", path: `a${ws}` }).slice("add ".length);
        expect(() => parse([`- ${kind} a${ws}`])).toThrow(`CHANGE.md:6: the path ${quote(`a${ws}`)} starts or ends with whitespace; write it in double quotes: ${quoted}`);
        expect(() => parse([`- ${kind} ${ws}a`])).toThrow("CHANGE.md:6: the path ");
      }
      for (const kind of ["move", "copy"] as const) {
        expect(() => parse([`- ${kind} a${ws} -> b`])).toThrow("starts or ends with whitespace");
        expect(() => parse([`- ${kind} a -> b${ws}`])).toThrow("starts or ends with whitespace");
        expect(() => parse([`- ${kind} a -> ${ws}b`])).toThrow("starts or ends with whitespace");
      }
    }
  });

  test("the quoted form a whitespace error suggests escapes control and format characters as octal bytes, and reads back as the same path", () => {
    const path = "a\x1b[2J\u202eb é中😀 ";
    let message = "";
    try {
      parse([`- add ${path}`]);
    } catch (e) {
      message = String(e instanceof Error ? e.message : e);
    }
    const suggested = message.slice(message.indexOf("write it in double quotes: ") + "write it in double quotes: ".length);
    expect(suggested).toBe('"a\\033[2J\\342\\200\\256b é中😀 "');
    expect(message).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(parse([`- add ${suggested}`]).edits).toEqual([{ kind: "add", path }]);
  });

  test("a move destination with a trailing space is refused, not built under the name with the space", () => {
    expect(() => parse(["- move a.txt -> moved.txt "])).toThrow('CHANGE.md:6: the path "moved.txt " starts or ends with whitespace; write it in double quotes: "moved.txt "');
    expect(() => parse(["- copy a.txt -> copied.txt "])).toThrow("CHANGE.md:6: the path");
  });

  test("a line number counts from the top of the file", () => {
    expect(() => parse(["- file a", "- add b ", "- file c"])).toThrow("CHANGE.md:7: ");
  });

  test.each([
    ["is not closed", '- add "a'],
    ["has text after the closing quote", '- add "a" b'],
    ["has an escape that is not one", '- add "a\\qb"'],
    ["has an octal escape of fewer than three digits", '- add "a\\39b"'],
    ["has an octal escape above 377", '- add "a\\400b"'],
    ["has octal escapes that are not UTF-8", '- add "\\377"'],
    ["has a NUL", '- add "a\\000b"'],
    ["has a destination that is not closed", '- move a -> "b'],
    ["has text after the destination", '- move a -> "b" c'],
    ["has a source with text after it", '- move "a" b -> c'],
  ])("refuses a quoted path that %s", (_why, line) => {
    expect(() => parse([line])).toThrow(/CHANGE\.md:6: .*quoted path.*malformed.*\\" \\\\ \\t \\n/);
  });

  test("only move and copy take an arrow, quoted or not", () => {
    expect(() => parse(['- add "a" -> b'])).toThrow("only move and copy take");
    expect(() => parse(["- add a -> b"])).toThrow("only move and copy take");
    expect(() => parse(['- move "a"'])).toThrow("only move and copy take");
  });

  test("writes a path bare when the bare text reads back as that path", () => {
    for (const path of ["a.txt", "a b/c d", "a-b", "dir/sub dir/file.txt", "é/日本", "a>b", "a->b", "a ->b", "a- >b", "a'b", 'a"b', "a\\b", "a ->", "a b"]) {
      expect(editText({ kind: "add", path })).toBe(`add ${path}`);
    }
    for (const kind of ["move", "copy"] as const) expect(editText({ kind, path: "a", dest: "b -> c" })).toBe(`${kind} a -> b -> c`);
  });

  test.each([
    [" lead", '" lead"'],
    ["trail ", '"trail "'],
    ["\uFEFFx", '"\\357\\273\\277x"'],
    ["x\uFEFF", '"x\\357\\273\\277"'],
    [" x", '" x"'],
    ["a -> b", '"a -> b"'],
    ['"a', '"\\"a"'],
    ['"a"', '"\\"a\\""'],
    ["a\tb", '"a\\tb"'],
    ["a\nb", '"a\\nb"'],
    ["a\rb", '"a\\015b"'],
    ["a\x01b", '"a\\001b"'],
    ["a\x1bb", '"a\\033b"'],
    ["a\x7fb", '"a\\177b"'],
    ["a\u0085b", '"a\\302\\205b"'],
    ['"', '"\\""'],
  ])("writes %j in double quotes", (path, written) => {
    expect(editText({ kind: "add", path })).toBe(`add ${written}`);
    expect(parse([`- add ${written}`]).edits).toEqual([{ kind: "add", path }]);
  });

  test("refuses a bare path that holds a control character, and shows it only in quotes", () => {
    for (const ch of ["\t", "\x01", "\x1b", "\x7f", "\u0085"]) {
      const quoted = editText({ kind: "add", path: `a${ch}b` }).slice("add ".length);
      for (const line of [`- add a${ch}b`, `- move a${ch}b -> c`, `- copy c -> a${ch}b`]) {
        expect(() => parse([line])).toThrow(`CHANGE.md:6: a bare path can't hold a control character; write it in double quotes: ${quoted}`);
      }
    }
  });

  test("a move or copy writes each side by itself and reads it back", () => {
    for (const kind of ["move", "copy"] as const) {
      const edit = { kind, path: " from -> x", dest: 'to"\t\n ' };
      expect(editText(edit)).toBe(`${kind} " from -> x" -> "to\\"\\t\\n "`);
      expect(parse([`- ${editText(edit)}`]).edits).toEqual([edit]);
      expect(editText({ kind, path: "a", dest: "b c" })).toBe(`${kind} a -> b c`);
    }
  });

  test("reads the escapes git writes for a path", () => {
    const escapes = '- add "\\a\\b\\f\\n\\r\\t\\v\\" \\357\\273\\277 \\303\\251"';
    expect(parse([escapes]).edits).toEqual([{ kind: "add", path: '\x07\b\f\n\r\t\v" \uFEFF é' }]);
    expect(parse(['- add "a\\\\b"']).refused[0]![1]).toStartWith(`${JSON.stringify("a\\b")} must be a path inside the tree`);
  });

  test("what formatChange writes for any path parses back to the same edits", () => {
    const paths = [" lead", "trail ", "\uFEFFx", "x\uFEFF", "a -> b", 'q"q', "t\tab", "new\nline", "ctl\x01\x1f\x7f", "plain", "in side"];
    const dir = scratch();
    const change = new Change("edits", join(dir, "edits"), said("Try paths."));
    change.edits = paths.flatMap((path) => [
      { kind: "add" as const, path },
      { kind: "move" as const, path, dest: `${path}2` },
      { kind: "copy" as const, path: `1${path}`, dest: path },
    ]);
    const file = put(join(dir, "edits", "CHANGE.md"), formatChange(change));
    expect(parseChange(file, () => {}).edits).toEqual(change.edits);
  });

  test("holds an unsafe path as written", () => {
    const got = parse(['- file "../up "', "- add ../x"]);
    expect(got.edits).toEqual([]);
    expect(got.held).toEqual(['- file "../up "', "- add ../x"]);
    expect(got.refused.map(([edit]) => edit)).toEqual(['file "../up "', "add ../x"]);
  });

  test("a move or copy source that ends in an arrow reads back as itself, and so does the line record writes for it", () => {
    for (const kind of ["move", "copy"] as const) {
      const edit = { kind, path: "a ->", dest: "b.txt" };
      expect(parse([`- ${editText(edit)}`]).edits).toEqual([edit]);
      const dir = scratch();
      const file = put(join(dir, "mv", "CHANGE.md"), `# mv\n\nintent: Move a file.\n\nedits:\n- ${kind} "a ->" -> b.txt\n`);
      const change = parseChange(file, () => {});
      writeFileSync(file, formatChange(change));
      expect(parseChange(file, () => {}).edits).toEqual([edit]);
    }
  });

  test("a path with a slash at either end is refused, bare or quoted, and never read without the slash", () => {
    const lines = ["- move a.txt -> moved /", "- copy a.txt -> b/", "- move /a -> b", "- file a/", "- add /a", "- delete a /", '- add "a/"', '- replace "/a"', '- move "a" -> "b /"'];
    const got = parse(lines);
    expect(got.edits).toEqual([]);
    expect(got.held).toEqual(lines);
    for (const [, detail] of got.refused) expect(detail).toContain("no slash at the end");
  });

  test("every path the writer writes, as a single path, a source or a destination, reads back as itself, or is refused when it is not a clean path inside the tree, and is in quotes only when its bare text would not read back", () => {
    for (const [i, name] of AWKWARD.entries()) {
      const other = AWKWARD[(i + 1) % AWKWARD.length]!;
      const pair = i % 2 ? "copy" : "move";
      const single: Edit = { kind: KINDS[i % 4]!, path: name };
      for (const edit of [single, { kind: pair, path: name, dest: other }, { kind: pair, path: other, dest: name }] satisfies Edit[]) {
        const paths = "dest" in edit ? [edit.path, edit.dest] : [edit.path];
        const line = `- ${editText(edit)}`;
        expect({ line, got: readLine(line) }).toEqual({ line, got: paths.some((p) => p.includes("\0")) ? "failed" : paths.every(clean) ? [edit] : "held" });
      }
      const bare = `- ${single.kind} ${name}`;
      if (`- ${editText(single)}` !== bare) expect({ bare, got: readLine(bare) }).not.toEqual({ bare, got: [single] });
    }
  });

  test("a hand-written bare line is read exactly as written, with clean paths and no whitespace at an end or control character, or it is refused", () => {
    for (const [i, name] of AWKWARD.entries()) {
      const other = AWKWARD[(i + 1) % AWKWARD.length]!;
      for (const paths of [[name], [name, other]]) {
        const text = `${paths.length === 2 ? "move" : KINDS[i % 4]} ${paths.join(" -> ")}`;
        if (/[\r\n]/.test(text) || paths.some((p) => p.startsWith('"'))) continue;
        const got = readLine(`- ${text}`);
        if (typeof got === "string") continue;
        const read = "dest" in got[0]! ? [got[0].path, got[0].dest] : [got[0]!.path];
        expect({ text, read: `${got[0]!.kind} ${read.join(" -> ")}` }).toEqual({ text, read: text });
        for (const p of read) expect({ p, ok: clean(p) && !/^\s|\s$|\p{Cc}/u.test(p) }).toEqual({ p, ok: true });
      }
    }
  });

  test("an edit line starts in the first column, so an indented one is refused", () => {
    expect(() => parse(["  - file a"])).toThrow("expected `- <file|add|replace|delete|move|copy> <path>`");
    expect(() => parse(["\uFEFF- file a"])).toThrow("expected `- <file|add|replace|delete|move|copy> <path>`");
  });

  test("a line of only whitespace or a BOM between edits is blank", () => {
    expect(parse(["- file a", " \t\uFEFF", "- file b"]).edits.map((e) => e.path)).toEqual(["a", "b"]);
  });
});

describe("classify", () => {
  const tmp = scratch();
  const f = (text: string): File => ({ data: encode(text), mode: 0o644 });
  const change = (name: string, edits: Edit[], copies: Record<string, string> = {}): Change => {
    const c = new Change(name, join(tmp, name), said(`${name}.`), edits);
    for (const [path, text] of Object.entries(copies)) c.write("ours", path, encode(text));
    return c;
  };
  const added = change("added", [{ kind: "add", path: "skills/new.md" }], { "skills/new.md": "new\n" });
  const replaced = change("replaced", [{ kind: "replace", path: "skills/rep.md" }], { "skills/rep.md": "rep\n" });
  const edited = change("edited", [{ kind: "add", path: "skills/copied.md" }], { "skills/copied.md": "new\n" });
  const moved = change("moved", [{ kind: "add", path: "skills/orig-new.md" }, { kind: "move", path: "skills/orig-new.md", dest: "skills/moved-new.md" }], { "skills/orig-new.md": "new\n" });
  const templated = change("templated", [{ kind: "add", path: "skills/tpl.md" }], { "skills/tpl.md": "Uses {{snippet:v}}.\n" });
  const owner = change("owner", [{ kind: "file", path: "skills/owned.md" }]);
  const ownerTpl = change("ownertpl", [{ kind: "file", path: "skills/owned-tpl.md" }], { "skills/owned-tpl.md": "Uses {{snippet:v}}.\n" });
  const goish = change("goish", [{ kind: "add", path: "skills/goish.md" }], { "skills/goish.md": "Uses {{go:name}}.\n" });
  const up = (path: string): Source => ({ kind: "up", path });
  const ours = (c: Change, path: string): Source => ({ kind: "ours", change: c.name, path });

  const draft = (hash: string, intent: string | null) => ({ hash, kind: "policy", rules: "", intent: intent === null ? null : said(intent), upstream: "up", patched: "ours" });
  const kept = draft("aaaaaaaaaaaa", "Speak T3.");
  const fresh = draft("bbbbbbbbbbbb", null);
  const plans = new Map([
    ["skills/para.md", { path: "", entries: new Map([[kept.hash, kept]]), notes: [] }],
    ["skills/para-new.md", { path: "", entries: new Map([[kept.hash, kept], [fresh.hash, fresh]]), notes: [] }],
  ]);

  const cases: [path: string, built: string | null, disk: string | null, source: Source | null, is: Partial<Edited>, needsName: boolean][] = [
    ["fresh.md", null, "new", null, { kind: "add", staged: "skills/fresh.md" }, true],
    ["dropped.md", null, "back", up("skills/dropped.md"), { kind: "skip", reason: "a hook leaves it out of the build; change the hook to keep it" }, false],
    ["gone.md", "up", null, up("skills/gone.md"), { kind: "delete-upstream", staged: "skills/gone.md", entries: null }, true],
    ["gone-para.md", "up", null, up("skills/gone-para.md"), { kind: "delete-upstream", staged: "skills/gone-para.md", entries: "blocks/skills/gone-para.md.entries" }, true],
    ["new.md", "new", null, ours(added, "skills/new.md"), { kind: "unadd", change: added, staged: "skills/new.md" }, false],
    ["rep.md", "rep", null, ours(replaced, "skills/rep.md"), { kind: "unreplace", change: replaced, staged: "skills/rep.md" }, true],
    ["moved-new.md", "new", null, ours(moved, "skills/orig-new.md"), { kind: "delete-upstream", staged: "skills/moved-new.md", entries: null }, true],
    ["copied.md", "new", "edited", ours(edited, "skills/copied.md"), { kind: "update-ours", change: edited, staged: "skills/copied.md" }, false],
    ["tpl.md", "Uses v.", "Uses w.", ours(templated, "skills/tpl.md"),
      { kind: "skip", reason: "its copy in templated uses placeholders; edit that copy directly" }, false],
    ["goish.md", "Uses go.", "Uses go!", ours(goish, "skills/goish.md"), { kind: "update-ours", change: goish, staged: "skills/goish.md" }, false],
    ["owned-tpl.md", "Uses v.", "Uses w.", up("skills/owned-tpl.md"),
      { kind: "skip", reason: "its copy in ownertpl uses placeholders; edit that copy directly" }, false],
    ["owned.md", "up", "edited", up("skills/owned.md"), { kind: "file-edit", rel: "skills/owned.md", to: { kind: "owned", change: owner } }, false],
    ["plain.md", "up", "edited", up("skills/plain.md"), { kind: "file-edit", rel: "skills/plain.md", to: { kind: "recorded", base: f("upstream") } }, true],
    ["moved.md", "up", "edited", up("skills/orig.md"), { kind: "file-edit", rel: "skills/orig.md", to: { kind: "recorded", base: f("upstream") } }, true],
    ["para.md", "up", "edited", up("skills/para.md"), { kind: "paragraph-edit", plan: plans.get("skills/para.md")! }, false],
    ["unplanned.md", "up", "edited", up("skills/unplanned.md"), { kind: "skip", reason: "no plan" }, false],
  ];
  const pick = (i: 1 | 2) => new Map(cases.flatMap((c) => (c[i] === null ? [] : [[c[0], f(c[i])] as const])));
  const seen = (files: Map<string, File>): Map<string, Seen> => new Map(Array.from(files, ([p, file]) => [p, { ...file, chosen: true }]));
  const world: Snapshot = {
    out: pick(1),
    current: seen(pick(2)),
    sources: new Map(cases.flatMap(([p, , , s]) => (s ? [[p, s] as const] : []))),
    upstream: new Map(cases.flatMap(([, , , s]) => (s?.kind === "up" ? [[s.path, f("upstream")] as const] : []))),
    upstreamOf: new Map(),
    changes: new Map([added, replaced, edited, moved, templated, owner, ownerTpl, goish].map((c) => [c.name, c])),
    owners: new Map([["skills/owned.md", owner], ["skills/owned-tpl.md", ownerTpl]]),
    blocks: new Set(["skills/dropped.md", "skills/gone-para.md", "skills/para.md", "skills/para-new.md", "skills/unplanned.md"]),
    entriesAt: (rel) => `blocks/${rel}.entries`,
    prefix: "skills/",
    uses: (copy) => copy !== null && new TextDecoder().decode(copy).includes("{{snippet:"),
    plan: (rel) => plans.get(rel) ?? "no plan",
    staged: new Map(cases.flatMap(([, , , s]) => (s?.kind === "up" ? [[s.path, s] as const] : []))),
    build: () => f("upstream"),
  };

  const one = (w: Snapshot, path: string): Edited => classify(w, [path])[0]!;

  test.each(cases)("%s", (path, _built, _disk, _source, is, needsName) => {
    const e = one(world, path);
    expect(e).toMatchObject({ path, ...is });
    expect(needOf(e).named).toBe(needsName);
  });

  test("an owned file edit goes to the very change that owns it", () => {
    const e = one(world, "owned.md");
    expect(e.kind === "file-edit" && e.to.kind === "owned" && e.to.change).toBe(owner);
  });

  test("a paragraph edit needs an intent for its new entries, and a rewrite of each entry it updates", () => {
    const w = { ...world, out: new Map([["para-new.md", f("up")]]), current: seen(new Map([["para-new.md", f("edited")]])),
      sources: new Map([["para-new.md", up("skills/para-new.md")]]) };
    expect(needOf(one(w, "para-new.md"))).toEqual({ named: false, drafts: [fresh], updates: [] });
    expect(needOf(one(world, "para.md"))).toEqual({ named: false, drafts: [], updates: [] });
    const updated = { ...draft("cccccccccccc", null), was: said("Speak T3.") };
    const u = { ...w, plan: () => ({ path: "", entries: new Map([[kept.hash, kept], [updated.hash, updated]]), notes: [] }) };
    expect(needOf(one(u, "para-new.md"))).toEqual({ named: false, drafts: [], updates: [["para-new.md [cccccccccccc]", updated]] });
  });

  test("a path built from nothing throws while classifying", () => {
    const w = { ...world, out: new Map([["ghost.md", f("x")]]), current: seen(new Map([["ghost.md", f("y")]])) };
    expect(() => one(w, "ghost.md")).toThrow("ghost.md is built from nothing");
  });

  const twins = (sources: [string, Source][], edits: Record<string, string | null>): Snapshot => ({
    ...world,
    out: new Map(sources.map(([p]) => [p, f("built")])),
    current: seen(new Map(Object.entries(edits).flatMap(([p, t]) => (t === null ? [] : [[p, f(t)] as const])))),
    sources: new Map(sources),
  });

  test("an edit to an output built from an ours copy that another output on disk shares is a replace of that output", () => {
    const w = twins([["new.md", ours(added, "skills/new.md")], ["new2.md", ours(added, "skills/new.md")], ["new3.md", ours(added, "skills/new.md")]],
      { "new.md": "a", "new2.md": null, "new3.md": "built" });
    expect(classify(w, ["new.md", "new2.md"])).toMatchObject([
      { kind: "replace", path: "new.md", staged: "skills/new.md" },
      { kind: "delete-upstream", path: "new2.md", staged: "skills/new2.md" },
    ]);
    expect(needOf(classify(w, ["new.md"])[0]!)).toEqual({ named: true, drafts: [], writes: { kind: "replace", path: "skills/new.md" } });
    const alone = twins([["new.md", ours(added, "skills/new.md")], ["new2.md", ours(added, "skills/new.md")]], { "new.md": "a", "new2.md": null });
    expect(classify(alone, ["new.md"])).toMatchObject([{ kind: "update-ours", path: "new.md" }]);
  });

  test("deleting an output of an ours copy that a copy edit reads deletes it instead of dropping the copy", () => {
    const copier = change("copier", [{ kind: "copy", path: "skills/new.md", dest: "skills/new2.md" }]);
    const w = { ...twins([["new.md", ours(added, "skills/new.md")]], { "new.md": null }), changes: new Map([added, copier].map((c) => [c.name, c])) };
    expect(classify(w, ["new.md"])).toMatchObject([{ kind: "delete-upstream", path: "new.md", staged: "skills/new.md" }]);
    const alone = twins([["new.md", ours(added, "skills/new.md")]], { "new.md": null });
    expect(classify(alone, ["new.md"])).toMatchObject([{ kind: "unadd", path: "new.md" }]);
  });

  test("an edit to a copy's destination is a file edit there while another output of its upstream file is on disk, and a delete stands alone", () => {
    const w = twins([["plain.md", up("skills/plain.md")], ["plain2.md", up("skills/plain.md")], ["plain3.md", up("skills/plain.md")]],
      { "plain.md": "built", "plain2.md": "b", "plain3.md": null });
    expect(classify(w, ["plain2.md", "plain3.md"])).toMatchObject([
      { kind: "file-edit", path: "plain2.md", rel: "skills/plain2.md", to: { kind: "recorded", base: f("upstream") }, entries: null },
      { kind: "delete-upstream", path: "plain3.md", staged: "skills/plain3.md" },
    ]);
    expect(needOf(classify(w, ["plain2.md"])[0]!)).toMatchObject({ named: true, writes: { kind: "file", path: "skills/plain2.md" } });
    const one = twins([["plain.md", up("skills/plain.md")], ["plain3.md", up("skills/plain.md")]], { "plain3.md": "a", "plain.md": null });
    expect(classify(one, ["plain3.md", "plain.md"])).toMatchObject([{ kind: "file-edit", path: "plain3.md", rel: "skills/plain.md" }, { kind: "delete-upstream", path: "plain.md" }]);
  });

  test("an edit to the source of a copy is a replace while a destination on disk still builds from it, and a file edit once each one is edited too", () => {
    const w = twins([["plain.md", up("skills/plain.md")], ["plain2.md", up("skills/plain.md")], ["plain3.md", up("skills/plain.md")]],
      { "plain.md": "a", "plain2.md": "b", "plain3.md": "built" });
    expect(classify(w, ["plain.md", "plain2.md"])).toMatchObject([
      { kind: "replace", path: "plain.md", staged: "skills/plain.md" },
      { kind: "file-edit", path: "plain2.md", rel: "skills/plain2.md" },
    ]);
    expect(classify(w, ["plain.md", "plain2.md", "plain3.md"])).toMatchObject([
      { kind: "file-edit", path: "plain.md", rel: "skills/plain.md" },
      { kind: "file-edit", path: "plain2.md", rel: "skills/plain2.md" },
      { kind: "file-edit", path: "plain3.md", rel: "skills/plain3.md" },
    ]);
  });

  test("a file edit on a copy's destination takes the block entries of its upstream file with it only when no output reads them after the record", () => {
    const sources: [string, Source][] = [["plain.md", up("skills/plain.md")], ["plain2.md", up("skills/plain.md")], ["plain3.md", up("skills/plain.md")]];
    const w = (edits: Record<string, string | null>) => ({ ...twins(sources, edits), blocks: new Set(["skills/plain.md"]) });
    const entries = "blocks/skills/plain.md.entries";
    expect(classify(w({ "plain.md": null, "plain2.md": "b", "plain3.md": "c" }), ["plain.md", "plain2.md", "plain3.md"])).toMatchObject([
      { kind: "delete-upstream", path: "plain.md", entries: null },
      { kind: "file-edit", path: "plain2.md", entries },
      { kind: "file-edit", path: "plain3.md", entries },
    ]);
    expect(classify(w({ "plain.md": null, "plain2.md": "b", "plain3.md": "built" }), ["plain.md", "plain2.md"])).toMatchObject([
      { kind: "delete-upstream", path: "plain.md" },
      { kind: "file-edit", path: "plain2.md", entries: null },
    ]);
    expect(classify(w({ "plain.md": "built", "plain2.md": "b", "plain3.md": "c" }), ["plain2.md", "plain3.md"])).toMatchObject([
      { kind: "file-edit", path: "plain2.md", entries: null },
      { kind: "file-edit", path: "plain3.md", entries: null },
    ]);
  });

  test("a mode change to a file with block entries names the file as a string literal", () => {
    const path = 'para"x.md';
    const w = { ...world, out: new Map([[path, f("up")]]), current: seen(new Map([[path, { ...f("up"), mode: 0o755 as const }]])),
      sources: new Map([[path, up("skills/para.md")]]) };
    expect(one(w, path)).toMatchObject({ kind: "skip", reason: expect.stringContaining('out.get("para\\"x.md")!.mode = 0o755;') });
  });

  const X = "---\nname: x\n---\n\nThe x skill.\n";
  const staging = (files: Record<string, string>, disk: Record<string, string | File | null>, builds: Record<string, string> = {}): Snapshot => {
    const upstream = new Map(Object.entries({ "skills/a/SKILL.md": "a\n", ...files }).map(([p, text]) => [p, f(text)]));
    const built = (rel: string) => (builds[rel] === undefined ? upstream.get(rel)! : f(builds[rel]));
    const out = new Map(Array.from(upstream.keys()).flatMap((p) => (p.startsWith("skills/") ? [[p.slice("skills/".length), built(p)] as const] : [])));
    const current = new Map(out);
    for (const [p, now] of Object.entries(disk)) {
      if (now === null) current.delete(p);
      else current.set(p, typeof now === "string" ? f(now) : now);
    }
    return {
      ...world, upstream, out, current: seen(current),
      sources: new Map(Array.from(out.keys(), (p) => [p, up(`skills/${p}`)])),
      staged: new Map(Array.from(upstream.keys(), (p) => [p, up(p)])),
      owners: new Map(), blocks: new Set(Object.keys(builds)),
      build: (src) => built(src.path),
    };
  };
  const copy = (path: string, dest: string) => ({ kind: "copy" as const, path, dest });

  test("a new output that builds as a staged file outside the output is a copy of its folder when the whole folder goes to a new one", () => {
    const w = staging({ "extra/skills/x/SKILL.md": X }, { "x/SKILL.md": X });
    const edits = classify(w, ["x/SKILL.md"]);
    expect(edits).toEqual([{ kind: "follow", path: "x/SKILL.md", edit: copy("extra/skills/x", "skills/x") }] as Edited[]);
    expect(needOf(edits[0]!)).toEqual({ named: true, drafts: [], writes: copy("extra/skills/x", "skills/x") });
  });

  test("a new output is a copy of the file alone when its folder has a file not copied, or the destination folder is staged", () => {
    const partial = staging({ "extra/skills/x/SKILL.md": X, "extra/skills/x/notes.md": "notes\n" }, { "x/SKILL.md": X });
    expect(classify(partial, ["x/SKILL.md"])).toMatchObject([{ kind: "follow", edit: copy("extra/skills/x/SKILL.md", "skills/x/SKILL.md") }]);
    const into = staging({ "extra/skills/x/notes.md": "notes\n" }, { "a/notes.md": "notes\n" });
    expect(classify(into, ["a/notes.md"])).toMatchObject([{ kind: "follow", edit: copy("extra/skills/x/notes.md", "skills/a/notes.md") }]);
  });

  test("new outputs copied from one folder are one copy", () => {
    const w = staging({ "extra/skills/x/SKILL.md": X, "extra/skills/x/ref/notes.md": "notes\n" }, { "x/SKILL.md": X, "x/ref/notes.md": "notes\n" });
    expect(classify(w, ["x/SKILL.md", "x/ref/notes.md"])).toEqual([{ kind: "follow", path: "x/SKILL.md", edit: copy("extra/skills/x", "skills/x") }] as Edited[]);
  });

  test("a new output is a copy of what an upstream file builds, not of its raw bytes", () => {
    const w = (now: string) => staging({ "extra/skills/x/SKILL.md": X }, { "x/SKILL.md": now }, { "extra/skills/x/SKILL.md": "patched\n" });
    expect(classify(w(X), ["x/SKILL.md"])).toMatchObject([{ kind: "add", staged: "skills/x/SKILL.md" }]);
    expect(classify(w("patched\n"), ["x/SKILL.md"])).toMatchObject([{ kind: "follow", edit: copy("extra/skills/x", "skills/x") }]);
  });

  test("a new output with the bytes of an upstream file and another mode is an add", () => {
    const w = staging({ "extra/skills/x/run.sh": "echo x\n" }, { "x/run.sh": { data: encode("echo x\n"), mode: 0o755 } });
    expect(classify(w, ["x/run.sh"])).toMatchObject([{ kind: "add", path: "x/run.sh" }]);
  });

  test("an empty new output is an add, unless it sits in a folder copied whole beside a file that matches", () => {
    const alone = staging({ "extra/skills/x/.keep": "" }, { "x/.keep": "" });
    expect(classify(alone, ["x/.keep"])).toMatchObject([{ kind: "add", path: "x/.keep" }]);
    const beside = staging({ "extra/skills/x/SKILL.md": X, "extra/skills/x/.keep": "" }, { "x/.keep": "", "x/SKILL.md": X });
    expect(classify(beside, ["x/.keep", "x/SKILL.md"])).toEqual([{ kind: "follow", path: "x/SKILL.md", edit: copy("extra/skills/x", "skills/x") }] as Edited[]);
  });

  test("a new output that matches a file this recording also edits is an add", () => {
    const w = staging({}, { "a/SKILL.md": "edited\n", "b/SKILL.md": "a\n" });
    expect(classify(w, ["a/SKILL.md", "b/SKILL.md"])).toMatchObject([{ kind: "file-edit", path: "a/SKILL.md" }, { kind: "add", path: "b/SKILL.md" }]);
  });

  test("a new output that matches two upstream files is an add, however close their paths are", () => {
    const w = staging({ "extra/skills/x/LICENSE": "MIT\n", "skills/a/LICENSE": "MIT\n" }, { "x/LICENSE": "MIT\n", "c/LICENSE": "MIT\n" });
    expect(classify(w, ["c/LICENSE", "x/LICENSE"])).toMatchObject([{ kind: "add", path: "c/LICENSE" }, { kind: "add", path: "x/LICENSE" }]);
  });

  test("a new output that matches one upstream file at two staged paths copies the path whose names end the same", () => {
    const base = staging({ "skills/a/SKILL.md": X }, { "b/SKILL.md": X });
    const w = { ...base, staged: new Map([...base.staged, ["zz/b/SKILL.md", up("skills/a/SKILL.md")]]) };
    expect(classify(w, ["b/SKILL.md"])).toMatchObject([{ kind: "follow", edit: copy("zz/b", "skills/b") }]);
  });

  const A = "---\nname: a\n---\n\nFirst paragraph of a.\n\nSecond paragraph of a.\n\nThird paragraph of a.\n";
  const A2 = A.replace("name: a\n", "name: a2\n");
  const move = (path: string, dest: string) => ({ kind: "move" as const, path, dest });

  test("a deleted output and a new output that builds the same are a move, of the folder when the whole folder moves", () => {
    const whole = staging({ "skills/a/ref.md": "ref\n" }, { "a/SKILL.md": null, "a/ref.md": null, "a2/SKILL.md": "a\n", "a2/ref.md": "ref\n" });
    expect(classify(whole, ["a/SKILL.md", "a/ref.md", "a2/SKILL.md", "a2/ref.md"]))
      .toEqual([{ kind: "follow", path: "a2/SKILL.md", edit: move("skills/a", "skills/a2") }] as Edited[]);
    const one = staging({ "skills/a/ref.md": "ref\n" }, { "a/SKILL.md": null, "b/SKILL.md": "a\n" });
    expect(classify(one, ["a/SKILL.md", "b/SKILL.md"]))
      .toEqual([{ kind: "follow", path: "b/SKILL.md", edit: move("skills/a/SKILL.md", "skills/b/SKILL.md") }] as Edited[]);
  });

  test("an empty output moved with its folder is part of the folder move, and a lone empty file stays a delete and an add", () => {
    const whole = staging({ "skills/a/empty.keep": "" }, { "a/SKILL.md": null, "a/empty.keep": null, "a2/SKILL.md": "a\n", "a2/empty.keep": "" });
    expect(classify(whole, ["a/SKILL.md", "a/empty.keep", "a2/SKILL.md", "a2/empty.keep"]))
      .toEqual([{ kind: "follow", path: "a2/SKILL.md", edit: move("skills/a", "skills/a2") }] as Edited[]);
    const lone = staging({ "skills/a/empty.keep": "" }, { "a/empty.keep": null, "b/empty.keep": "" });
    expect(classify(lone, ["a/empty.keep", "b/empty.keep"])).toMatchObject([{ kind: "delete-upstream", path: "a/empty.keep" }, { kind: "add", path: "b/empty.keep" }]);
  });

  test("a renamed and edited output is a move, then a file edit of the file it moved", () => {
    const w = staging({ "skills/a/SKILL.md": A, "skills/a/ref.md": "ref\n" }, { "a/SKILL.md": null, "a/ref.md": null, "a2/SKILL.md": A2, "a2/ref.md": "ref\n" });
    expect(classify(w, ["a/SKILL.md", "a/ref.md", "a2/SKILL.md", "a2/ref.md"])).toMatchObject([
      { kind: "follow", path: "a2/SKILL.md", edit: move("skills/a", "skills/a2") },
      { kind: "file-edit", path: "a2/SKILL.md", rel: "skills/a/SKILL.md", now: { data: encode(A2) }, to: { kind: "recorded", base: f(A) } },
    ]);
  });

  test("a renamed and edited output with block entries is a move, then a paragraph edit", () => {
    const plan = { path: "", entries: new Map(), notes: [] };
    const w = { ...staging({}, { "a/SKILL.md": null, "a2/SKILL.md": A2 }, { "skills/a/SKILL.md": A }), plan: () => plan };
    expect(classify(w, ["a/SKILL.md", "a2/SKILL.md"])).toEqual([
      { kind: "follow", path: "a2/SKILL.md", edit: move("skills/a", "skills/a2") },
      { kind: "paragraph-edit", path: "a2/SKILL.md", plan, modeNotRecorded: null },
    ] as Edited[]);
  });

  test("a renamed and edited output stays a delete and an add when its edit can't be recorded on the file it moved", () => {
    const tpl = change("tpl", [{ kind: "file", path: "skills/a/SKILL.md" }], { "skills/a/SKILL.md": "{{snippet:v}}\n" });
    const w = { ...staging({ "skills/a/SKILL.md": A }, { "a/SKILL.md": null, "a2/SKILL.md": A2 }), owners: new Map([["skills/a/SKILL.md", tpl]]) };
    expect(classify(w, ["a/SKILL.md", "a2/SKILL.md"])).toMatchObject([{ kind: "delete-upstream", path: "a/SKILL.md" }, { kind: "add", path: "a2/SKILL.md" }]);
  });

  test("a deleted output and a new output that keep too little in common stay a delete and an add", () => {
    for (const [old, now] of [["a guide\n", "ours\n"], ["# T\nfoo\n", "# T\nbar\n"], [A, "---\nname: b\n---\n\nSomething else.\n"]]) {
      const w = staging({ "skills/a/SKILL.md": old! }, { "a/SKILL.md": null, "b/SKILL.md": now! });
      expect(classify(w, ["a/SKILL.md", "b/SKILL.md"])).toMatchObject([{ kind: "delete-upstream", path: "a/SKILL.md" }, { kind: "add", path: "b/SKILL.md" }]);
    }
  });

  test("an exact copy beats an edited move, and an exact move beats an exact copy", () => {
    const edited = staging({ "skills/a/SKILL.md": A, "extra/skills/x/SKILL.md": A2 }, { "a/SKILL.md": null, "b/SKILL.md": A2 });
    expect(classify(edited, ["a/SKILL.md", "b/SKILL.md"]))
      .toMatchObject([{ kind: "delete-upstream", path: "a/SKILL.md" }, { kind: "follow", path: "b/SKILL.md", edit: copy("extra/skills/x", "skills/b") }]);
    const exact = staging({ "skills/a/SKILL.md": A, "extra/skills/x/SKILL.md": A }, { "a/SKILL.md": null, "b/SKILL.md": A });
    expect(classify(exact, ["a/SKILL.md", "b/SKILL.md"])).toEqual([{ kind: "follow", path: "b/SKILL.md", edit: move("skills/a", "skills/b") }] as Edited[]);
  });

  test("a new output that two deleted outputs of different upstream files match equally is moved from neither", () => {
    const w = staging({ "skills/a/SKILL.md": A, "skills/c/SKILL.md": A }, { "a/SKILL.md": null, "c/SKILL.md": null, "b/SKILL.md": A });
    expect(classify(w, ["a/SKILL.md", "b/SKILL.md", "c/SKILL.md"]))
      .toMatchObject([{ kind: "delete-upstream", path: "a/SKILL.md" }, { kind: "add", path: "b/SKILL.md" }, { kind: "delete-upstream", path: "c/SKILL.md" }]);
  });
});

describe("unsafeVendor", () => {
  const root = scratch();

  test.each([
    ["the repo root", ".", "is the repo root"],
    ["the folder above the repo", "..", "is outside the repo"],
    ["a sibling of the repo", "../sibling", "is outside the repo"],
    ["an absolute path outside the repo", "/elsewhere/vendor", "is outside the repo"],
    ["the patchbook", ".patchbook", "is inside .patchbook"],
    ["a folder in the patchbook", ".patchbook/vendor", "is inside .patchbook"],
    ["the patchbook in title case", ".Patchbook", "is inside .patchbook"],
    ["the patchbook in capitals", ".PATCHBOOK", "is inside .patchbook"],
    ["a folder in the patchbook in capitals", ".PATCHBOOK/vendor", "is inside .patchbook"],
    ["the patchbook and a dot", ".patchbook.", "is inside .patchbook"],
    ["a folder in the patchbook and a space", ".patchbook /x", "is inside .patchbook"],
    ["a folder in the patchbook and a dot", ".patchbook./x", "is inside .patchbook"],
    ["a stream on the patchbook", ".patchbook:x", "is inside .patchbook"],
    ["a name HFS reads as the patchbook", ".patch\u200cbook", "is inside .patchbook"],
    ["a folder in a name HFS reads as the patchbook", "\ufeff.PATCHBOOK/x", "is inside .patchbook"],
    ["the NTFS short name of the patchbook", "PATCHB~1", "is inside .patchbook"],
    ["a folder in the fourth NTFS short name of the patchbook", "patchb~4. /x", "is inside .patchbook"],
    ["the git dir", ".git", "is inside .git"],
    ["a folder in the git dir", "lib/.GIT/vendor", "is inside .git"],
    ["a name HFS reads as git", ".g\u200cit", "is inside .git"],
    ["the NTFS short name of git", "git~1", "is inside .git"],
    ["a name NTFS reads as git", ".git.", "is inside .git"],
    ["a folder in the repo", "vendor/extra", null],
    ["a name that only starts like the patchbook", ".patchbookx", null],
    ["the patchbook without its dot", "patchbook", null],
    ["a name that ends like the patchbook", "my.patchbook", null],
    ["a name with a suffix after the patchbook", ".patchbook-notes", null],
    ["a name with a dot then more after the patchbook", ".patchbook.x", null],
    ["a fifth NTFS short name, which Windows makes from a hash", "patchb~5", null],
    ["a short name with more after it", "patchb~1x", null],
    ["a name HFS reads as more than the patchbook", ".patch\u200cbookx", null],
    ["a patchbook further down", "vendor/.patchbook.", null],
    ["a name that only starts like git", "lib/.gitx", null],
  ] as const)("a vendored copy at %s", (_what, vendor, why) => {
    expect(unsafeVendor(root, resolve(root, vendor))).toBe(why);
  });
});

describe("refuseNestedGit", () => {
  const rows: [string, (lib: string) => void, string | null][] = [
    ["a git dir", (lib) => mkdirSync(join(lib, ".git")), "lib/.git"],
    ["a git file deeper down", (lib) => put(join(lib, "sub/.git"), "gitdir: ../elsewhere\n"), "lib/sub/.git"],
    ["a git dir in capitals", (lib) => put(join(lib, ".GIT/HEAD"), "ref: refs/heads/main\n"), "lib/.GIT"],
    ["a git dir HFS reads as git", (lib) => put(join(lib, ".g\u200cit/HEAD"), "ref: refs/heads/main\n"), "lib/.g\u200cit"],
    ["a git dir NTFS reads as git", (lib) => mkdirSync(join(lib, "a/git~1"), { recursive: true }), "lib/a/git~1"],
    ["a folder that only starts like git", (lib) => put(join(lib, ".gitx/HEAD"), "ref: refs/heads/main\n"), null],
    ["plain files", (lib) => put(join(lib, "sub/a.md"), "a\n"), null],
  ];

  test.each(rows)("a vendor folder that holds %s", (_what, make, found) => {
    const root = scratch();
    const lib = join(root, "lib");
    mkdirSync(lib);
    make(lib);
    const check = () => refuseNestedGit(root, "extra", lib);
    if (found === null) expect(check).not.toThrow();
    else expect(check).toThrow(`the vendored copy of extra (lib) holds ${found}, a git repo of its own.`);
  });
});

describe("an output git reads as .git", () => {
  const upstream = (name: string, mount: string) => `[[upstream]]\nname = "${name}"\nremote = "https://example.com/${name}.git"\nmount = ${JSON.stringify(mount)}\n`;
  const folder = (to: string, more = "") => Book.fromText(scratch(), `layout = "folder"\n[output]\nto = ${JSON.stringify(to)}\n${upstream("up", "")}${more}`);
  const fork = (more: string) => Book.fromText(scratch(), upstream("up", "") + more);

  test.each([
    [".git as a folder", "skills/.git"],
    [".git above a folder", "a/b/.git/c"],
    [".GIT", ".GIT"],
    [".Git above a folder", ".Git/x"],
    [".gIT in a folder", "out/.gIT/y"],
    [".git.", ".git."],
    [".git and a space", ".git "],
    ["GIT~1", "GIT~1"],
    [".git:x", "out/.git:x"],
    ["a backslash before .git", "out/a\\.git"],
    ["a byte order mark before .GIT", "out/\ufeff.GIT/y"],
    [".git then the noncharacter U+FFFE", ".git\ufffe"],
    [".GIT with a zero-width non-joiner and U+FFFF", "out/.GIT\u200c\uffffx/y"],
  ])("refuses [output] to %s", async (_what, to) => {
    await expect(folder(to)).rejects.toThrow("inside .git");
  });

  test.each([".gitx", "git~2", ".git.x", "a.git", ".git\u200c.", ".git\ufffd"])("takes [output] to %p", async (to) => {
    await expect(folder(to)).resolves.toBeInstanceOf(Book);
  });

  test.each([".git.", "a/.git ", "GIT~1/x", "a/.g\u200cit", ".GIT/x", "a/.Git", "./.gIt/x"])("refuses a second upstream mounted at %p in either layout", async (mount) => {
    await expect(fork(upstream("m", mount))).rejects.toThrow("inside .git");
    await expect(folder("out", upstream("m", mount))).rejects.toThrow("inside .git");
  });
});

describe("refuseFoldedUpstream", () => {
  test.each([
    ".PATCHBOOK/config.toml", ".Patchbook/x", ".patchbook./z.txt", ".patchbook /w.txt", ".PATCHBOOK. . /y", ".patchbook:x/y", ".patchbook\\x",
    ".patch\u200cbook/x", "\u202a.patchbook/x", ".patchbook\uffff/x", "PATCHB~1/x", "patchb~2./x", "patchb~3:s/x", "Patchb~4\\x",
  ])(
    "refuses an upstream that holds %p",
    (path) => {
      expect(() => refuseFoldedUpstream(["app.txt", path])).toThrow(`upstream has ${quote(path)}, which is .patchbook on macOS and Windows.`);
    },
  );

  test("names the upstream path when the fork follows a folder of upstream", () => {
    expect(() => refuseFoldedUpstream(["app.txt", ".PATCHBOOK/x"], "sub")).toThrow('upstream has "sub/.PATCHBOOK/x", which this fork builds at ".PATCHBOOK/x", and that is .patchbook on macOS and Windows.');
  });

  test.each([".patchbook/config.toml", ".patchbookx/a", ".patchbook.x/a", "x/.PATCHBOOK/a", "patchbook/a", ".patchbook-notes/a", "patchb~5/a", "patchb~/a", "x/PATCHB~1/a", ".patch\u200cbook\ufffd/a"])("takes an upstream that holds %p", (path) => {
    expect(() => refuseFoldedUpstream(["app.txt", path])).not.toThrow();
  });
});

describe("reservedOutput", () => {
  const fork = () => Book.fromText(scratch(), `[[upstream]]\nremote = "https://example.com/x.git"\nmount = ""\n`);

  test.each([
    [".PATCHBOOK/x.md", ".patchbook"],
    [".patchbook./x.md", ".patchbook"],
    [".patchbook /x.md", ".patchbook"],
    [".patchbook:x/y.md", ".patchbook"],
    [".patch\u200cbook/x.md", ".patchbook"],
    ["PATCHB~1/x.md", ".patchbook"],
    ["a/.git./x.md", ".git"],
    ["a/.GIT/x.md", ".git"],
  ])("refuses a change that writes %p, which is in %p", async (path, place) => {
    expect((await fork()).reservedOutput(path)).toEqual({ place, refuse: true });
  });

  test.each(["app.txt", ".patchbookx/x.md", "a/.PATCHBOOK/x.md", "a/.gitx/x.md", "patchbook/x.md", "my.patchbook/x.md", "patchb~5/x.md"])("lets a change write %p", async (path) => {
    expect((await fork()).reservedOutput(path)).toBeNull();
  });
});

describe("an edit whose path leaves the tree", () => {
  test.each([
    "add ../outside.txt",
    "add /outside.txt",
    "copy app.txt -> ../copied.txt",
    "copy ../app.txt -> copied.txt",
    "copy app.txt -> ./.patchbook/config.toml",
    "add ./.patchbook/new.md",
    "delete docs//guide.md",
    "add ..\\outside.txt",
    "add docs\\new.md",
    "replace docs\\guide.md",
    "delete docs\\guide.md",
    "file docs\\guide.md",
    "copy docs\\guide.md -> copied.md",
    "copy app.txt -> docs\\copied.md",
    "copy app.txt -> .patchbook\\config.toml",
    "move docs/guide.md -> \\guide.md",
  ])("is held and refused: %p", (edit) => {
    const path = put(join(scratch(), "esc", "CHANGE.md"), `# esc\n\nintent: Reach outside.\n\nedits:\n- ${edit}\n`);
    const refused: [string, string][] = [];
    const change = parseChange(path, (line, detail) => refused.push([line, detail]));
    expect(change.edits).toEqual([]);
    expect(change.held).toEqual([`- ${edit}`]);
    expect(refused).toEqual([[edit, expect.stringContaining("must be a path inside the tree: not absolute, with no empty, . or .. segment")]]);
  });
});

describe("a hook manager config's pre-commit entries", () => {
  const entry = { event: "pre-commit", run: 'if [ "$PATCHBOOK_HOOK" != 0 ]; then\n  patchbook hook run || exit 1\nfi\n' };
  const decide = (file: string, config: string): string => {
    const placed = (file === ".pre-commit-config.yaml" ? PRE_COMMIT : LEFTHOOK)[extname(file).slice(1)]!(config, entry, file);
    return placed === PRESENT ? "present" : "location" in placed ? "add" : placed.why;
  };

  test.each([
    ["a lefthook YAML command", "lefthook.yml", lefthookCommand("pre-commit", "record", CALLS["pre-commit"])],
    ["a lefthook YAML job", "lefthook.yml", lefthookJob("pre-commit", "record", CALLS["pre-commit"])],
    ["a lefthook JSON command", "lefthook.json", lefthookJsonCommand("pre-commit", "record", CALLS["pre-commit"])],
    ["a lefthook TOML command", "lefthook.toml", lefthookTomlCommand("pre-commit", "record", CALLS["pre-commit"])],
    ["a local pre-commit hook", ".pre-commit-config.yaml", preCommitHook("record", "patchbook hook run")],
    ["a local pre-commit hook with no stages under default_stages that hold the commit", ".pre-commit-config.yaml", "default_stages: [pre-commit]\n" + preCommitHook("record", "patchbook hook run")],
    ["a local pre-commit hook with no stages under default_stages that hold the old commit name", ".pre-commit-config.yaml", "default_stages: [commit, push]\n" + preCommitHook("record", "patchbook hook run")],
    ["a local pre-commit hook whose own stages beat default_stages", ".pre-commit-config.yaml", "default_stages: [pre-push]\n" + preCommitHook("record", "patchbook hook run", PRE_COMMIT_RUNS_ALWAYS + "        stages: [pre-commit]\n")],
    ["a local pre-commit hook with empty args", ".pre-commit-config.yaml", preCommitHook("record", "patchbook hook run", PRE_COMMIT_RUNS_ALWAYS + "        args: []\n")],
    ["a local pre-commit hook with empty stages that default_stages fill with the commit", ".pre-commit-config.yaml", "default_stages: [pre-commit]\n" + preCommitHook("record", "patchbook hook run", PRE_COMMIT_RUNS_ALWAYS + "        stages: []\n")],
  ])("%s with another name that runs patchbook counts as patchbook's hook", (_what, file, config) => {
    expect(decide(file, config)).toBe("present");
  });

  const mentions = [
    `echo "patchbook hook run"`,
    `printf '%s\\n' 'patchbook hook run'`,
    `echo mine # patchbook hook run`,
    `echo mine\\n# patchbook hook run`,
    `my-patchbook hook run`,
    `patchbook hook run-all`,
    `if false; then patchbook hook run; fi`,
    `./node_modules/.bin/patchbook hook run`,
  ];
  const unquoted = (run: string) => quoted(run).slice(1, -1);
  const mentioning: [string, string, (run: string) => string][] = [
    ["a lefthook YAML command", "lefthook.yml", (run) => lefthookCommand("pre-commit", "diagnostic", quoted(run))],
    ["a lefthook YAML job", "lefthook.yml", (run) => lefthookJob("pre-commit", "diagnostic", quoted(run))],
    ["a lefthook JSON command", "lefthook.json", (run) => lefthookJsonCommand("pre-commit", "diagnostic", unquoted(run))],
    ["a lefthook JSON job", "lefthook.json", (run) => `{ "pre-commit": { "jobs": [{ "name": "diagnostic", "run": "${unquoted(run)}" }] } }\n`],
    ["a lefthook TOML command", "lefthook.toml", (run) => lefthookTomlCommand("pre-commit", "diagnostic", unquoted(run))],
    ["a local pre-commit hook", ".pre-commit-config.yaml", (run) => preCommitHook("diagnostic", quoted(run))],
  ];

  test.each(mentioning.flatMap(([what, file, build]) => mentions.map((run) => [what, run, file, build(run)] as const)))(
    "%s that only mentions the call in %p still gets patchbook's lines",
    (_what, _run, file, config) => {
      expect(decide(file, config)).toBe("add");
    },
  );

  const generated = lefthookCommand("pre-commit", "patchbook", CALLS["pre-commit"]);
  test.each([
    ["a skipped lefthook command", "command", "lefthook.yml", generated.replace("      run:", "      skip: true\n      run:")],
    ["a lefthook command limited with only", "command", "lefthook.yml", generated.replace("      run:", "      only: [merge]\n      run:")],
    ["a lefthook command limited with glob", "command", "lefthook.yml", generated.replace("      run:", "      glob: '*.md'\n      run:")],
    ["a lefthook command run from a subfolder", "command", "lefthook.yml", generated.replace("      run:", "      root: sub/\n      run:")],
    ["a skipped lefthook job", "job", "lefthook.yml", lefthookJob("pre-commit", "patchbook", CALLS["pre-commit"]).replace("      run:", "      skip: true\n      run:")],
    ["a skipped lefthook JSON command", "command", "lefthook.json", '{ "pre-commit": { "commands": { "patchbook": { "skip": true, "run": "patchbook hook run || exit 1" } } } }\n'],
    ["a lefthook TOML command limited with glob", "command", "lefthook.toml", `[pre-commit.commands.patchbook]\nglob = "*.md"\nrun = "patchbook hook run"\n`],
  ])("%s is not taken for patchbook's hook", (_what, kind, file, config) => {
    expect(decide(file, config)).toBe(`its pre-commit already has a ${kind} named patchbook that doesn't always call \`patchbook hook run\``);
  });
});

describe("quoteBytes", () => {
  test("quotes UTF-8 as quote does, and writes each other byte as three octal digits", () => {
    expect(quoteBytes(encode("café ‮\n\"x\""))).toBe(quote("café ‮\n\"x\""));
    expect(quoteBytes(Uint8Array.from([0x62, 0xff, 0xc3, 0x0a, 0xe2, 0x82]))).toBe('"b\\377\\303\\n\\342\\202"');
    expect(quoteBytes(Uint8Array.from([0xc3, 0xa9, 0x80, 0xed, 0xa0, 0x80]))).toBe('"é\\200\\355\\240\\200"');
  });
});
