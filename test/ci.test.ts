import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { SOURCE_ONLY } from "./helpers.ts";

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

test("CI runs the source-only describes from source, by the phrase sourceOnlyDescribe puts in their title", () => {
  const patterns = [...read("../.github/workflows/ci.yml").matchAll(/--test-name-pattern "([^"]*)"/g)].map((m) => m[1]);
  expect(patterns, "ci.yml must select by SOURCE_ONLY from test/helpers.ts. Change both together.").toEqual([SOURCE_ONLY]);
});

test("every describe or test that skips under PATCHBOOK_CMD goes through sourceOnlyDescribe", () => {
  const files = readdirSync(new URL(".", import.meta.url), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && f !== "helpers.ts");
  const bypassing = files.filter((f) => /\.(skipIf|if)\([^)]*PATCHBOOK_CMD/.test(read(f)));
  expect(bypassing, "CI never runs these from source. Wrap the describe in sourceOnlyDescribe from test/helpers.ts.").toEqual([]);
});
