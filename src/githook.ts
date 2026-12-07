// The pre-commit hook: on each commit, record the hand edits staged in the output, rebuild, and stage both.
import { chmodSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import type { Problem } from "./api.ts";
import {
  assemble, type Assembly, buildLockPath, type BuildLock, builtAs, type Changes, changesOf, cmdBuild, describe, handEdits, inRepo, builtPaths, readBuildLock, refuseFolderToFile, writeOutput,
} from "./assemble.ts";
import { ATTRIBUTES_FILE, Book, buildInputs, decodeLock, keepAttributes, NoBook, PB, parseLock, placeholderOutputs, under } from "./book.ts";
import { type Change, readChanges, SERIES_CONFLICT } from "./changes.ts";
import { record } from "./record.ts";
import { Fail } from "./lib/fail.ts";
import {
  exists, type File, fsMessage, gitMode, isDir, isSymlink, LINK, lexists, meantMode, mkdirs, type Mode, parseGitMode, readBytes, readDisk, readTextReplace, relative, resolve,
  sameFile, type Seen, writeBytes, writeText,
} from "./lib/fs.ts";
import { blobOid } from "./lib/hash.ts";
import { type Env, git, run, shellQuote, spawn } from "./lib/proc.ts";
import { say, warn } from "./lib/term.ts";
import { byCodePoint, bytesEqual, concat, decode, decodeReplace, encode } from "./lib/text.ts";
import { type Source, setting } from "./settings.ts";
import { readBlobsOf, refuseMergedUpstream, stagedTree, type Upstream } from "./store.ts";
import { Undo } from "./undo.ts";
import { type Entry, type Format, LEFTHOOK, PRE_COMMIT, PRESENT } from "./hookconfig.ts";

/** Git runs hooks from the top of the checkout. A linked worktree shares the hooks folder of its repo, and may hold a commit with no patchbook. */
const HAS_PATCHBOOK = "[ -f .patchbook/config.toml ]";

const SCRIPT = `#!/bin/sh
# Installed by patchbook v2. On each commit, it records hand edits to the build output in the
# patchbook, rebuilds, and stages both. Skip it once with: PATCHBOOK_HOOK=0 git commit
[ "$PATCHBOOK_HOOK" = 0 ] && exit 0
${HAS_PATCHBOOK} || exit 0
if command -v patchbook >/dev/null; then exec patchbook hook run; fi
echo "patchbook isn't installed, so this commit doesn't record hand edits." >&2
`;

const UNGUARDED_SCRIPT = `#!/bin/sh
# Installed by patchbook v2. On each commit, it records hand edits to the build output in the
# patchbook, rebuilds, and stages both. Skip it once with: PATCHBOOK_HOOK=0 git commit
[ "$PATCHBOOK_HOOK" = 0 ] && exit 0
if command -v patchbook >/dev/null; then exec patchbook hook run; fi
echo "patchbook isn't installed, so this commit doesn't record hand edits." >&2
`;

function writeHook(path: string, text = SCRIPT): void {
  mkdirs(dirname(path));
  writeText(path, text);
  chmodSync(path, 0o755);
}

/** The hooks git runs when it brings in changed patchbook data, which rebuild the output. Git ignores their exit codes, so a build that fails only warns.
 * Only a branch checkout (`post-checkout` with `$3` = 1, and not the checkout of a rebase's onto commit, which would leave unstaged changes that stop the rebase) and a rebase (`post-rewrite` with `$1` = rebase) build: a file checkout changes no data, and the pre-commit hook has built an amend. */
const POST_BUILD = "patchbook hook build";
const POST_HOOKS = [
  { name: "post-merge", when: "after a merge or a pull", skip: "git pull", test: null, build: POST_BUILD },
  { name: "post-checkout", when: "after a branch checkout", skip: "git checkout <branch>", test: '[ "$3" = 1 ] && [ ! -d "$(git rev-parse --git-path rebase-merge)" ] && [ ! -d "$(git rev-parse --git-path rebase-apply)" ]', build: `PATCHBOOK_CHECKOUT_BEFORE="$1" PATCHBOOK_CHECKOUT_AFTER="$2" ${POST_BUILD}` },
  { name: "post-rewrite", when: "after a rebase", skip: "git rebase", test: '[ "$1" = rebase ]', build: POST_BUILD },
] as const;
type PostHook = (typeof POST_HOOKS)[number];
type PostCommand = { when: string; skip: string; test: string | null; build: string };

const postScript = ({ when, skip, test, build }: PostCommand) => `#!/bin/sh
# Installed by patchbook v2. It rebuilds the output from the patchbook ${when}. Skip it once with: PATCHBOOK_HOOK=0 ${skip}
[ "$PATCHBOOK_HOOK" = 0 ] && exit 0
${HAS_PATCHBOOK} || exit 0
${test ? `${test} || exit 0\n` : ""}command -v patchbook >/dev/null && ${build}
exit 0
`;

/** The lines a hook manager's script gets, which a teammate without patchbook skips. */
const postLines = ({ when, skip, test, build }: PostCommand) => `# patchbook: rebuild the output from the patchbook ${when}. Skip it once with PATCHBOOK_HOOK=0 ${skip}
if [ "$PATCHBOOK_HOOK" != 0 ] && ${HAS_PATCHBOOK}${test ? ` && ${test}` : ""} && command -v patchbook >/dev/null; then ${build} || true; fi
`;

const CALLS_BUILD = /^[^#\n]*\bpatchbook hook build\b/m;

const GUARD = `if [ "$PATCHBOOK_HOOK" != 0 ] && ${HAS_PATCHBOOK}; then
  if ! command -v patchbook >/dev/null; then
    echo "patchbook isn't installed, so this commit can't record hand edits to the build output." >&2
    echo "Install it with npm install -g @patchbook/cli, or skip it once with PATCHBOOK_HOOK=0 git commit" >&2
    exit 1
  fi
  patchbook hook run || exit 1
fi
`;

/** No `exec`, so the manager's checks run after it, and `|| exit 1` stops the commit when the record fails even if those checks pass.
 * Git runs hooks from the worktree root, so in a repo without a patchbook the lines do nothing, which keeps them safe in a hooks folder that every repo shares. */
const HOOK_LINES = `# patchbook: record hand edits to the build output and rebuild it, before the checks below. Skip it once with PATCHBOOK_HOOK=0 git commit
${GUARD}`;

const CALLS_PATCHBOOK = /^[^#\n]*\bpatchbook hook run\b/m;
const PRE_COMMIT_ENTRY: Entry = { event: "pre-commit", run: GUARD };
const HOOK_CHANGE = "patchbook-hook";

/** lefthook reads each of its config names in every format. */
const LEFTHOOK_FILES = Object.keys(LEFTHOOK).flatMap((ext) => ["lefthook", ".lefthook", ".config/lefthook"].map((name) => `${name}.${ext}`));

/** Git runs `<dir>/_/pre-commit`, which runs `<dir>/pre-commit`. */
type ScriptManager = { name: string; dir: string; install: string };
/** `dispatcher` marks the hook the manager installs in `.git/hooks`. `legacy` is what its migration mode appends to the name of the hook it replaced and still runs. */
type ConfigManager = {
  name: string; files: readonly string[]; dispatcher: RegExp; legacy?: string; formats: Readonly<Record<string, Format>>; note?: string;
  /** What its config writes in place of a git hook's arguments `$1`, `$2` and `$3`, which its scripts don't get. */
  args: (event: string) => readonly string[];
};

const SCRIPT_MANAGERS: readonly ScriptManager[] = [
  { name: "Vite+", dir: ".vite-hooks", install: "vp config" },
  { name: "husky", dir: ".husky", install: "npx husky" },
];
// pre-commit comes first because its dispatcher marker is the more specific, and a pre-commit hook can name lefthook in a path.
const CONFIG_MANAGERS: readonly ConfigManager[] = [
  {
    name: "the pre-commit framework", files: [".pre-commit-config.yaml"],
    dispatcher: /File generated by pre-commit/, legacy: ".legacy",
    formats: PRE_COMMIT,
    args: (event) => (event === "post-rewrite" ? ["$PRE_COMMIT_REWRITE_COMMAND"] : ["$PRE_COMMIT_FROM_REF", "$PRE_COMMIT_TO_REF", "$PRE_COMMIT_CHECKOUT_TYPE"]),
  },
  {
    name: "lefthook",
    files: LEFTHOOK_FILES,
    dispatcher: /\blefthook\b/,
    formats: LEFTHOOK,
    note: "Leave parallel off: patchbook stages files, so it must run alone.",
    args: () => ["{1}", "{2}", "{3}"],
  },
];

type Hook =
  | { kind: "git"; path: string; gitRunsIt: true }
  | { kind: "foreign"; path: string; gitRunsIt: true }
  | { kind: "script"; manager: ScriptManager; path: string; gitRunsIt: boolean }
  | { kind: "config"; manager: ConfigManager; path: string; gitRunsIt: boolean };

function hookPaths(root: string): { hooksPath: string | null; hookFile: string } {
  const [common, hooks, hookFile] = git(["rev-parse", "--git-common-dir", "--git-path", "hooks", "--git-path", "hooks/pre-commit"], { cwd: root })
    .split("\n").map((p) => (isAbsolute(p) ? p : join(root, p))) as [string, string, string];
  return { hooksPath: resolve(hooks) === resolve(join(common, "hooks")) ? null : hooks, hookFile };
}

function ours(path: string): boolean {
  if (!exists(path)) return false;
  const text = readTextReplace(path);
  return text === SCRIPT || text === UNGUARDED_SCRIPT;
}

const scriptHook = (manager: ScriptManager, dir: string, gitRunsIt: boolean): Hook => ({ kind: "script", manager, path: join(dir, "pre-commit"), gitRunsIt });

/** The config files the manager finds, in the order it reads them. A name that resolves to a file already found is the same file, not another one. */
function configFiles(root: string, manager: ConfigManager): string[] {
  const seen = new Set<string>();
  return manager.files.map((f) => join(root, f)).filter((f) => {
    if (!exists(f)) return false;
    const { dev, ino } = statSync(f);
    const id = `${dev}:${ino}`;
    return !seen.has(id) && !!seen.add(id);
  });
}

const configFile = (root: string, manager: ConfigManager): string | undefined => configFiles(root, manager)[0];

function findHook(root: string): Hook {
  const { hooksPath, hookFile } = hookPaths(root);
  if (hooksPath !== null) {
    const dir = dirname(hooksPath);
    const script = basename(hooksPath) === "_" && under(dir, root) ? SCRIPT_MANAGERS.find((m) => basename(dir) === m.dir) : undefined;
    return script ? scriptHook(script, dir, true) : { kind: "foreign", path: hookFile, gitRunsIt: true };
  }
  const text = exists(hookFile) ? readTextReplace(hookFile) : null;
  const dispatcher = text === null ? undefined : CONFIG_MANAGERS.find((m) => m.dispatcher.test(text));
  const legacyFile = dispatcher?.legacy ? hookFile + dispatcher.legacy : null;
  const runner = ours(hookFile) ? hookFile : legacyFile !== null && ours(legacyFile) ? legacyFile : null;
  const theirs = text !== null && runner === null;
  if (!theirs) {
    const script = SCRIPT_MANAGERS.find((m) => lexists(join(root, m.dir, "pre-commit")));
    if (script) return scriptHook(script, join(root, script.dir), false);
    for (const manager of dispatcher ? [dispatcher, ...CONFIG_MANAGERS] : CONFIG_MANAGERS) {
      const file = configFile(root, manager);
      if (file) return { kind: "config", manager, path: file, gitRunsIt: false };
    }
    return { kind: "git", path: runner ?? hookFile, gitRunsIt: true };
  }
  const file = dispatcher && configFile(root, dispatcher);
  return dispatcher && file ? { kind: "config", manager: dispatcher, path: file, gitRunsIt: true } : { kind: "foreign", path: hookFile, gitRunsIt: true };
}

/** A manager's config calls patchbook only when the entry `hook install` would print is already there, so a config that only mentions the call doesn't count. */
function runsPatchbook(hook: Hook): boolean {
  if (!exists(hook.path)) return false;
  const text = readTextReplace(hook.path);
  if (hook.kind !== "config") return CALLS_PATCHBOOK.test(text);
  return hook.manager.formats[extname(hook.path).slice(1)]!(text, PRE_COMMIT_ENTRY, hook.path) === PRESENT;
}

/** What `putFirst` puts into a manager's script, and how it tells and says so. */
type Wire = { lines: string; previous: string | null; calls: RegExp; intent: (m: ScriptManager, where: string) => string; put: (m: ScriptManager, where: string) => string };

function withPatchbook(data: Uint8Array, wire: Wire): Uint8Array {
  const text = decodeReplace(data);
  if (wire.calls.test(text)) {
    if (wire.previous === null) return data;
    for (const eol of ["\n", "\r\n"]) {
      const previous = encode(wire.previous.replaceAll("\n", eol));
      const at = Buffer.from(data).indexOf(previous);
      if (at >= 0) return concat(data.subarray(0, at), encode(wire.lines.replaceAll("\n", eol)), data.subarray(at + previous.length));
    }
    return data;
  }
  const end = data[0] === 0x23 && data[1] === 0x21 ? data.indexOf(0x0a) + 1 || data.length : 0;
  const rest = data.subarray(end);
  const newline = encode("\n");
  return concat(data.subarray(0, end), end > 0 && data[end - 1] !== 0x0a ? newline : new Uint8Array(), encode(wire.lines), rest.length ? newline : new Uint8Array(), rest);
}

function shown(root: string, path: string): string {
  const inside = relative(root, resolve(path));
  return inside === ".." || inside.startsWith("../") ? path : inside;
}

const hookIntent = (m: ScriptManager, where: string) =>
  `Run patchbook first in ${where}, the pre-commit script ${m.name} runs, so commits keep recording hand edits to the build output.`;

const PUT_FIRST = (m: ScriptManager, where: string) => `patchbook: put \`patchbook hook run\` first in ${where}, which ${m.name} runs on each commit`;

const PRE_COMMIT_WIRE: Wire = { lines: HOOK_LINES, previous: null, calls: CALLS_PATCHBOOK, intent: hookIntent, put: PUT_FIRST };

const postWire = (post: PostHook): Wire => ({
  lines: postLines(post),
  previous: post.build === POST_BUILD ? null : postLines({ ...post, build: POST_BUILD }),
  calls: CALLS_BUILD,
  intent: (m, where) => `Run patchbook in ${where}, the ${post.name} script ${m.name} runs, so the output is rebuilt ${post.when}.`,
  put: (m, where) => `patchbook: put \`patchbook hook build\` in ${where}, which ${m.name} runs ${post.when}`,
});

const postRun = (m: ConfigManager, post: PostHook) => {
  const names = m.args(post.name);
  const named = (script: string) => script.replace(/\$([123])/g, (_, n: string) => names[Number(n) - 1] ?? `$${n}`);
  return postLines({ ...post, test: post.test && named(post.test), build: named(post.build) });
};

type ManualPost = { post: PostHook; where: string; exists: boolean };

const ADD_POST = (posts: readonly ManualPost[]) =>
  `patchbook: to rebuild the output after a pull, a branch checkout or a rebase, call \`patchbook hook build\` from ${posts.map((p) => p.post.name).join(", ")}. Put these lines at the top of each file, below its #! line:\n\n`
  + posts.map(({ post, where, exists }) => `${where}${exists ? "" : " (it isn't there; create it with #!/bin/sh as the first line, then run chmod +x on it)"}:\n${postLines(post)}`).join("\n");

function adviseConfig(m: ConfigManager, where: string, config: string, entry: Entry, post: PostHook | null): { said: string | null; config: string } {
  const format = m.formats[extname(where).slice(1)]!;
  const placed = format(config, entry, where);
  if (placed === PRESENT) return { said: null, config };
  const intro = `${m.name} runs this repo's ${entry.event} hook${post ? "" : "s"}`;
  if ("location" in placed) {
    const note = post ? "\n" : m.note ? `\n${m.note}\n` : "";
    const why = post ? `so it rebuilds the output ${post.when}` : `so ${m.name} runs patchbook first for everyone who commits here, and your checks see the rebuilt output`;
    return { said: `patchbook: ${intro}. Add this ${placed.location}, ${why}:\n\n${placed.text}${note}`, config: placed.merged };
  }
  const whole = format("", entry, where) as { text: string };
  const said = `patchbook: ${intro}, but patchbook can't tell where in ${where} to add its lines, because ${placed.why}. Merge this into ${where} by hand, keep your own entries, and keep patchbook's first:\n\n${whole.text}`;
  return { said, config };
}

const MANY_CONFIGS = (m: ConfigManager, wheres: string[]) =>
  `patchbook: ${m.name} has more than one config file here: ${wheres.join(", ")}. It reads ${wheres[0]} and ignores the rest, so patchbook can't tell which one to print lines for. `
  + "Merge them into one file, then run `patchbook hook install`.\n";

const ADD_TO_FOREIGN = (where: string) =>
  `patchbook: ${where} is another tool's hook; add \`patchbook hook run\` to it to record on commit. Put these lines at the top:\n\n${HOOK_LINES}`;

const UNHOOKED = (where: string) =>
  `patchbook: ${where} doesn't run \`patchbook hook run\`, so commits won't record hand edits to the build output. `
  + "Run `patchbook hook install` to see what to add.\n";

const NOT_RUN = (hook: Hook, where: string) =>
  "patchbook: git runs no pre-commit hook here, so commits won't record hand edits to the build output. "
  + (hook.kind === "script" && hook.gitRunsIt
    ? `${hook.manager.name} hasn't installed its hook in this checkout, as in a new git worktree. Run \`${hook.manager.install}\`.\n`
    : hook.kind === "foreign"
      ? `core.hooksPath has no ${where}. Run \`patchbook hook install\` to see what to put there.\n`
      : "Run `patchbook hook install`.\n");

const NOT_EXECUTABLE = (where: string) =>
  `patchbook: git ignores ${where} because it isn't executable, so git runs no pre-commit hook and commits won't record hand edits to the build output. Run \`chmod +x ${where}\`.\n`;

function writesThroughALink(book: Book, path: string): boolean {
  const inside = relative(book.root, dirname(path));
  return isSymlink(path) || inside === ".." || inside.startsWith("../") || resolve(dirname(path)) !== join(resolve(book.root), inside);
}

function isUnrecorded(book: Book, current: ReadonlyMap<string, File>, key: string, calls: RegExp): boolean {
  if (!current.has(key)) return false;
  const built = assemble(book).out.get(key);
  return !built || !calls.test(decodeReplace(built.data));
}

const NEW_SCRIPT_MODE: Mode = 0o755;

/** Puts the wire's lines first in a manager's script. Says whether the script holds them, so false when the filesystem refused the edit. */
async function putFirst(book: Book, hook: Extract<Hook, { kind: "script" }>, wire: Wire, undo?: Undo): Promise<boolean> {
  const where = shown(book.root, hook.path);
  if (writesThroughALink(book, hook.path)) {
    warn(ADD_TO_FOREIGN(where));
    return true;
  }
  const text = exists(hook.path) ? readBytes(hook.path) : null;
  const edited = withPatchbook(text ?? new Uint8Array(), wire);
  const wrote = text === null || !bytesEqual(edited, text);
  if (wrote) {
    undo?.hold(hook.path);
    try {
      if (text === null) mkdirs(dirname(hook.path));
      writeBytes(hook.path, edited);
      if (text === null) chmodSync(hook.path, NEW_SCRIPT_MODE);
    } catch (e) {
      const said = fsMessage(e);
      if (said === null) throw e;
      warn(`patchbook: couldn't put patchbook in ${where} (${said}). Put these lines at the top:\n\n${wire.lines}`);
      return false;
    }
  }
  const key = relative(book.root, hook.path);
  if (book.layout.kind !== "fork" || !isUnrecorded(book, book.currentOutput(), key, wire.calls)) {
    if (wrote) warn(wire.put(hook.manager, where) + "\n");
    return true;
  }
  const seen = book.seen("disk");
  const newScript = text === null ? seen.get(key) : undefined;
  if (newScript) seen.set(key, { ...newScript, mode: NEW_SCRIPT_MODE, chosen: true });
  recordAndStage(book, seen, key, wire.intent(hook.manager, where), newScript !== undefined);
  warn(`${wire.put(hook.manager, where)}, recorded the edit in the patchbook, and staged both\n`);
  return true;
}

function recordAndStage(book: Book, seen: ReadonlyMap<string, Seen>, key: string, intent: string, newScript: boolean): void {
  const oids = (): Map<string, string | null> => new Map<string, string | null>([
    ...unstaged(book.root, [PB]).map((p): [string, string | null] => [p, lexists(join(book.root, p)) ? blobOid(readDisk(join(book.root, p)).data) : null]),
    ...ignoredInPatchbook(book.root),
  ]);
  const before = oids();
  const recorded = record(book, HOOK_CHANGE, intent, { seen, edits: [key] });
  say(recorded.text);
  const wrote = Array.from(oids()).filter(([p, oid]) => oid !== before.get(p)).map(([p]) => p);
  git(["--literal-pathspecs", "add", "-A", "-f", "--", key, ...wrote], { cwd: book.root });
  stageModes(book.root, newScript ? new Map([...recorded.copies, [key, NEW_SCRIPT_MODE]]) : recorded.copies);
}

/** Give each listed index entry its mode, and return the paths it changed. `git add` keeps an entry's mode under
 * core.fileMode=false and gives a new one 644, so a mode the patchbook decided reaches the commit only this way. Links,
 * deletions and entries already at their mode are skipped, so running it twice changes nothing. Bytes are never staged:
 * each entry keeps its blob, where `update-index --chmod` would stage the working copy's. */
export function stageModes(root: string, modes: ReadonlyMap<string, Mode>, env: Env = process.env): string[] {
  if (!modes.size) return [];
  const entries: string[] = [];
  const changed: string[] = [];
  for (const entry of decode(run(["git", "ls-files", "-s", "-z"], { cwd: root, env })).split("\0")) {
    const tab = entry.indexOf("\t");
    const [name = "", oid = "", stage = ""] = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    const want = modes.get(path);
    const have = parseGitMode(name);
    if (tab < 0 || stage !== "0" || want === undefined || want === LINK || have === undefined || have === LINK || have === want) continue;
    entries.push(`${gitMode(want)} ${oid}\t${path}\0`);
    changed.push(path);
  }
  if (entries.length) run(["git", "update-index", "-z", "--index-info"], { cwd: root, env, input: encode(entries.join("")) });
  return changed;
}

/** The copies behind the outputs whose bit was chosen in this commit and that the patchbook builds at that bit: ours at
 * the chosen bit, and a base copy at upstream's, which together build it. Under core.fileMode=true `git add` takes a copy's
 * mode from disk. */
function chosenCopies(book: Book, a: Assembly, staged: ReadonlyMap<string, Seen>, sinceHead: ReadonlyMap<string, unknown>): Map<string, Mode> {
  const modes = new Map<string, Mode>();
  if (book.tracksExecBit()) return modes;
  const changes = new Map(readChanges(book, []).map((c) => [c.name, c]));
  const owners = new Map<string, Change>();
  for (const c of changes.values()) for (const e of c.edits) if (e.kind === "file") owners.set(e.path, c);
  for (const [p, now] of staged) {
    const src = a.sources.get(p);
    const up = src && a.upstream.get(src.path)?.mode;
    if (!now.chosen || !sinceHead.has(p) || now.mode === LINK || src === undefined || a.out.get(p)?.mode !== now.mode) continue;
    const change = src.kind === "ours" ? changes.get(src.change) : owners.get(src.path);
    if (change === undefined) continue;
    modes.set(relative(book.root, change.content("ours", src.path)), now.mode);
    const base = change.content("base", src.path);
    if (up !== undefined && up !== LINK && lexists(base)) modes.set(relative(book.root, base), up);
  }
  return modes;
}

/** The outputs among `paths` that the patchbook builds at upstream's mode, at that mode, repo-relative. */
export function upstreamModes(book: Book, a: Assembly, paths: readonly string[]): Map<string, Mode> {
  const modes = new Map<string, Mode>();
  for (const p of paths) {
    const src = a.sources.get(p);
    const built = a.out.get(p)?.mode;
    if (src !== undefined && built !== undefined && built === a.upstream.get(src.path)?.mode) modes.set(inRepo(book, p), built);
  }
  return modes;
}

const hookEnabled = (book: Book) => setting("hook.enabled", book)[0];

const turnOn = (source: Source) =>
  source === "env" ? "Unset PATCHBOOK_HOOK to turn it on." : `Turn it on with \`patchbook config${source === "project" ? " --project" : ""} hook.enabled true\`.`;

/** What `clone` tells you to do next, which depends on whether commits will record. */
export function commitAdvice(book: Book): string {
  const { enabled, source, calls } = inspect(book);
  if (!enabled) return `hook.enabled is off, so commits won't record what you stage. ${turnOn(source)}`;
  if (!calls) return "Commits won't record what you stage until git runs a hook that calls patchbook; see above.";
  return "Make your changes, stage them, and commit: the hook records what you staged in the patchbook and rebuilds.";
}

const isExecutable = (path: string) => (statSync(path).mode & 0o111) !== 0;

function updateScript(path: string): boolean {
  const text = readTextReplace(path);
  if (text !== UNGUARDED_SCRIPT) return false;
  writeHook(path);
  warn(`patchbook: updated ${path} to skip a checkout with no patchbook\n`);
  return true;
}

function keepPreCommit(book: Book, hookFile: string): void {
  if (!exists(hookFile)) {
    writeHook(hookFile);
    warn("patchbook: installed a pre-commit hook that records and builds on each commit\n");
    return;
  }
  if (updateScript(hookFile)) return;
  if (ours(hookFile)) {
    if (!isExecutable(hookFile)) {
      chmodSync(hookFile, 0o755);
      warn(`patchbook: made ${shown(book.root, hookFile)} executable, so git runs it\n`);
    }
    return;
  }
  const migrated = CONFIG_MANAGERS.find((m) => m.legacy && m.dispatcher.test(readTextReplace(hookFile)))?.legacy;
  if (migrated !== undefined && exists(hookFile + migrated)) updateScript(hookFile + migrated);
}

/** A post hook that is there and isn't patchbook's is left alone, for `installHook` to say what to add to it. */
function keepPostHooks(book: Book, hooks: string): void {
  const added: string[] = [];
  for (const post of POST_HOOKS) {
    const path = join(hooks, post.name);
    const text = exists(path) ? readTextReplace(path) : null;
    if (text === null || (text !== postScript(post) && text === postScript({ ...post, build: POST_BUILD }))) {
      writeHook(path, postScript(post));
      added.push(post.name);
    } else if (text === postScript(post) && !isExecutable(path)) {
      chmodSync(path, 0o755);
      warn(`patchbook: made ${shown(book.root, path)} executable, so git runs it\n`);
    }
  }
  if (!added.length) return;
  const names = added.length > 1 ? `${added.slice(0, -1).join(", ")} and ${added.at(-1)}` : added[0];
  warn(`patchbook: installed ${names} ${added.length > 1 ? "hooks that rebuild" : "hook that rebuilds"} the output after a pull, a branch checkout or a rebase\n`);
}

export function keepGitHook(book: Book, undo?: Undo): void {
  if (keepAttributes(book.root, undo)) warn(`patchbook: added ${ATTRIBUTES_FILE}, so branches that each record a change merge without a conflict in series or build.lock. Commit it.\n`);
  const { hooksPath, hookFile } = hookPaths(book.root);
  if (hooksPath !== null || !hookEnabled(book) || !inBookRepo(book)) return;
  undo?.hold(dirname(hookFile));
  keepPreCommit(book, hookFile);
  keepPostHooks(book, dirname(hookFile));
}

/** Where git looks for the hook `name`: its hooks folder, or `core.hooksPath`. */
function hookFileOf(root: string, name: string): string {
  const path = git(["rev-parse", "--git-path", `hooks/${name}`], { cwd: root });
  return isAbsolute(path) ? path : join(root, path);
}

/** Put the post hooks into a manager's scripts, or say what to add when patchbook can't edit the hook git runs. */
async function installPostHooks(book: Book, hook: Hook, undo?: Undo): Promise<void> {
  const manual: ManualPost[] = [];
  const managed: PostHook[] = [];
  for (const post of POST_HOOKS) {
    if (hook.kind === "script" && hook.gitRunsIt) {
      await putFirst(book, { ...hook, path: join(dirname(hook.path), post.name) }, postWire(post), undo);
      continue;
    }
    const file = hookFileOf(book.root, post.name);
    const text = exists(file) ? readTextReplace(file) : null;
    if (text !== null && (text === postScript(post) || CALLS_BUILD.test(text))) continue;
    if (hook.kind === "config" && text !== null && hook.manager.dispatcher.test(text)) managed.push(post);
    else manual.push({ post, where: shown(book.root, file), exists: text !== null });
  }
  if (hook.kind === "config" && managed.length && configFiles(book.root, hook.manager).length === 1) {
    const where = shown(book.root, hook.path);
    let config = adviseConfig(hook.manager, where, readTextReplace(hook.path), PRE_COMMIT_ENTRY, null).config;
    for (const post of managed) {
      const advice = adviseConfig(hook.manager, where, config, { event: post.name, run: postRun(hook.manager, post) }, post);
      if (advice.said !== null) warn(advice.said);
      config = advice.config;
    }
  }
  if (manual.length) warn(ADD_POST(manual));
}

/** Make the hook git runs call patchbook, once `keepGitHook` has installed its own in `.git/hooks`. A config or foreign hook is printed every time, because patchbook can't check where its line sits. */
export async function installHook(book: Book, undo?: Undo): Promise<boolean> {
  if (!hookEnabled(book) || !inBookRepo(book)) return true;
  const hook = findHook(book.root);
  const recorded = await installPreCommit(book, hook, undo);
  await installPostHooks(book, hook, undo);
  return recorded;
}

async function installPreCommit(book: Book, hook: Hook, undo?: Undo): Promise<boolean> {
  switch (hook.kind) {
    case "git":
      return true;
    case "script":
      return await putFirst(book, hook, PRE_COMMIT_WIRE, undo);
    case "config": {
      const files = configFiles(book.root, hook.manager);
      if (files.length > 1) {
        warn(MANY_CONFIGS(hook.manager, files.map((f) => shown(book.root, f))));
        return false;
      }
      const { said } = adviseConfig(hook.manager, shown(book.root, hook.path), readTextReplace(hook.path), PRE_COMMIT_ENTRY, null);
      if (said !== null) warn(said);
      break;
    }
    case "foreign":
      if (!runsPatchbook(hook)) warn(ADD_TO_FOREIGN(shown(book.root, hook.path)));
      break;
  }
  const { hookFile } = hookPaths(book.root);
  if (hook.gitRunsIt && exists(hookFile) && !isExecutable(hookFile)) warn(NOT_EXECUTABLE(shown(book.root, hookFile)));
  return true;
}

/** Install the hook, or warn why not. Until it is installed, a commit doesn't record hand edits. */
export function installHookOrWarn(book: Book, undo?: Undo): void {
  try {
    keepGitHook(book, undo);
  } catch (e) {
    const said = fsMessage(e);
    if (said === null) throw e;
    warn(`patchbook: couldn't install the pre-commit hook (${said})\nUntil it is installed, a commit doesn't record hand edits to the build output in the patchbook.\n`);
  }
}

type HookReport = { enabled: boolean; source: Source; runs: string | null; calls: boolean; checked: string | null; advice: string | null };

function inspect(book: Book): HookReport {
  const [enabled, source] = setting("hook.enabled", book);
  const hook = findHook(book.root);
  const { hookFile } = hookPaths(book.root);
  const present = exists(hookFile);
  const runs = present && isExecutable(hookFile) ? hookFile : null;
  const calls = runs !== null && (!hook.gitRunsIt || runsPatchbook(hook));
  const advice = !enabled || calls ? null
    : runs !== null ? UNHOOKED(shown(book.root, hook.path))
    : present ? NOT_EXECUTABLE(shown(book.root, hookFile))
    : NOT_RUN(hook, shown(book.root, hook.path));
  return { enabled, source, runs: runs && shown(book.root, runs), calls, checked: hook.gitRunsIt ? shown(book.root, hook.path) : null, advice };
}

export function warnUnhooked(book: Book): void {
  const { advice } = inspect(book);
  if (advice !== null) warn(advice);
}

function printHookStatus(book: Book): void {
  const { enabled, source, runs, calls, checked, advice } = inspect(book);
  const where = calls && checked !== null && runs !== checked ? `, in ${checked}` : "";
  say(`hook.enabled: ${enabled ? "on" : "off"} (${source})\ngit runs: ${runs ?? "nothing"}\ncalls patchbook: ${calls ? "yes" : "no"}${where}\n${advice ?? ""}`);
}

/** Whether the build reads an untracked file. It reads only a change's `CHANGE.md` and the `.pb` copies in its `base` and `ours`, and the `.entries` files in `blocks/`, so a stray `.DS_Store` beside them is not an input. */
function readByBuild(p: string): boolean {
  if (!p.startsWith(`${PB}/`)) return true;
  const [dir, , ...inChange] = p.slice(PB.length + 1).split("/");
  if (dir === "blocks") return p.endsWith(".entries");
  if (dir !== "changes") return true;
  return inChange.join("/") === "CHANGE.md" || ((inChange[0] === "base" || inChange[0] === "ours") && inChange.length > 1 && p.endsWith(".pb"));
}

function unstaged(root: string, paths: string[]): string[] {
  if (!paths.length) return [];
  git(["update-index", "-q", "--refresh"], { cwd: root });
  const listed = (args: string[]) => decode(run(["git", "--literal-pathspecs", ...args, "--", ...paths], { cwd: root })).split("\0");
  return [...new Set([...listed(["diff-files", "--name-only", "-z"]), ...listed(["ls-files", "-z", "-o", "--exclude-standard"]).filter(readByBuild)].filter(Boolean))].sort(byCodePoint);
}

const inRepoTarget = (p: string): boolean => p !== "." && p !== ".." && !p.startsWith("../") && p !== ".git" && !p.startsWith(".git/");

/** Git sees a staged link as unchanged when only its target changed, so the in-repo file each build input links to is checked too.
 * A target outside the repo has no index entry and is read from disk. */
function linkTargets(book: Book, inputs: string[]): string[] {
  const root = resolve(book.root);
  return inputs.filter((p) => isSymlink(join(book.root, p))).map((p) => relative(root, resolve(join(book.root, p)))).filter(inRepoTarget);
}

function ignoredInPatchbook(root: string): Map<string, string> {
  const listed = decode(run(["git", "ls-files", "-z", "-o", "-i", "--exclude-standard", "--", PB], { cwd: root })).split("\0");
  return new Map(listed.filter(Boolean).map((p) => [p, blobOid(readDisk(join(root, p)).data)]));
}

function refuseBehindLinks(book: Book, paths: string[]): void {
  const behind = new Map<string, string[]>();
  for (const p of paths) {
    const parts = p.split("/");
    const link = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/")).find((folder) => isSymlink(join(book.outputRoot(), folder)));
    if (link !== undefined) behind.set(link, [...(behind.get(link) ?? []), inRepo(book, p)]);
  }
  if (!behind.size) return;
  throw new Fail(Array.from(behind, ([link, files]) => `${inRepo(book, link)} is a link. Git can't stage these paths behind it:\n  ${files.join("\n  ")}`).join("\n")
    + "\nPatchbook can't record a folder turned into a link. Put the folder back, or skip the hook once with PATCHBOOK_HOOK=0.");
}

function committable(book: Book, staged: ReadonlyMap<string, File>, paths: string[]): string[] {
  const missing = paths.filter((p) => !staged.has(p));
  if (!missing.length) return paths;
  refuseBehindLinks(book, missing);
  const absent = missing.map((p) => inRepo(book, p));
  const found = spawn(["git", "check-ignore", "-z", "--stdin"], { cwd: book.root, input: encode(absent.join("\0")) });
  if (found.code !== 0 && found.code !== 1) throw new Fail(`git check-ignore failed:\n${decodeReplace(found.stderr).trim()}`);
  const ignored = new Set(decode(found.stdout).split("\0"));
  return paths.filter((p) => !ignored.has(inRepo(book, p)));
}

function committedBuildLock(book: Book): BuildLock {
  const found = spawn(["git", "cat-file", "blob", `HEAD:${relative(book.root, buildLockPath(book))}`], { cwd: book.root });
  return found.code === 0 ? builtPaths(book, decode(found.stdout)) : new Map();
}

function isFolder(book: Book, p: string): boolean {
  const f = join(book.outputRoot(), p);
  return isDir(f) && !isSymlink(f);
}

function onDisk(book: Book, p: string): File | undefined {
  const f = join(book.outputRoot(), p);
  return lexists(f) && !isFolder(book, p) ? readDisk(f) : undefined;
}

function leftByLastBuild(book: Book, lock: BuildLock | null, p: string, out?: ReadonlyMap<string, File>): boolean {
  if (lock === null || isFolder(book, p)) return false;
  const disk = onDisk(book, p);
  return disk === undefined ? !lock.has(p) : builtAs(disk, lock.get(p), out?.get(p)?.mode, book.tracksExecBit());
}

function refuseOverwrites(book: Book, clobbered: string[]): void {
  if (!clobbered.length) return;
  const intentToAdd = decode(run(["git", "diff-files", "-z", "--name-only", "--diff-filter=A"], { cwd: book.root })).split("\0").filter(Boolean);
  throw new Fail("the build changes these files, which have changes you haven't staged:\n  " + clobbered.join("\n  ")
    + "\nStaging them would record them over the build's change. "
    + (intentToAdd.length ? "git can't stash while the index holds `git add -N` entries, so first run "
      + `\`git --literal-pathspecs rm -q --cached -- ${intentToAdd.map(shellQuote).join(" ")}\`, which keeps the files on disk. Then stash` : "Stash")
    + ` them with \`git --literal-pathspecs stash push -a -- ${clobbered.map((p) => shellQuote(inRepo(book, p))).join(" ")}\`, commit, `
    + "then `git stash pop` puts them back on the new build. Or skip the hook once with PATCHBOOK_HOOK=0.");
}

function diskWrites(book: Book, lock: BuildLock | null, staged: ReadonlyMap<string, File>, out: ReadonlyMap<string, File>): { writes: Changes; userOnly: string[] } {
  const differ = [...new Set([...out.keys(), ...staged.keys(), ...(lock?.keys() ?? [])])].sort(byCodePoint)
    .filter((p) => !sameFile(onDisk(book, p), out.get(p), book.tracksExecBit()));
  const loose = new Set(unstaged(book.root, differ.map((p) => inRepo(book, p))));
  const matchesIndex = (p: string) =>
    staged.has(p) ? !loose.has(inRepo(book, p)) || sameFile(onDisk(book, p), staged.get(p), false) : !lexists(join(book.outputRoot(), p));
  const userOnly = differ.filter((p) => !matchesIndex(p) && !leftByLastBuild(book, lock, p, out));
  const writes = differ.filter((p) => !userOnly.includes(p));
  return { writes: { stale: writes.filter((p) => !out.has(p)), changed: writes.filter((p) => out.has(p)) }, userOnly };
}

/** During `git commit <paths>`, git runs the hook on `<git dir>/next-index-<pid>.lock` and holds the lock on the real index,
 * which it writes back after the commit. That lock is `<git dir>/index.lock`, unless you set GIT_INDEX_FILE yourself. */
function partialCommit(root: string): { lock: string | null } | null {
  const hooked = process.env["GIT_INDEX_FILE"];
  const dir = resolve(git(["rev-parse", "--path-format=absolute", "--git-dir"], { cwd: root }));
  if (!hooked || dirname(resolve(hooked)) !== dir || !/^next-index-\d+\.lock$/.test(basename(hooked))) return null;
  const lock = join(dir, "index.lock");
  return { lock: exists(lock) ? lock : null };
}

function inBookRepo(book: Book): boolean {
  // The common dir, not the git dir: every linked worktree of a repo runs the same hooks folder.
  const gitDir = (cwd: string) => resolve(git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd }));
  return gitDir(process.cwd()) === gitDir(book.root);
}

function refuseOtherRepo(book: Book): void {
  if (inBookRepo(book)) return;
  throw new Fail(`${PB}/config.toml is in ${book.root}, which is another git repo than the one you're in, so no hook was installed. `
    + `Run \`patchbook hook install\` in ${book.root}, or start a patchbook here with \`patchbook init\`.`);
}

const lockPath = (book: Book): string => relative(book.root, join(book.dir, "upstream.lock"));

/** The tree each upstream is pinned to by the upstream.lock in the index, or null when the index holds no lock.
 * The index holds only the path of a staged link, so the lock it points to is read, as the build reads it. */
function stagedPins(book: Book): Map<string, string> | null {
  const rel = lockPath(book);
  const staged = spawn(["git", "cat-file", "blob", `:${rel}`], { cwd: book.root });
  if (staged.code !== 0) return null;
  const linked = git(["ls-files", "-s", "--", rel], { cwd: book.root }).startsWith("120000 ");
  let pins;
  try {
    pins = linked ? book.lock() : parseLock(decodeLock(staged.stdout));
  } catch (e) {
    if (!(e instanceof Fail)) throw e;
    throw new Fail(`the ${rel} in the index can't be read (${e.message}), so the hook can't tell which copy to stage. `
      + "Stage a good lock, or skip the hook once with PATCHBOOK_HOOK=0.");
  }
  return new Map(pins.map((p) => [p.name, p.tree]));
}

/** The tree git would commit from the index, or null when it can't write one, as with unmerged paths. */
function indexTree(root: string): string | null {
  const out = spawn(["git", "write-tree"], { cwd: root });
  return out.code === 0 ? decode(out.stdout).trim() : null;
}

function headTree(root: string): string {
  const head = spawn(["git", "rev-parse", "--verify", "--quiet", "HEAD^{tree}"], { cwd: root });
  if (head.code === 0) return decode(head.stdout).trim();
  return decode(run(["git", "hash-object", "-t", "tree", "--stdin"], { cwd: root, input: new Uint8Array() })).trim();
}

function committedBlob(book: Book, path: string): { mode: string; data: Uint8Array } | null | undefined {
  const entry = spawn(["git", "ls-tree", "HEAD", "--", path], { cwd: book.root });
  if (entry.code !== 0 || !decode(entry.stdout).trim()) return undefined;
  const [, mode, sha] = /^(\d+) blob (\w+)\t/.exec(decode(entry.stdout)) ?? [];
  if (!mode || !sha) return null;
  const blob = spawn(["git", "cat-file", "blob", sha], { cwd: book.root });
  return blob.code === 0 ? { mode, data: blob.stdout } : null;
}

function committedPins(book: Book): Map<string, string> | null {
  const path = lockPath(book);
  let lock = committedBlob(book, path);
  if (lock === undefined) return new Map();
  if (lock?.mode === "120000") {
    const text = decodeReplace(lock.data);
    const target = join(dirname(path), text);
    lock = isAbsolute(text) || !inRepoTarget(target) ? null : committedBlob(book, target);
  }
  if (!lock || lock.mode === "120000") return null;
  try {
    return new Map(parseLock(decodeReplace(lock.data)).map((p) => [p.name, p.tree]));
  } catch (e) {
    if (e instanceof Fail) return null;
    throw e;
  }
}

function copyIsPinned(u: Upstream, vendor: string, tree: string): boolean {
  try {
    u.vendoredCopy(vendor, tree);
    return true;
  } catch (e) {
    if (e instanceof Fail) return false;
    throw e;
  }
}

const inHead = (book: Book, path: string): boolean => decode(spawn(["git", "ls-tree", "HEAD", "--", path], { cwd: book.root }).stdout).trim() !== "";

function pinAdvice(book: Book, named: string[], copies: string[]) {
  const lock = lockPath(book);
  const locks = [lock, ...linkTargets(book, [lock])];
  const paths = [...new Set([...named, ...locks, ...copies])];
  const fresh = paths.filter((p) => !inHead(book, p));
  return {
    paths: paths.map(shellQuote).join(" "),
    first: fresh.length ? `run \`git add ${fresh.map(shellQuote).join(" ")}\` first, then ` : "",
    stage: locks.map(shellQuote).join(" "),
  };
}

/**
 * Git builds a partial commit's index from HEAD and the paths named, and the hook can't add the pinned copy to it without committing a
 * path the user left out. So a commit that moves a pin must also hold the matching copy, and one that doesn't is refused.
 */
function refuseSplitPin(book: Book): void {
  if (partialCommit(book.root) === null) return;
  const pins = stagedPins(book);
  const was = pins && committedPins(book);
  if (!pins || !was) return;
  const split = book.upstreams.flatMap((u) => {
    const tree = pins.get(u.name);
    const rel = u.vendor ? relative(book.root, u.vendor) : null;
    return u.vendor && rel && tree && was.get(u.name) !== tree && stagedTree(book.root, rel) !== tree && copyIsPinned(u, u.vendor, tree) ? [{ name: u.name, rel }] : [];
  });
  if (!split.length) return;
  const lock = lockPath(book);
  const { paths, first, stage } = pinAdvice(book, [], split.map((s) => s.rel));
  throw new Fail(`refusing this commit: ${split.map((s) => `it moves the pin of ${s.name} in ${lock} but not its vendored copy, ${s.rel}`).join(", and ")}. `
    + "A clone of it would fail `patchbook status`.\n"
    + `Commit both: ${first}add these to the paths you named: ${paths}, or make a full commit with \`git commit\` and no paths (run \`git add ${stage}\` first), or skip the hook once with PATCHBOOK_HOOK=0.`);
}

/**
 * Put the pinned copy into the index for each vendor folder where the index holds anything else. The pin is the one the index's own
 * upstream.lock names, and a folder whose upstream the index has no pin for is left alone. Git has already decided what the commit holds
 * from the index it read before the hook, so a step that leaves nothing to commit says so and refuses, and any other replacement says so too.
 */
function stageVendors(book: Book): void {
  if (partialCommit(book.root) !== null) return;
  const pins = stagedPins(book);
  if (!pins) return;
  const stale: { name: string; rel: string; tree: string }[] = [];
  for (const u of book.upstreams) {
    const tree = pins.get(u.name);
    if (!u.vendor || !tree) continue;
    const rel = relative(book.root, u.vendor);
    if (stagedTree(book.root, rel) !== tree) stale.push({ name: u.name, rel, tree });
  }
  if (!stale.length) return;
  for (const { name, tree } of stale) {
    if (spawn(["git", "cat-file", "-e", `${tree}^{tree}`], { cwd: book.root }).code !== 0) {
      throw new Fail(`the pin for ${name} names tree ${tree}, which this repo doesn't have, so the hook can't stage the copy. Run \`patchbook sync ${name}\` to fetch it.`);
    }
  }
  const was = indexTree(book.root);
  try {
    for (const { rel, tree } of stale) {
      git(["--literal-pathspecs", "rm", "-rqf", "--cached", "--ignore-unmatch", "--", rel], { cwd: book.root });
      git(["read-tree", `--prefix=${rel}/`, tree], { cwd: book.root });
    }
    const head = headTree(book.root);
    if (was && was !== head && indexTree(book.root) === head) {
      throw new Fail(`nothing would be left to commit. The staged changes were all under ${stale.map((s) => s.rel).join(", ")}, `
        + `which the pre-commit hook replaces with the pinned copy of ${stale.map((s) => s.name).join(", ")}. `
        + "Record the change in the patchbook, or skip the hook once with PATCHBOOK_HOOK=0. "
        + `If the change is the removal of the copy, delete the upstream's vendor line in ${PB}/config.toml and stage that file too, so the commit stops vendoring it.`);
    }
  } catch (e) {
    if (was) git(["read-tree", was], { cwd: book.root });
    throw e;
  }
  for (const { name, rel } of stale) warn(`patchbook: the pre-commit hook staged the pinned copy of ${name} under ${rel}, in place of what the index held\n`);
}

type Checkout = { before: string; after: string };

function checkoutKeptInputs(book: Book, { before, after }: Checkout): boolean {
  const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  if (!oid.test(before) || !oid.test(after) || lexists(join(book.dir, "hooks.ts")) || book.vendors().length) return false;
  const inputs = [
    PB, ...buildInputs(book), ...placeholderOutputs(book).map((p) => inRepo(book, p)),
  ];
  if (inputs.some((p) => p.split("/").some((_, i, parts) => isSymlink(join(book.root, ...parts.slice(0, i + 1)))))) return false;
  const paths = new Set(inputs);
  for (const revision of [before, after]) {
    const tree = spawn(["git", "ls-tree", "-rz", "--full-tree", revision], { cwd: book.root });
    if (tree.code !== 0) return false;
    for (const entry of decodeReplace(tree.stdout).split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const path = entry.slice(entry.indexOf("\t") + 1);
      if (inputs.some((p) => p === path || p.startsWith(`${path}/`))) paths.add(path);
    }
  }
  return spawn(["git", "--literal-pathspecs", "diff-tree", "--quiet", "-r", "--no-renames", "--ignore-submodules=none", "--end-of-options", before, after, "--", ...paths], { cwd: book.root }).code === 0;
}

/** The build a post hook runs. Git has already merged, switched or rebased and ignores the exit code, so a build that can't run says why and exits 0. */
async function buildAfterGit(): Promise<number> {
  try {
    const book = await Book.find();
    if (!hookEnabled(book)) return 0;
    const before = process.env["PATCHBOOK_CHECKOUT_BEFORE"];
    const after = process.env["PATCHBOOK_CHECKOUT_AFTER"];
    if (before !== undefined && after !== undefined && checkoutKeptInputs(book, { before, after })) return 0;
    return await cmdBuild({ force: false, commit: false, quiet: true });
  } catch (e) {
    if (e instanceof NoBook) return 0;
    if (!(e instanceof Fail)) throw e;
    warn(`patchbook: couldn't rebuild the output after this git command: ${e.message}\nThe output is behind the patchbook until you fix that and run \`patchbook build\`.\n`);
    return 0;
  }
}

export async function cmdHook(args: { action: "install" | "run" | "status" | "build" }) {
  if (args.action === "status") {
    printHookStatus(await Book.find());
    return 0;
  }
  if (args.action === "build") return await buildAfterGit();
  if (args.action === "install") {
    const book = await Book.find();
    refuseOtherRepo(book);
    if (hookEnabled(book)) {
      keepGitHook(book);
      return await installHook(book) ? 0 : 1;
    } else warn(`patchbook: hook.enabled is off, so no hook was installed. ${turnOn(setting("hook.enabled", book)[1])}\n`);
    return 0;
  }
  const undo = new Undo();
  try {
    return await runHook(undo);
  } catch (e) {
    const stuck = undo.restore();
    if (stuck.length) {
      warn("patchbook: couldn't put these back as they were:\n  " + stuck.join("\n  ")
        + "\nCheck that you can write to them, then compare them with `git diff` before you commit again.\n");
    }
    throw e;
  }
}

function refuseProblems(book: Book, a: Assembly, recorded?: readonly string[]): void {
  const refused = a.problems.filter((p) => "refuse" in p);
  const merging = refused.filter((p) => p.problem === "conflict" && p.file === "series" && !("change" in p));
  const conflicts = refused.filter((p) => p.problem === "conflict" && (p.file !== "series" || "change" in p));
  const named = refused.filter((p) => p.file === "series" && p.problem !== "conflict");
  const edits = refused.filter((p) => p.file !== "series" && p.problem !== "conflict");
  if (refused.length) {
    const lines = (ps: Problem[]) => ps.map((p) => `  ${describe(p)}\n`).join("");
    const skip = "or skip the hook once with PATCHBOOK_HOOK=0.";
    const sourcePaths = new Set(conflicts.map((p) => ("change" in p ? p.file : p.file.slice("blocks/".length, -".entries".length))));
    const files = recorded
      ? recorded.filter((p) => a.sources.has(p) && sourcePaths.has(a.sources.get(p)!.path)).map((p) => inRepo(book, p))
      : conflicts.map((p) => relative(book.root, "change" in p ? book.data("changes", p.change, "ours", `${p.file}.pb`) : book.data(p.file)));
    throw new Fail([
      ...(merging.length ? [`refusing this commit: series ${SERIES_CONFLICT}, ${skip}`] : []),
      ...(conflicts.length ? [`refusing this commit: unresolved conflict markers in the patchbook.\n${files.map((f) => `  ${f}\n`).join("")}`
        + `Resolve the markers in these files, stage them, and commit again, ${skip}`] : []),
      ...(named.length ? [`refusing this commit: a change name isn't valid.\n${lines(named)}Rename it to lowercase letters, digits and dashes in series and changes/, ${skip}`] : []),
      ...(edits.length ? [`refusing this commit: a change writes where a build must not.\n${lines(edits)}Edit or remove that line in the change's CHANGE.md, ${skip}`] : []),
    ].join("\n"));
  }
}

async function runHook(undo: Undo) {
  const skip = ", or skip the hook once with PATCHBOOK_HOOK=0";
  const book = await Book.find(skip);
  if (!setting("hook.enabled", book)[0]) return 0;
  book.refuseLinks(skip);
  refuseMergedUpstream(book, "hook");
  const lock = readBuildLock(book);
  const readEdits = placeholderOutputs(book).filter((p) => !leftByLastBuild(book, lock, p)).map((p) => inRepo(book, p));
  const inputs = buildInputs(book);
  const loose = unstaged(book.root, [...inputs, ...linkTargets(book, inputs), ...readEdits]);
  if (loose.length) {
    const lock = lockPath(book);
    const copies = loose.includes(lock) || linkTargets(book, [lock]).some((p) => loose.includes(p)) ? book.upstreams.flatMap((u) => u.vendor ? [relative(book.root, u.vendor)] : []) : [];
    const advice = pinAdvice(book, loose, copies);
    const stage = copies.length
      ? `stage them, or ${advice.first}name ${advice.paths} in \`git commit <path>\`, which records the pin with its vendored ${copies.length > 1 ? "copies" : "copy"},`
      : "stage them (or name them in `git commit <path>`)";
    throw new Fail("the patchbook has changes that aren't in this commit:\n  " + loose.join("\n  ") + `\nThe build reads them, so ${stage} or stash them, or skip the hook once with PATCHBOOK_HOOK=0.`);
  }
  refuseSplitPin(book);
  const ignored = ignoredInPatchbook(book.root);
  const staged = book.seen("index");
  const committed = committedBuildLock(book);
  const sinceHead = book.stagedChanges();
  const removedFromIndex = (out: ReadonlyMap<string, File>) => Array.from(sinceHead).filter(([p, c]) => c.staged === null && out.has(p)).map(([p]) => p);
  const stagedEdits = (out: ReadonlyMap<string, File>) => {
    const removed = removedFromIndex(out);
    refuseBehindLinks(book, removed);
    const hand = handEdits(book, out, staged, [lock, committed]);
    refuseFolderToFile(book, out, staged, hand, ", or skip the hook once with PATCHBOOK_HOOK=0");
    return [...new Set([...committable(book, staged, hand), ...removed])].sort(byCodePoint);
  };
  const plan = (out: ReadonlyMap<string, File>) => {
    const { stale, changed } = changesOf(staged, out, book.tracksExecBit());
    const stage = new Set([...stale, ...committable(book, staged, changed)]);
    const { writes, userOnly } = diskWrites(book, lock, staged, out);
    refuseOverwrites(book, userOnly.filter((p) => stage.has(p)));
    return { stage: [...stage], disk: writes };
  };
  const asRecorded = (out: ReadonlyMap<string, File>, edits: string[]) => {
    const next = new Map(out);
    for (const p of edits) {
      const now = staged.get(p);
      if (now) next.set(p, { data: now.data, mode: meantMode(now, out.get(p)?.mode) });
      else next.delete(p);
    }
    return next;
  };
  let a = assemble(book);
  const edited = stagedEdits(a.out);
  readBlobsOf(edited.flatMap((p) => staged.get(p) ?? []));
  const kept = edited.filter((p) => !staged.has(p) && onDisk(book, p) !== undefined);
  if (kept.length) {
    throw new Fail("these files are out of the index but still on disk:\n  " + kept.join("\n  ")
      + "\n`git rm --cached` keeps a file on disk, where the next build takes it for a hand edit. Delete it with `git rm`, "
      + `or keep it with \`git --literal-pathspecs reset -q -- ${kept.map((p) => shellQuote(inRepo(book, p))).join(" ")}\`.`);
  }
  const olderBuild = edited.filter((p) => staged.has(p) && leftByLastBuild(book, lock, p, a.out));
  const buildReads = [...buildInputs(book), ...placeholderOutputs(book).map((p) => inRepo(book, p))];
  if (olderBuild.length && git(["--literal-pathspecs", "diff", "--cached", "--name-only", "--", ...buildReads], { cwd: book.root })) {
    const paths = olderBuild.map((p) => shellQuote(inRepo(book, p))).join(" ");
    throw new Fail("these staged files match no build, but their working copies match the last build:\n  " + olderBuild.join("\n  ")
      + "\nThe index may hold an older build, or edits you undid in the working copy. "
      + `To commit the last build, run \`git --literal-pathspecs add -- ${paths}\`. `
      + `To record what is staged, run \`git --literal-pathspecs checkout -- ${paths}\`, which puts it in the working copy. Then commit again.`);
  }
  refuseProblems(book, a);
  for (const p of edited.filter((p) => !a.out.has(p))) {
    const reserved = book.reservedOutput(p);
    if (reserved?.refuse) {
      const inHead = sinceHead.has(p) ? sinceHead.get(p)!.head !== null : staged.has(p);
      throw new Fail(`refusing this commit: ${p} ${inHead ? "is in HEAD" : "is new"}, but a change can't write into ${reserved.place}.\n`
        + `Move ${p} out of there, or skip the hook once with PATCHBOOK_HOOK=0.`);
    }
  }
  let copies: ReadonlyMap<string, Mode> = new Map();
  if (edited.length) {
    if (!a.problems.length) plan(asRecorded(a.out, edited));
    for (const p of buildInputs(book)) undo.hold(join(book.root, p));
    const recorded = record(book, null, process.env["PATCHBOOK_INTENT"] ?? null, { seen: staged, edits: edited, undo, assembly: a });
    copies = recorded.copies;
    a = recorded.after ?? assemble(book);
    refuseProblems(book, a, edited);
    say(recorded.text);
  }
  let built: string[] = [];
  const lostDeletes = Array.from(sinceHead).filter(([p, c]) => c.staged === null && a.dropped.has(p)).map(([p]) => p);
  const left = [...new Set([...stagedEdits(a.out), ...lostDeletes])].sort(byCodePoint);
  if (left.length) {
    throw new Fail("couldn't record these hand edits:\n  " + left.join("\n  ")
      + (a.problems.length ? "\nThe patchbook has problems, which may be why; `patchbook status` lists them." : "")
      + "\nMove them into the patchbook yourself, or skip the hook once with PATCHBOOK_HOOK=0.");
  }
  if (a.problems.length) {
    warn(`patchbook: ${a.problems.length} problems, so the output wasn't rebuilt. \`patchbook status\` lists them.\n`);
  } else {
    const { stage, disk } = plan(a.out);
    built = stage;
    const written = [...disk.stale, ...disk.changed];
    if (written.length) {
      for (const p of buildInputs(book)) undo.hold(join(book.root, p));
      for (const p of written) undo.hold(join(book.outputRoot(), p));
      writeOutput(book, a.out, disk);
    }
    if (built.length || written.length) warn(`patchbook: built from ${book.pins()}\n`);
  }
  const wrote = [...unstaged(book.root, [...buildInputs(book), ATTRIBUTES_FILE]), ...built.map((p) => inRepo(book, p))];
  const recordedIgnored = Array.from(ignoredInPatchbook(book.root)).filter(([p, oid]) => ignored.get(p) !== oid).map(([p]) => p);
  const adds: string[][] = [];
  if (wrote.length) adds.push(["--literal-pathspecs", "add", "-A", "--", ...wrote]);
  if (recordedIgnored.length) adds.push(["--literal-pathspecs", "add", "-A", "-f", "--", ...recordedIgnored]);
  const upstream = a.problems.length ? new Map<string, Mode>() : upstreamModes(book, a, Array.from(a.out.keys()));
  const modes = new Map([...chosenCopies(book, a, staged, sinceHead), ...upstream, ...copies]);
  for (const add of adds) git(add, { cwd: book.root });
  const moded = stageModes(book.root, modes);
  const partial = partialCommit(book.root);
  if (partial?.lock) {
    const env = { ...process.env, GIT_INDEX_FILE: partial.lock };
    for (const add of adds) git(add, { cwd: book.root, env });
    stageModes(book.root, modes, env);
  } else if (partial && (adds.length || moded.length)) {
    warn("patchbook: your index won't have what the hook staged. After the commit, run "
      + `\`git --literal-pathspecs reset -q -- ${[...new Set([...wrote, ...recordedIgnored, ...moded])].sort(byCodePoint).map(shellQuote).join(" ")}\`\n`);
  }
  stageVendors(book);
  return 0;
}
