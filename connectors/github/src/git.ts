import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectorError } from "@openlifeboat/connector-sdk";

/** A bundle is held in memory while it is stored, so its size needs a limit. */
export const MAX_BUNDLE_BYTES = 1024 ** 3;

export type Refs = Record<string, string>;

function classify(stderr: string, token?: string): ConnectorError {
  let text = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400) || "git failed";
  if (token) text = text.replaceAll(token, "[REDACTED]");
  if (/authentication failed|could not read username|error: 40[13]|repository .*not found/i.test(stderr)) {
    return new ConnectorError(text, "permission");
  }
  if (/could not resolve host|timed out|connection|early eof|error: (429|5\d\d)|rpc failed/i.test(stderr)) {
    return new ConnectorError(text, "transient");
  }
  return new ConnectorError(text, "fatal");
}

/** Runs git without the user's or system's configuration, and without any prompt. */
function git(args: string[], options: { cwd: string; token?: string; signal?: AbortSignal }): Promise<string> {
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: options.cwd,
    LC_ALL: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  if (options.token) {
    // Passed through the environment: command-line arguments are visible to every local user.
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraHeader";
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${options.token}`).toString("base64")}`;
  }
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd: options.cwd, env, signal: options.signal, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString("utf8")).slice(-20_000)));
    child.on("error", (error: NodeJS.ErrnoException) =>
      reject(new ConnectorError(error.code === "ENOENT" ? "git is not installed on this host" : error.message, "unsupported")),
    );
    child.on("close", (code) => (code === 0 ? resolve(stdout) : reject(classify(stderr, options.token))));
  });
}

async function inTempFolder<T>(run: (folder: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), "olb-git-"));
  try {
    return await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function readRefs(repo: string): Promise<Refs> {
  const out = await git(["for-each-ref", "--format=%(refname) %(objectname)"], { cwd: repo });
  return Object.fromEntries(out.split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]));
}

/** Packs every branch and tag, with full history, into one file. Returns null for an empty repository. */
export async function bundleRepository(
  url: string,
  defaultBranch: string | undefined,
  token?: string,
  signal?: AbortSignal,
): Promise<{ bundle: Buffer; refs: Refs } | null> {
  return inTempFolder(async (folder) => {
    const repo = join(folder, "repo.git");
    await git(["init", "--quiet", "--bare", repo], { cwd: folder, signal });
    await git(["fetch", "--quiet", "--no-auto-gc", "--", url, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"], {
      cwd: repo,
      token,
      signal,
    });
    const refs = await readRefs(repo);
    if (!Object.keys(refs).length) return null;
    // With HEAD in the bundle, a plain `git clone` of it checks out the default branch.
    const head = `refs/heads/${defaultBranch}`;
    if (refs[head]) await git(["symbolic-ref", "HEAD", head], { cwd: repo });
    const file = join(folder, "repository.bundle");
    await git(["bundle", "create", "--quiet", file, "--all", ...(refs[head] ? ["HEAD"] : [])], { cwd: repo, signal });
    if ((await stat(file)).size > MAX_BUNDLE_BYTES) {
      throw new ConnectorError("The repository is larger than the 1 GiB limit", "validation");
    }
    return { bundle: await readFile(file), refs };
  });
}

/** Restores a bundle into an empty repository, checks every object, and compares all branches and tags. */
export async function testBundle(bundle: Buffer, expected: Refs): Promise<{ ok: boolean; detail: string }> {
  return inTempFolder(async (folder) => {
    const file = join(folder, "repository.bundle");
    await writeFile(file, bundle);
    const repo = join(folder, "restored.git");
    await git(["init", "--quiet", "--bare", repo], { cwd: folder });
    try {
      await git(["fetch", "--quiet", "--no-auto-gc", "--", file, "+refs/*:refs/*"], { cwd: repo });
      await git(["fsck", "--full", "--no-dangling"], { cwd: repo });
    } catch (error) {
      if (error instanceof ConnectorError && error.errorClass === "unsupported") throw error;
      return { ok: false, detail: error instanceof Error ? error.message : "The bundle could not be read" };
    }
    const actual = await readRefs(repo);
    const names = Object.keys(expected);
    const matching = names.filter((name) => actual[name] === expected[name]).length;
    const commits = (await git(["rev-list", "--all", "--count"], { cwd: repo })).trim();
    return {
      ok: names.length > 0 && matching === names.length && Object.keys(actual).length === names.length,
      detail: `${matching} of ${names.length} branches and tags, ${commits} commits`,
    };
  });
}
