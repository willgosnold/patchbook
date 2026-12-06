import { Fail } from "./fail.ts";
import { quote } from "./text.ts";

/** A value JSON.stringify writes as it is. No Map (written as {}), no undefined (dropped), no class instances. */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

type At = string;

export class ShapeError extends Error {
  constructor(readonly at: At, readonly problem: string) {
    super(at ? `${at} ${problem}` : problem);
  }
}

export type Shape<T> = (value: unknown, at: At) => T;
type Fields = Record<string, Shape<unknown>>;
type Read<F extends Fields> = { [K in keyof F]: F[K] extends Shape<infer T> ? T : never };

export function shown(value: unknown): string {
  if (Array.isArray(value)) return "a list";
  if (typeof value === "object" && value !== null) return "an object";
  return typeof value === "string" ? quote(value) : String(value);
}

const wrong = (at: At, want: string, value: unknown) => new ShapeError(at, `must be ${want}, not ${shown(value)}`);
const child = (at: At, key: string) => (at ? `${at}.${key}` : key);

export const string: Shape<string> = (v, at) => {
  if (typeof v !== "string") throw wrong(at, "a string", v);
  return v;
};

export const boolean: Shape<boolean> = (v, at) => {
  if (typeof v !== "boolean") throw wrong(at, "true or false", v);
  return v;
};

export const count: Shape<number> = (v, at) => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw wrong(at, "a whole number from 0", v);
  return v;
};

export const oid: Shape<string> = (v, at) => {
  if (typeof v !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v)) throw wrong(at, "a full object id (40 or 64 lowercase hex digits)", v);
  return v;
};

export function nullable<T>(shape: Shape<T>): Shape<T | null> {
  return (v, at) => (v === null ? null : shape(v, at));
}

export function list<T>(item: Shape<T>): Shape<T[]> {
  return (v, at) => {
    if (!Array.isArray(v)) throw wrong(at, "a list", v);
    return v.map((x, i) => item(x, `${at}[${i}]`));
  };
}

export function named<T extends { name: string }>(item: Shape<T>): Shape<T[]> {
  return (v, at) => {
    const items = list(item)(v, at);
    const first = new Map<string, number>();
    items.forEach(({ name }, i) => {
      const seen = first.get(name);
      if (seen !== undefined) throw new ShapeError(`${at}[${i}]`, `names ${name}, as ${at}[${seen}] does`);
      first.set(name, i);
    });
    return items;
  };
}

export const table: Shape<Record<string, unknown>> = (v, at) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw wrong(at, "an object", v);
  return v as Record<string, unknown>;
};

/** Object.hasOwn, so a field named `constructor` or `__proto__` isn't found on Object.prototype. */
export function object<F extends Fields>(fields: F): Shape<Read<F>> {
  return (v, at) => {
    const found = table(v, at);
    const out: Record<string, unknown> = {};
    for (const [key, shape] of Object.entries(fields)) {
      const path = child(at, key);
      if (!Object.hasOwn(found, key)) throw new ShapeError(path, "is missing");
      out[key] = shape(found[key], path);
    }
    return out as Read<F>;
  };
}

export function versioned<V extends number, F extends Fields>(version: V, fields: F): Shape<{ version: V } & Read<F>> {
  const body = object(fields);
  return (v, at) => {
    const found = table(v, at);
    if (!Object.hasOwn(found, "version")) throw new ShapeError(at, "has no version, so an older patchbook wrote it");
    const got = found["version"];
    if (typeof got !== "number" || !Number.isSafeInteger(got)) throw wrong(child(at, "version"), "a whole number", got);
    if (got < version) throw new ShapeError(at, `is version ${got}, and this patchbook reads version ${version}`);
    if (got > version) throw new ShapeError(at, `is version ${got}, from a newer patchbook; this one reads version ${version}`);
    return { version, ...body(found, at) };
  };
}

class NotJson {
  constructor(readonly at: number | null, readonly problem: string) {}
}

