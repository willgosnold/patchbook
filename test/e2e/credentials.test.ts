import { expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Case, Repo, TIMEOUT, sh } from "../helpers";
import { read, tree, setRemote, forkTest, repoState, fakeSsh, startingRepo } from "../e2e-fixtures.ts";

const CREDENTIAL_URLS: readonly (readonly [string, string, string, string])[] = [
  ["a password", "https://user:s3cretpw@host.invalid/team/up", "https://host.invalid/team/up", "s3cretpw"],
  ["a token as the user name", "https://s3cretpw@host.invalid/team/up", "https://host.invalid/team/up", "s3cretpw"],
  ["an ssh password", "ssh://git:s3cretpw@host.invalid/team/up", "ssh://git@host.invalid/team/up", "s3cretpw"],
  ["a token as the user name of a git+https URL", "git+https://s3cretpw@host.invalid/team/up", "git+https://host.invalid/team/up", "s3cretpw"],
  ["an ssh password with an encoded colon", "ssh://u%3ASEKRIT@127.0.0.1:1/team/up", "ssh://u@127.0.0.1:1/team/up", "SEKRIT"],
  ["an ssh password with a lower case encoded colon", "ssh://u%3aSEKRIT@127.0.0.1:1/team/up", "ssh://u@127.0.0.1:1/team/up", "SEKRIT"],
  ["a git+ssh password with an encoded colon", "git+ssh://u%3ASEKRIT@127.0.0.1:1/team/up", "git+ssh://u@127.0.0.1:1/team/up", "SEKRIT"],
  ["an ssh password with an encoded colon and an encoded at sign in the host", "ssh://u@127.0.0.1%3ASEKRIT%40x/team/up", "ssh://u@127.0.0.1%40x/team/up", "SEKRIT"],
  ...([["a no-break space", "\u00a0"], ["a space", " "], ["a tab", "\t"], ["a newline", "\n"]] as const).map(
    ([name, blank]) => [`a_password_with_${name}`, `https://user:SEKRITa${blank}SEKRITb@host.invalid/team/up`, "https://host.invalid/team/up", "SEKRIT"] as const,
  ),
];

const storeState = (t: Case): Record<string, string> | null => (existsSync(join(t.tmp, "store")) ? tree(join(t.tmp, "store")) : null);

