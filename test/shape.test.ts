import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { Fail } from "../src/lib/fail.ts";
import {
  boolean, count, jsonText, list, named, nullable, object, oid, readJson, type Shape, string, table, versioned,
} from "../src/lib/shape.ts";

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

describe("jsonText", () => {
  test("indents by two, keeps non-ASCII as UTF-8 and ends with a newline", () => {
    expect(jsonText({ s: "café 😀", n: [1, 0.9], z: null })).toBe('{\n  "s": "café 😀",\n  "n": [\n    1,\n    0.9\n  ],\n  "z": null\n}\n');
  });

  test("writes every control character as a \\u escape", () => {
    expect(jsonText({ s: "a\u0007b\u007fc\u009bd\u00a0e" })).toBe('{\n  "s": "a\\u0007b\\u007fc\\u009bd\u00a0e"\n}\n');
  });

  test("refuses a number that isn't finite, naming its key", () => {
    expect(() => jsonText({ n: NaN })).toThrow('"n"');
    expect(() => jsonText({ rows: [1, Infinity] })).toThrow("Infinity");
  });
});

describe("readJson", () => {
  const Doc = object({ name: string, tags: list(string), on: boolean });

  test("reads an object into a new one with the shape's keys in the shape's order", () => {
    const read = readJson('{"on": true, "extra": 1, "tags": ["x"], "name": "n"}', Doc, "f.json");
    expect(read).toEqual({ name: "n", tags: ["x"], on: true });
    expect(Object.keys(read)).toEqual(["name", "tags", "on"]);
  });

  test("refuses text that isn't JSON, naming the file", () => {
    expect(refusal(() => readJson("<<<<<<< HEAD", Doc, "f.json"))).toBe('f.json isn\'t JSON: line 1, column 1: "<<<<<<<" is not a JSON value.');
  });

  test("refuses NaN and Infinity as tokens", () => {
    expect(refusal(() => readJson('{"n": NaN}', Doc, "f.json"))).toBe('f.json isn\'t JSON: line 1, column 7: "NaN" is not a JSON value.');
    expect(refusal(() => readJson('{"n": Infinity}', Doc, "f.json"))).toBe('f.json isn\'t JSON: line 1, column 7: "Infinity" is not a JSON value.');
  });

  const notJson: [string, string, string][] = [
    ["a trailing comma", '{\n  "a": 1,\n}', 'line 3, column 1: expected a key in double quotes, not "}"'],
    ["a key in single quotes", "{'a': 1}", 'line 1, column 2: expected a key in double quotes, not "\'"'],
    ["a key with no colon", '{"a" 1}', 'line 1, column 6: expected `:` after the key, not "1"'],
    ["a missing comma in an object", '{"a": 1\n "b": 2}', 'line 2, column 2: expected `,` or `}`, not "\\""'],
    ["a missing comma in a list", "[1 2]", 'line 1, column 4: expected `,` or `]`, not "2"'],
    ["an empty slot in a list", "[1,]", 'line 1, column 4: expected a value, not "]"'],
    ["a number with a leading zero", '{"a": 01}', 'line 1, column 7: "01" is not a JSON value'],
    ["a raw tab in a string", '{"a": "x\ty"}', 'line 1, column 9: "\\t" can\'t be in a string without an escape'],
    ["an escape JSON lacks", '{"a": "\\x"}', 'line 1, column 8: a backslash can\'t come before "x"'],
    ["a second value", '{"a": 1} {"b": 2}', 'line 1, column 10: expected the end of the text, not "{"'],
    ["a column after wide characters", '{"é😀": NaN}', 'line 1, column 8: "NaN" is not a JSON value'],
    ["no text", " \n", "it's empty"],
    ["an object cut short", '{"a": 1,\n "b": "ha', "the object that opens at line 1, column 1 never closes, so it may be cut short"],
    ["a list cut short", "\n  [1, tr", "the list that opens at line 2, column 3 never closes, so it may be cut short"],
    ["a number with a leading zero in a list cut short", "[01", 'line 1, column 2: "01" is not a JSON value'],
    ["a short bad number", "-01", 'line 1, column 1: "-01" is not a JSON value'],
    ["a word cut short", "tru", "the value that starts at line 1, column 1 stops partway, so it may be cut short"],
    ["a short \\u escape", '"ab\\u12zz"', "line 1, column 4: `\\u` must be followed by four hex digits"],
    ["a backslash before an emoji", '"\\😀"', 'line 1, column 2: a backslash can\'t come before "😀"'],
    ["deep nesting", `${"[".repeat(100_000)}x`, 'line 1, column 100001: "x" is not a JSON value'],
    ["a string cut short in an escape", '"a\\u00', "the string that opens at line 1, column 1 never closes, so it may be cut short"],
  ];
  for (const [what, text, says] of notJson) {
    test(`says where text with ${what} stops being JSON`, () => {
      expect(refusal(() => readJson(text, table, "f.json"))).toBe(`f.json isn't JSON: ${says}.`);
    });
  }

  test("names the path of a value of the wrong type, and what it is", () => {
    expect(refusal(() => readJson('{"name": 7, "tags": [], "on": true}', Doc, "f.json"))).toBe("f.json: name must be a string, not 7.");
    expect(refusal(() => readJson('{"name": "n", "tags": ["a", null], "on": true}', Doc, "f.json"))).toBe("f.json: tags[1] must be a string, not null.");
    expect(refusal(() => readJson('{"name": "n", "tags": {}, "on": true}', Doc, "f.json"))).toBe("f.json: tags must be a list, not an object.");
    expect(refusal(() => readJson('{"name": [], "tags": [], "on": 1}', Doc, "f.json"))).toBe("f.json: name must be a string, not a list.");
  });

  test("refuses a document that isn't an object with an empty path", () => {
    expect(refusal(() => readJson("[]", Doc, "f.json"))).toBe("f.json must be an object, not a list.");
  });

  test("names a missing field", () => {
    expect(refusal(() => readJson('{"name": "n", "tags": []}', Doc, "f.json"))).toBe("f.json: on is missing.");
  });

  test("puts the fix after the refusal", () => {
    expect(refusal(() => readJson("[]", Doc, "f.json", "Delete it."))).toBe("f.json must be an object, not a list. Delete it.");
  });

  test("takes __proto__ in a file as an ordinary key", () => {
    const One = object({ name: string });
    expect(refusal(() => readJson('{"__proto__": 1}', One, "f.json"))).toBe("f.json: name is missing.");
    expect(readJson('{"__proto__": 1, "name": "n"}', One, "f.json")).toEqual({ name: "n" });
    expect(Object.getPrototypeOf(readJson('{"__proto__": {"name": "x"}, "name": "n"}', One, "f.json"))).toBe(Object.prototype);
  });
});