const LITERAL = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;
/** A start of LITERAL that more text could finish. */
const CUT_LITERAL = /^(?:t(?:r(?:u)?)?|f(?:a(?:l(?:s)?)?)?|n(?:u(?:l)?)?|-|-?(?:0|[1-9]\d*)\.\d*|-?(?:0|[1-9]\d*)(?:\.\d+)?[eE][+-]?\d*)$/;
const ESCAPE = /["\\/bfnrt]|u[0-9a-fA-F]{4}/y;

/** Says, in patchbook's words, where text that JSON.parse refused stops being JSON, so the message doesn't hang on a runtime's parser wording.
 * A loop with a stack of closers, not recursion, so deep nesting can't overflow the call stack. */
function notJson(text: string): string {
  let i = 0;
  let open: { at: number; what: string } | null = null;
  const opens = (what: string) => (open ??= { at: i, what });
  const end = () =>
    new NotJson(null, open ? `the ${open.what} that ${open.what === "value" ? "starts" : "opens"} at ${where(text, open.at)} `
      + `${open.what === "value" ? "stops partway" : "never closes"}, so it may be cut short` : "it's empty");
  const space = () => {
    while (/[ \t\n\r]/.test(text[i] ?? "")) i++;
  };
  const next = (want: string) => {
    space();
    if (i >= text.length) throw end();
    if (text[i] !== want) return false;
    i++;
    return true;
  };
  const char = (at: number) => quote(String.fromCodePoint(text.codePointAt(at)!));
  const not = (want: string) => new NotJson(i, `expected ${want}, not ${char(i)}`);
  const string = () => {
    opens("string");
    i++;
    for (;;) {
      if (i >= text.length) throw end();
      const c = text[i]!;
      if (c === '"') return void i++;
      if (c < " ") throw new NotJson(i, `${quote(c)} can't be in a string without an escape`);
      if (c === "\\") {
        if (/^(?:u[0-9a-fA-F]{0,3})?$/.test(text.slice(i + 1))) throw end();
        ESCAPE.lastIndex = i + 1;
        if (!ESCAPE.test(text)) {
          throw new NotJson(i, text[i + 1] === "u" ? "`\\u` must be followed by four hex digits" : `a backslash can't come before ${char(i + 1)}`);
        }
        i = ESCAPE.lastIndex;
      } else i++;
    }
  };
  const key = () => {
    space();
    if (i >= text.length) throw end();
    if (text[i] !== '"') throw not("a key in double quotes");
    string();
    if (!next(":")) throw not("`:` after the key");
  };
  const closers: string[] = [];
  const scan = () => {
    for (;;) {
      space();
      if (i >= text.length) throw end();
      const c = text[i]!;
      if (c === "{" || c === "[") {
        const close = c === "{" ? "}" : "]";
        opens(c === "{" ? "object" : "list");
        i++;
        if (!next(close)) {
          closers.push(close);
          if (close === "}") key();
          continue;
        }
      } else if (c === '"') string();
      else {
        const word = /[^ \t\n\r{}[\],:"]*/y;
        word.lastIndex = i;
        const found = word.exec(text)![0];
        if (!found) throw not("a value");
        if (i + found.length === text.length && CUT_LITERAL.test(found)) {
          opens("value");
          throw end();
        }
        if (!LITERAL.test(found)) throw new NotJson(i, `${quote(Array.from(found).slice(0, 40).join(""))} is not a JSON value`);
        i += found.length;
      }
      for (;;) {
        const close = closers.at(-1);
        if (close === undefined) return;
        if (next(",")) {
          if (close === "}") key();
          break;
        }
        if (!next(close)) throw not(`\`,\` or \`${close}\``);
        closers.pop();
      }
    }
  };
  try {
    scan();
    space();
    if (i < text.length) throw not("the end of the text");
    return "";
  } catch (e) {
    if (!(e instanceof NotJson)) throw e;
    return `: ${e.at === null ? "" : `${where(text, e.at)}: `}${e.problem}`;
  }
}

/** Line and column from 1, the column counted in characters, not UTF-16 units. */
function where(text: string, at: number): string {
  const before = text.slice(0, at).split("\n");
  return `line ${before.length}, column ${Array.from(before.at(-1)!).length + 1}`;
}

export function readJson<T>(text: string, shape: Shape<T>, what: string, fix?: string): T {
  const refuse = (message: string) => new Fail(fix ? `${message} ${fix}` : message);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    if (e instanceof SyntaxError) throw refuse(`${what} isn't JSON${notJson(text)}.`);
    throw e;
  }
  try {
    return shape(value, "");
  } catch (e) {
    if (!(e instanceof ShapeError)) throw e;
    throw refuse(e.at ? `${what}: ${e.message}.` : `${what} ${e.message}.`);
  }
}

/** Throws on NaN or Infinity, which JSON.stringify would write as null. Writes DEL and the C1 controls as `\u` escapes, as JSON.stringify does the C0 ones, so no control character reaches a terminal raw. */
export function jsonText(value: Json): string {
  const finite = (key: string, v: unknown) => {
    if (typeof v === "number" && !Number.isFinite(v)) throw new Error(`can't write ${v} as JSON, at key ${JSON.stringify(key)}`);
    return v;
  };
  return JSON.stringify(value, finite, 2).replace(/[\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`) + "\n";
}
