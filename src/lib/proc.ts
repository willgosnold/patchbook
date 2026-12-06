// subprocess.run on Bun.spawnSync. Node's spawnSync fails with ENOBUFS above 1 MB of output by
// default, and `git cat-file --batch` on a real upstream is already past that.
import { dirname } from "node:path";
import { Fail } from "./fail.ts";
import { decode, decodeReplace, withoutFinalNewline } from "./text.ts";

export type Env = Record<string, string | undefined>;
export type SpawnOptions = { cwd?: string; input?: Uint8Array; env?: Env; timeout?: number };
/** A finished process. `code` is null when a signal killed it, as it does when `timeout` runs out. */
export type Finished = { code: number | null; stdout: Uint8Array; stderr: Uint8Array; timedOut: boolean };

export function spawn(args: readonly string[], { cwd, input, env, timeout }: SpawnOptions = {}): Finished {
  const result = Bun.spawnSync({
    cmd: [...args],
    stdin: input ?? "inherit",
    stdout: "pipe",
    stderr: "pipe",
    ...(cwd === undefined ? {} : { cwd }),
    ...(env === undefined ? {} : { env }),
    ...(timeout === undefined ? {} : { timeout, killSignal: "SIGKILL" as const, detached: true }),
  });
  // The kill reaches only the child. Its own group, which `detached` made, takes the rest with it.
  if (timeout !== undefined && result.exitedDueToTimeout === true) {
    try {
      process.kill(-result.pid, "SIGKILL");
    } catch {}
  }
  const empty = new Uint8Array();
  return { code: result.exitCode, stdout: result.stdout ?? empty, stderr: result.stderr ?? empty, timedOut: result.exitedDueToTimeout === true };
}

/** git run in `dir` with no config, no attributes and none of our GIT_* variables, finding no repo above `dir`, so its output is the same on every machine. */
export function isolatedGit(args: readonly string[], dir: string): Finished {
  const env = { PATH: process.env["PATH"], HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: dirname(dir) };
  return spawn(["git", ...args], { cwd: dir, env });
}

const WEB_SCHEMES = /(^|\+)(https?|ftps?)$/i;
const AUTHORITY = /\b([a-z][a-z0-9+.-]*):\/\//gi;
const URL_START = /^([a-z][a-z0-9+.-]*):\/\//i;
const HELPER = /^[a-z][a-z0-9+.-]*::/i;
const HOST_PORT = /^(\[[0-9a-f:.]*\]|[^\s:@/[\]]*)(:\d*)?$/i;

type Span = [number, number];

// Git percent-decodes a non-web url once before it splits it. A `%` without two hex digits stays literal.
// Returns the text git splits and, for each of its characters, where that character starts in raw.
function decodeOnce(raw: string): { text: string; from: number[] } {
  let text = "";
  const from: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const hex = raw[i] === "%" ? raw.slice(i + 1, i + 3) : "";
    from.push(i);
    if (/^[0-9a-f]{2}$/i.test(hex)) {
      text += String.fromCharCode(parseInt(hex, 16));
      i += 2;
    } else text += raw[i]!;
  }
  return { text, from };
}

/**
 * The span of `text` to hide for the url whose `scheme://` ends at `start`, or null when patchbook keeps it.
 * User info runs to the last `@` before the first `/`, so a password may hold spaces, `#` or `?`. Past user info,
 * the host must be a host (a web one not empty, since curl reads `http:///u:p@h` as user info) and the port a number, and an ssh path holds no `:` before an `@`. Anything else may be
 * a password git reads as a host, port or path, so it is hidden too.
 */