describe("count", () => {
  const Doc = object({ n: count });

  test("reads a whole number from 0", () => {
    expect(readJson('{"n": 0}', Doc, "f.json")).toEqual({ n: 0 });
    expect(readJson('{"n": 3}', Doc, "f.json")).toEqual({ n: 3 });
  });

  test("refuses the Infinity that 1e400 reads as", () => {
    expect(refusal(() => readJson('{"n": 1e400}', Doc, "f.json"))).toBe("f.json: n must be a whole number from 0, not Infinity.");
  });

  test("refuses a fraction, a negative and a string", () => {
    expect(refusal(() => readJson('{"n": 1.5}', Doc, "f.json"))).toBe("f.json: n must be a whole number from 0, not 1.5.");
    expect(refusal(() => readJson('{"n": -1}', Doc, "f.json"))).toBe("f.json: n must be a whole number from 0, not -1.");
    expect(refusal(() => readJson('{"n": "1"}', Doc, "f.json"))).toBe('f.json: n must be a whole number from 0, not "1".');
  });
});

describe("oid", () => {
  const Doc = object({ id: oid });

  test("reads 40 or 64 lowercase hex digits", () => {
    expect(readJson(`{"id": "${ID}"}`, Doc, "f.json")).toEqual({ id: ID });
    expect(readJson(`{"id": "${"c".repeat(64)}"}`, Doc, "f.json")).toEqual({ id: "c".repeat(64) });
  });

  test("refuses anything else", () => {
    expect(refusal(() => readJson('{"id": "abc"}', Doc, "f.json"))).toStartWith('f.json: id must be a full object id');
    expect(refusal(() => readJson(`{"id": "${"A".repeat(40)}"}`, Doc, "f.json"))).toStartWith("f.json: id must be a full object id");
    expect(refusal(() => readJson('{"id": 7}', Doc, "f.json"))).toContain(", not 7.");
  });
});

