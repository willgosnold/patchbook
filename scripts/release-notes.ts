// Prints the CHANGELOG.md section for a release, which the release workflow puts above
// GitHub's generated notes.
//   bun scripts/release-notes.ts <version> [--changelog CHANGELOG.md]
// A release version without a `## <version>` section fails, so a tag can't ship without notes.
// A pre-release (1.2.3-dev.1) prints its own section if it has one, and nothing otherwise.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

/** The text under `## <version>` up to the next `## ` heading, or undefined if there is none or it is empty. */
export function changelogSection(changelog: string, version: string): string | undefined {
  const lines = changelog.split(/\r?\n/);
  const out: string[] = [];
  let inSection = false;
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    else if (!inFence && line.startsWith("## ")) {
      if (inSection) break;
      inSection = line.slice(3).trim() === version;
      continue;
    }
    if (inSection) out.push(line);
  }
  const text = out.join("\n").trim();
  return text === "" ? undefined : text;
}

export const isPrerelease = (version: string) => version.includes("-");

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { changelog: { type: "string", default: "CHANGELOG.md" } },
  });
  const version = positionals[0];
  if (positionals.length !== 1 || !version) {
    console.error("usage: bun scripts/release-notes.ts <version> [--changelog CHANGELOG.md]");
    process.exit(2);
  }
  const section = changelogSection(readFileSync(values.changelog, "utf8"), version);
  if (section !== undefined) console.log(section);
  else if (!isPrerelease(version)) {
    console.error(`${values.changelog} has no "## ${version}" section with notes in it. Add one before tagging v${version}.`);
    process.exit(1);
  }
}
