import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BackupContext } from "@openlifeboat/connector-sdk";
import { githubConnector } from "./index.js";

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };

function mockGitHub(reply: (path: string) => Reply) {
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const path = url.replace("https://api.github.com", "");
    paths.push(path);
    const { status = 200, body = {}, headers } = reply(path);
    return new Response(JSON.stringify(body), { status, headers });
  });
  return paths;
}

function context(resourceScope: Record<string, unknown> = {}) {
  const written = new Map<string, string>();
  const raw = new Map<string, Buffer>();
  const ctx: BackupContext = {
    jobId: "j1",
    resourceScope,
    reportProgress: async () => {},
    writeArtifact: async (a) => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of Buffer.isBuffer(a.data) ? [a.data] : a.data) chunks.push(chunk);
      raw.set(a.relativePath, Buffer.concat(chunks));
      written.set(a.relativePath, String(raw.get(a.relativePath)));
      return { storageKey: a.relativePath, sizeBytes: 1, checksum: "x" };
    },
  };
  return { ctx, written, raw };
}

const readme = { name: "README.md", encoding: "base64", content: Buffer.from("# Hi").toString("base64") };

describe("github connector", () => {
  // Local repositories stand in for github.com.
  const remote = mkdtempSync(join(tmpdir(), "olb-remote-"));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString();
  beforeAll(() => {
    process.env.OPENLIFEBOAT_GITHUB_GIT_URL = remote;
    for (const name of ["one", "empty"]) {
      const repo = join(remote, "a", `${name}.git`);
      mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q", "-b", "trunk");
    }
    const repo = join(remote, "a", "one.git");
    for (const text of ["first", "second"]) {
      writeFileSync(join(repo, "file.txt"), text);
      git(repo, "add", ".");
      git(repo, "commit", "-qm", text);
    }
    git(repo, "tag", "v1");
    git(repo, "branch", "feature", "HEAD~1");
  });
  afterAll(() => {
    delete process.env.OPENLIFEBOAT_GITHUB_GIT_URL;
    rmSync(remote, { recursive: true, force: true });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("does not infer restore from backup", () => {
    for (const cap of githubConnector.getCapabilities()) {
      expect(cap.backup).toBe(true);
      expect(cap.restore).toBe(false);
    }
  });

  it("backs up metadata and README, with the policy scope winning over config", async () => {
    mockGitHub((path) => ({ body: path.endsWith("/readme") ? readme : { full_name: "a/one", default_branch: "trunk" } }));
    const { ctx, written } = context({ repos: ["a/one"] });
    const result = await githubConnector.backup({ repos: ["a/other"] }, "t", ctx);
    expect([...written.keys()]).toEqual(["a__one/repository.json", "a__one/repository.bundle", "a__one/refs.json", "a__one/README.snapshot"]);
    expect(written.get("a__one/README.snapshot")).toBe("# Hi");
    expect(result).toMatchObject({ completionStatus: "complete", failed: [] });
    expect(result.resources.map((r) => r.artifactPath)).toEqual([...written.keys()].filter((k) => !k.endsWith("refs.json")));
  });

  it("captures full history that a plain git clone can restore", async () => {
    mockGitHub((path) => (path.endsWith("/readme") ? { status: 404 } : { body: { default_branch: "trunk" } }));
    const { ctx, raw } = context({ repos: ["a/one"] });
    await githubConnector.backup({}, "t", ctx);
    writeFileSync(join(remote, "x.bundle"), raw.get("a__one/repository.bundle")!);
    git(remote, "clone", "-q", "x.bundle", "clone");
    const clone = join(remote, "clone");
    expect(git(clone, "log", "--format=%s").trim().split("\n")).toEqual(["second", "first"]);
    expect(git(clone, "branch", "--show-current").trim()).toBe("trunk");
    expect(git(clone, "branch", "-r")).toContain("origin/feature");
    expect(git(clone, "tag").trim()).toBe("v1");
  });

  it("drills a backup, and fails the drill for damaged or incomplete code", async () => {
    mockGitHub((path) => (path.endsWith("/readme") ? { status: 404 } : { body: { default_branch: "trunk" } }));
    const { ctx, raw } = context({ repos: ["a/one"] });
    const { resources } = await githubConnector.backup({}, "t", ctx);
    const drill = () =>
      githubConnector.drill!({
        drillId: "d", resources, readArtifact: async (p) => raw.get(p)!, openArtifact: async function* (p) { yield raw.get(p)!; },
      });
    expect(await drill()).toEqual([{ name: "a/one (code)", ok: true, detail: "3 of 3 branches and tags, 2 commits" }]);

    const refs = JSON.parse(raw.get("a__one/refs.json")!.toString());
    raw.set("a__one/refs.json", Buffer.from(JSON.stringify({ ...refs, "refs/heads/lost": "0".repeat(40) })));
    expect((await drill())[0]!.ok).toBe(false);
    raw.set("a__one/refs.json", Buffer.from(JSON.stringify(refs)));
    raw.set("a__one/repository.bundle", raw.get("a__one/repository.bundle")!.subarray(0, -40));
    expect((await drill())[0]!.ok).toBe(false);
  });

  it("skips empty repositories, and reports code it cannot fetch as partial", async () => {
    mockGitHub((path) => (path.endsWith("/readme") ? { status: 404 } : { body: { default_branch: "trunk" } }));
    const result = await githubConnector.backup({ repos: ["a/empty", "a/missing"] }, "sekret", context().ctx);
    expect(result).toMatchObject({ completionStatus: "partial", skipped: [{ id: "a/empty#code" }], failed: [{ id: "a/missing#code" }] });
    expect(JSON.stringify(result)).not.toContain("sekret");
  });

  it("lists every page of repositories", async () => {
    const repo = (n: number) => ({ full_name: `a/r${n}`, private: false });
    const paths = mockGitHub((path) => ({
      body: path.endsWith("page=1") ? Array.from({ length: 100 }, (_, i) => repo(i)) : [repo(100)],
    }));
    expect(await githubConnector.enumerateResources({}, "t", {})).toHaveLength(101);
    expect(paths).toHaveLength(2);
  });

  it("reports an unreadable repository as a partial backup", async () => {
    mockGitHub((path) => (path.startsWith("/repos/a/gone") ? { status: 404 } : { body: path.endsWith("/readme") ? readme : {} }));
    const result = await githubConnector.backup({ repos: ["a/one", "a/gone"] }, "t", context().ctx);
    expect(result.completionStatus).toBe("partial");
    expect(result.failed).toMatchObject([{ id: "a/gone" }]);
    expect(result.resources.map((r) => r.id)).toEqual(["a/one", "a/one#code", "a/one#readme"]);
  });

  it("classifies provider errors", async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 60);
    const cases: Array<[Reply, object]> = [
      [{ status: 401 }, { errorClass: "auth" }],
      [{ status: 403, headers: { "x-ratelimit-remaining": "42" } }, { errorClass: "permission" }],
      [{ status: 429, headers: { "retry-after": "7" } }, { errorClass: "rate_limit", retryAfterMs: 7000 }],
      [{ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } }, { errorClass: "rate_limit" }],
      [{ status: 502 }, { errorClass: "transient" }],
    ];
    for (const [reply, expected] of cases) {
      mockGitHub(() => reply);
      await expect(githubConnector.enumerateResources({}, "t", {})).rejects.toMatchObject(expected);
    }
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("fetch failed")));
    await expect(githubConnector.enumerateResources({}, "t", {})).rejects.toMatchObject({ errorClass: "transient" });
  });

  it("rejects repository names that could change the request path", async () => {
    await expect(githubConnector.enumerateResources({ repos: ["a/b/../../user"] }, "t", {})).rejects.toMatchObject({ errorClass: "validation" });
    expect(await githubConnector.validateConnection({ repos: "a/b" }, "t")).toMatchObject({ ok: false });
  });
});