function schemeSecret(scheme: string, text: string, start: number): Span | null {
  if (scheme.toLowerCase() === "file") return null;
  const web = WEB_SCHEMES.test(scheme);
  const firstSlash = text.indexOf("/", start);
  const rawSlash = firstSlash < 0 ? text.length : firstSlash;
  const urlEnd = text.slice(rawSlash).search(/\s|[a-z][a-z0-9+.-]*:\/\//i);
  const raw = text.slice(start, urlEnd < 0 ? text.length : rawSlash + urlEnd);
  const { text: url, from } = web ? { text: raw, from: Array.from(raw, (_, i) => i) } : decodeOnce(raw);
  const at = (i: number): number => start + (from[i] ?? raw.length);
  const slash = url.indexOf("/") < 0 ? url.length : url.indexOf("/");
  const head = url.slice(0, slash);
  const userEnd = head.lastIndexOf("@");
  let hostEnd = slash;
  if (web) {
    const query = head.search(/[?#]/);
    if (userEnd >= 0) {
      if (query < 0 || query > userEnd || !HOST_PORT.test(head.slice(0, query))) return [at(0), at(userEnd + 1)];
      const queryBlank = head.slice(query).search(/\s/);
      return [at(query), at(queryBlank < 0 ? slash : query + queryBlank)];
    }
    if (query >= 0) hostEnd = query;
  } else if (userEnd >= 0) {
    const colon = head.indexOf(":");
    if (colon >= 0 && colon < userEnd) return [at(colon), at(userEnd)];
  }
  const hostStart = userEnd + 1;
  const hostBlank = url.slice(hostStart, hostEnd).search(/\s/);
  if (hostBlank >= 0) hostEnd = hostStart + hostBlank;
  const hostPort = url.slice(hostStart, hostEnd);
  if (HOST_PORT.test(hostPort) && (web ? hostPort !== "" : !/:[^@]*@/.test(url.slice(slash)))) return null;
  const lastAt = url.lastIndexOf("@");
  if (lastAt >= slash) return [at(0), at(lastAt + 1)];
  const colon = hostPort.indexOf(":", hostPort.startsWith("[") ? hostPort.indexOf("]") + 1 : 0);
  return [at(colon < 0 ? hostStart : hostStart + colon), at(hostEnd)];
}

/** One pass of `redact`. Hiding user info can leave a password in the port behind it, so `redact` repeats this. */
function redactOnce(text: string): string {
  let out = "";
  let shown = 0;
  for (const m of text.matchAll(AUTHORITY)) {
    if (m.index < shown) continue;
    const cut = schemeSecret(m[1]!, text, m.index + m[0].length);
    if (cut === null) continue;
    out += text.slice(shown, cut[0]);
    shown = Math.max(shown, cut[1]);
  }
  return out + text.slice(shown);
}

/** The text with the password of each `scheme://` url in it hidden. */
export function redact(text: string): string {
  for (let next = redactOnce(text); next !== text; next = redactOnce(text)) text = next;
  return text;
}

/**
 * The url with its password hidden, or null when patchbook keeps the url as given. A `scheme://` url, or one
 * behind a remote helper's `<transport>::`, hides what `redact` does. A local path keeps everything. Any other
 * url, or helper address, is one patchbook can't split into user and host the way git would, scp style included, so an `@` after
 * its first `:` may close a password: everything between the two is hidden.
 */
function hidePassword(url: string): string | null {
  const helper = HELPER.exec(url)?.[0].length ?? 0;
  if (URL_START.test(url.slice(helper))) {
    const shown = redact(url);
    return shown === url ? null : shown;
  }
  const address = url.slice(helper);
  const colon = address.indexOf(":");
  if (helper === 0 && (colon < 0 || address.slice(0, colon).includes("/"))) return null;
  const lastAt = address.lastIndexOf("@");
  return colon >= 0 && lastAt > colon ? `${url.slice(0, helper + colon + 1)}…${url.slice(helper + lastAt)}` : null;
}

/** An argument as a message may show it: with any password in it hidden. */
export const shownArgument = (arg: string): string => hidePassword(arg) ?? arg;

export function refuseCredentials(url: string): void {
  const shown = hidePassword(url);
  if (shown !== null) {
    throw new Fail(`${shown} has credentials that patchbook would not keep. Give git the password through a credential helper instead. See: git help credential`);
  }
}

/** Run a command and return its stdout, failing if it exits non-zero. */
export function run(args: readonly string[], options: SpawnOptions & { check?: boolean } = {}): Uint8Array {
  const result = spawn(args, options);
  if ((options.check ?? true) && result.code !== 0) {
    throw new Fail(redact(`${args.join(" ")} failed:\n${decodeReplace(result.stderr).trim()}`));
  }
  return result.stdout;
}

/** Run git with every pathspec taken literally, so a config path like `o*` names that folder and no other.
 * Returns its stdout without the final `\n` git ends a value with. A path can start or end with whitespace, so nothing else is cut, and `-z` output, which ends in a NUL, is whole. */
export function git(args: readonly string[], options: SpawnOptions & { check?: boolean } = {}): string {
  const env = { ...(options.env ?? process.env), GIT_LITERAL_PATHSPECS: "1" };
  return withoutFinalNewline(decode(run(["git", ...args], { ...options, env })));
}

/** text as one word for POSIX sh, in a command patchbook prints for the user to run. A word of only letters,
 * digits and `@%+:,./_-` stays bare, and anything else goes in single quotes. That includes `=`, which zsh
 * expands at the start of a word. */
export function shellQuote(text: string): string {
  if (/^[\w@%+:,./-]+$/.test(text)) return text;
  return `'${text.replaceAll("'", `'"'"'`)}'`;
}

/** `shutil.which`. */
export const which = (name: string): string | null => Bun.which(name);
