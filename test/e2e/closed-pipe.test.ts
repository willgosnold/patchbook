import { expect, test } from "bun:test";
import { CMD, Case, TIMEOUT, sh } from "../helpers";

// Runs patchbook with one of its streams piped into a reader that has already exited, as `patchbook config | head -1`
// does once head has its line. Prints patchbook's own exit code, then the stream that stayed open.
const closedPipe = (t: Case, args: string[], closed: "stdout" | "stderr") => {
  const redirect = closed === "stdout" ? "" : "2>&1 >/dev/null";
  return sh(["bash", "-c", `"$@" ${redirect} | true; echo "exit \${PIPESTATUS[0]}"`, "_", ...CMD, ...args], { cwd: t.tmp, env: t.env });
};

test("a reader that closes stdout early ends patchbook quietly with the command's exit code", () => {
  const t = new Case();
  try {
    const r = closedPipe(t, ["config"], "stdout");
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe("exit 0\n");
  } finally {
    t.cleanup();
  }
}, TIMEOUT);

test("a reader that closes stderr early keeps the command's exit code", () => {
  const t = new Case();
  try {
    const r = closedPipe(t, ["config", "--bogus"], "stderr");
    expect(r.stdout).toBe("exit 2\n");
  } finally {
    t.cleanup();
  }
}, TIMEOUT);