describe("nullable", () => {
  test("reads null or the shape", () => {
    const Doc = object({ from: nullable(oid) });
    expect(readJson('{"from": null}', Doc, "f.json")).toEqual({ from: null });
    expect(readJson(`{"from": "${ID}"}`, Doc, "f.json")).toEqual({ from: ID });
    expect(refusal(() => readJson('{"from": "x"}', Doc, "f.json"))).toStartWith("f.json: from must be");
  });
});

describe("named", () => {
  const Doc = object({ upstreams: named(object({ name: string })) });

  test("keeps the list's order", () => {
    expect(readJson('{"upstreams": [{"name": "b"}, {"name": "a"}]}', Doc, "f.json").upstreams.map((u) => u.name)).toEqual(["b", "a"]);
  });

  test("refuses a name twice, naming both places", () => {
    expect(refusal(() => readJson('{"upstreams": [{"name": "lib"}, {"name": "x"}, {"name": "lib"}]}', Doc, "f.json")))
      .toBe("f.json: upstreams[2] names lib, as upstreams[0] does.");
  });
});

describe("versioned", () => {
  const Doc: Shape<{ version: 2; n: number }> = versioned(2, { n: count });

  test("reads the version first, then the fields", () => {
    const read = readJson('{"n": 1, "version": 2}', Doc, "f.json");
    expect(read).toEqual({ version: 2, n: 1 });
    expect(Object.keys(read)).toEqual(["version", "n"]);
  });

  test("refuses a missing version before anything else", () => {
    expect(refusal(() => readJson('{"n": "x"}', Doc, "f.json"))).toBe("f.json has no version, so an older patchbook wrote it.");
  });

  test("refuses an older and a newer version before anything else", () => {
    expect(refusal(() => readJson('{"version": 1, "n": "x"}', Doc, "f.json"))).toBe("f.json is version 1, and this patchbook reads version 2.");
    expect(refusal(() => readJson('{"version": 3, "n": "x"}', Doc, "f.json")))
      .toBe("f.json is version 3, from a newer patchbook; this one reads version 2.");
  });

  test("refuses a version that isn't a whole number", () => {
    expect(refusal(() => readJson('{"version": "2", "n": 1}', Doc, "f.json"))).toBe('f.json: version must be a whole number, not "2".');
  });
});

describe("table", () => {
  test("reads an object as a record, and refuses anything else", () => {
    expect(readJson('{"a": 1, "_b": [true]}', table, "f.json")).toEqual({ a: 1, _b: [true] });
    expect(refusal(() => readJson("[1]", table, "f.json"))).toBe("f.json must be an object, not a list.");
  });
});

describe("a shape", () => {
  test("gives a new object in its own key order, which jsonText then writes", () => {
    const Doc = versioned(1, { a: string, b: string });
    expect(jsonText(Doc({ b: "2", a: "1", version: 1 }, ""))).toBe('{\n  "version": 1,\n  "a": "1",\n  "b": "2"\n}\n');
  });
});

test("only src/lib/shape.ts calls JSON.parse", () => {
  const sources = readdirSync(new URL("../src", import.meta.url), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  const parsing = sources.filter((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8").includes("JSON.parse("));
  expect(parsing).toEqual(["lib/shape.ts"]);
});