const reachableAs = (t: Case, url: string, repo: Repo): void =>
  void Object.assign(t.env, {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.${repo.path}.insteadOf`, GIT_CONFIG_VALUE_0: url,
    GIT_CONFIG_KEY_1: "protocol.file.allow", GIT_CONFIG_VALUE_1: "always",
  });

const expectCredentialRefusal = ({ stdout, stderr }: { stdout: string; stderr: string }, shown: string, secret: string): void => {
  expect(stderr).toContain(`patchbook: ${shown} has credentials that patchbook would not keep.`);
  expect(stderr).toContain("Give git the password through a credential helper instead. See: git help credential");
  expect(stdout).not.toContain(secret);
  expect(stderr).not.toContain(secret);
};

for (const [how, url, shown, secret] of CREDENTIAL_URLS) {
  test(`clone refuses a URL with ${how} and creates nothing`, () => {
    const t = new Case();
    try {
      const up = new Repo(join(t.tmp, "upstream"));
      up.write("app.txt", "one\n");
      up.commit("start");
      reachableAs(t, url, up);
      const before = readdirSync(t.tmp).sort();
      const refused = t.pb(["clone", url, "fork"], { cwd: t.tmp, code: 1 });
      expectCredentialRefusal(refused, shown, secret);
      expect(readdirSync(t.tmp).sort()).toEqual(before);
      expect(storeState(t)).toBeNull();
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);

  for (const layout of ["fork", "folder"]) {
    test(`a ${layout} init refuses a URL with ${how} and writes nothing`, () => {
      const t = new Case();
      try {
        const { up, repo, output } = startingRepo(t, layout);
        reachableAs(t, url, up);
        const before = repoState(repo.path);
        const refused = t.pb(["init", "--upstream", url, ...output], { cwd: repo.path, code: 1 });
        expectCredentialRefusal(refused, shown, secret);
        expect(repoState(repo.path)).toEqual(before);
        expect(storeState(t)).toBeNull();
      } finally {
        t.cleanup();
      }
    }, TIMEOUT);
  }

  test(`track refuses a URL with ${how} and writes nothing`, () => {
    const t = new Case();
    try {
      const { up, repo } = startingRepo(t, "fork");
      t.pb(["init", "--upstream", up.path], { cwd: repo.path });
      repo.commit("start a patchbook");
      const extra = new Repo(join(t.tmp, "extra"));
      extra.write("lib.txt", "lib\n");
      extra.commit("start");
      reachableAs(t, url, extra);
      const before = repoState(repo.path);
      const store = storeState(t);
      const refused = t.pb(["track", "extra", url], { cwd: repo.path, code: 1 });
      expectCredentialRefusal(refused, shown, secret);
      expect(repoState(repo.path)).toEqual(before);
      expect(storeState(t)).toEqual(store);
    } finally {
      t.cleanup();
    }
  }, TIMEOUT);
}

test("init and track still take an ssh URL with only a user name", () => {
  const t = new Case();
  try {
    fakeSsh(t);
    const { up, repo } = startingRepo(t, "fork");
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("lib.txt", "lib\n");
    extra.commit("start");
    const given = `ssh://git@fake${up.path}`;
    t.pb(["init", "--upstream", given], { cwd: repo.path });
    expect(repo.read(".patchbook/config.toml")).toContain(`remote = "${given}"`);
    expect(sh(["git", "remote", "get-url", "upstream"], { cwd: repo.path }).stdout.trim()).toBe(given);
    repo.commit("start a patchbook");
    t.pb(["track", "extra", `ssh://git@fake${extra.path}`], { cwd: repo.path });
    expect(repo.read(".patchbook/config.toml")).toContain(`remote = "ssh://git@fake${extra.path}"`);
  } finally {
    delete process.env["GIT_SSH_COMMAND"];
    t.cleanup();
  }
}, TIMEOUT);

test("init and track still take an ssh URL whose user name has an encoded character and no colon", () => {
  const t = new Case();
  try {
    fakeSsh(t);
    const { up, repo } = startingRepo(t, "fork");
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("lib.txt", "lib\n");
    extra.commit("start");
    const given = `ssh://g%69t@fake${up.path}`;
    t.pb(["init", "--upstream", given], { cwd: repo.path });
    expect(repo.read(".patchbook/config.toml")).toContain(`remote = "${given}"`);
    repo.commit("start a patchbook");
    t.pb(["track", "extra", `ssh://g%69t@fake${extra.path}`], { cwd: repo.path });
    expect(repo.read(".patchbook/config.toml")).toContain(`remote = "ssh://g%69t@fake${extra.path}"`);
  } finally {
    delete process.env["GIT_SSH_COMMAND"];
    t.cleanup();
  }
}, TIMEOUT);

const unreachable = [
  ["a password", "https://user:s3cretpw@127.0.0.1:1/x.git"],
  ["a password with an encoded at sign", "https://user:p%40s3cretpw@127.0.0.1:1/x.git"],
  ["an ssh password with an encoded colon", "ssh://u%3As3cretpw@127.0.0.1:1/x.git"],
] as const;

for (const command of ["check", "status", "sync"]) {
  for (const [what, remote] of unreachable) {
    forkTest(`${command} does not print ${what} of an upstream remote it cannot reach`, (t) => {
      setRemote(join(t.fork.path, ".patchbook/config.toml"), remote);
      const out = t.pb([command], { cwd: t.fork.path, code: null });
      if (command !== "status") expect(out.stderr).toContain("127.0.0.1:1/x.git");
      expect(out.stderr + out.stdout).not.toContain("s3cretpw");
    });
  }
}

for (const command of ["check", "sync"]) {
  forkTest(`${command} does not print the password of a tracked upstream's remote it cannot reach`, (t) => {
    const extra = new Repo(join(t.tmp, "extra"));
    extra.write("lib.txt", "lib\n");
    extra.commit("start");
    t.pb(["track", "extra", extra.path], { cwd: t.fork.path });
    t.fork.commit("track");
    const config = join(t.fork.path, ".patchbook/config.toml");
    writeFileSync(config, read(config).replace(`remote = "${extra.path}"`, 'remote = "https://user:s3cretpw@127.0.0.1:1/x.git"'));
    const out = t.pb([command], { cwd: t.fork.path, code: null });
    expect(out.stderr).toContain("127.0.0.1:1/x.git");
    expect(out.stderr + out.stdout).not.toContain("s3cretpw");
  });
}

forkTest("status names an upstream with no name by its host, not the password in its remote", (t) => {
  const config = join(t.fork.path, ".patchbook/config.toml");
  writeFileSync(config, read(config).replace(/^name = .*\n/m, "").replace(/^remote = .*$/m, 'remote = "https://user:s3cretpw@127.0.0.1:1"'));
  const out = t.pb(["status"], { cwd: t.fork.path, code: 1 });
  expect(out.stderr).toContain("upstream 127.0.0.1:1 has no pin yet");
  expect(out.stderr + out.stdout).not.toContain("s3cretpw");
});

// URLs that hold a password where git reads no user info: a malformed URL, or text in an ssh host, port or path.
// [what, the URL given the upstream's path, text that must not appear anywhere]
const MISPLACED_PASSWORDS: readonly (readonly [string, (path: string) => string, readonly string[]])[] = [
  ["one slash after the scheme", () => "https:/u:SEKRIT@127.0.0.1/x", ["SEKRIT"]],
  ["an scp-style URL", () => "u:SEKRIT@127.0.0.1:x", ["SEKRIT"]],
  ["an ssh: prefix with no slashes", () => "ssh:u:SEKRIT@127.0.0.1:x", ["SEKRIT"]],
  ["a slash in the password", () => "http://u:SEKa/SEKb@127.0.0.1:1/x", ["SEKa", "SEKb"]],
  ["a scheme that starts with a digit", () => "1http://u:SEKRIT@127.0.0.1:1/x", ["SEKRIT"]],
  ["a scheme that starts with an underscore", () => "_http://u:SEKRIT@127.0.0.1:1/x", ["SEKRIT"]],
  ["a doubled colon after the scheme", () => "https:://u:SEKRIT@127.0.0.1:1/x", ["SEKRIT"]],
  ["three slashes after the scheme", () => "http:///u:SEKRIT@127.0.0.1:1/x", ["SEKRIT"]],
  ["an at sign after a question mark and no path", () => "http://127.0.0.1:1?u=SEKRIT@b", ["SEKRIT", "http://b "]],
  ["text in the port of an ssh URL", (p) => `ssh://u@fake:SEKRIT${p}`, ["SEKRIT"]],
  ["text in the port of an ssh URL with no user", (p) => `ssh://fake:SEKRIT${p}`, ["SEKRIT"]],
  ["an encoded colon in the host of an ssh URL", (p) => `ssh://u@fake%3ASEKRIT${p}`, ["SEKRIT"]],
  ["an encoded colon in the host of an ssh URL with no user", (p) => `ssh://fake%3ASEKRIT${p}`, ["SEKRIT"]],
  ["an encoded slash before the encoded colon of an ssh login", (p) => `ssh://u%2Fx%3ASEKRIT@fake${p}`, ["SEKRIT"]],
  ["an encoded slash after the encoded colon of an ssh login", (p) => `ssh://u%3ASEKRIT%2Fx@fake${p}`, ["SEKRIT"]],
];

const anyLogin = (t: Case): void => {
  fakeSsh(t);
  t.env["GIT_SSH_VARIANT"] = "ssh";
};

const expectHidden = ({ stdout, stderr }: { stdout: string; stderr: string }, hidden: readonly string[]): void => {
  expect(stderr).toContain("has credentials that patchbook would not keep.");
  for (const text of hidden) expect(stdout + stderr).not.toContain(text);
};

for (const [how, url, hidden] of MISPLACED_PASSWORDS) {
  test(`clone refuses a URL with ${how}, prints no password and creates nothing`, () => {
    const t = new Case();
    try {
      anyLogin(t);
      const up = new Repo(join(t.tmp, "upstream"));
      up.write("app.txt", "one\n");
      up.commit("start");
      const before = readdirSync(t.tmp).sort();
      expectHidden(t.pb(["clone", url(up.path), "fork"], { cwd: t.tmp, code: 1 }), hidden);
      expect(readdirSync(t.tmp).sort()).toEqual(before);
      expect(storeState(t)).toBeNull();
    } finally {
      delete process.env["GIT_SSH_COMMAND"];
      t.cleanup();
    }
  }, TIMEOUT);

  for (const layout of ["fork", "folder"]) {
    test(`a ${layout} init refuses a URL with ${how}, prints no password and writes nothing`, () => {
      const t = new Case();
      try {
        anyLogin(t);
        const { up, repo, output } = startingRepo(t, layout);
        const before = repoState(repo.path);
        expectHidden(t.pb(["init", "--upstream", url(up.path), ...output], { cwd: repo.path, code: 1 }), hidden);
        expect(repoState(repo.path)).toEqual(before);
        expect(storeState(t)).toBeNull();
      } finally {
        delete process.env["GIT_SSH_COMMAND"];
        t.cleanup();
      }
    }, TIMEOUT);
  }

  test(`track refuses a URL with ${how}, prints no password and writes nothing`, () => {
    const t = new Case();
    try {
      anyLogin(t);
      const { up, repo } = startingRepo(t, "fork");
      t.pb(["init", "--upstream", up.path], { cwd: repo.path });
      repo.commit("start a patchbook");
      const extra = new Repo(join(t.tmp, "extra"));
      extra.write("lib.txt", "lib\n");
      extra.commit("start");
      const before = repoState(repo.path);
      const store = storeState(t);
      expectHidden(t.pb(["track", "extra", url(extra.path)], { cwd: repo.path, code: 1 }), hidden);
      expect(repoState(repo.path)).toEqual(before);
      expect(storeState(t)).toEqual(store);
    } finally {
      delete process.env["GIT_SSH_COMMAND"];
      t.cleanup();
    }
  }, TIMEOUT);
}

test("a URL that starts with a dash is refused as an option without printing its password", () => {
  const t = new Case();
  try {
    const { repo } = startingRepo(t, "fork");
    for (const [args, cwd] of [[["clone", "-https://u:SEKRIT@127.0.0.1:1/x"], t.tmp], [["init", "--upstream", "-https://u:SEKRIT@127.0.0.1:1/x"], repo.path]] as const) {
      const { stdout, stderr } = t.pb([...args], { cwd, code: 2 });
      expect(stderr).toContain("-https:");
      expect(stdout + stderr).not.toContain("SEKRIT");
    }
  } finally {
    t.cleanup();
  }
}, TIMEOUT);

test("clone still takes a web URL, an scp-style URL, an ssh URL with a port, a local path and a file URL", () => {
  const t = new Case();
  try {
    anyLogin(t);
    const up = new Repo(join(t.tmp, "upstream"));
    up.write("app.txt", "one\n");
    up.commit("start");
    reachableAs(t, "https://host.invalid/team/up", up);
    const urls = ["https://host.invalid/team/up", `git@fake:${up.path}`, `ssh://git@fake:2222${up.path}`, up.path, `file://${up.path}`];
    urls.forEach((url, i) => {
      t.pb(["clone", url, `fork${i}`], { cwd: t.tmp });
      expect(read(join(t.tmp, `fork${i}`, ".patchbook/config.toml"))).toContain(`remote = "${url}"`);
    });
  } finally {
    delete process.env["GIT_SSH_COMMAND"];
    t.cleanup();
  }
}, TIMEOUT);
