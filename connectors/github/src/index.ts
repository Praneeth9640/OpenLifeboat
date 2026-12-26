import { bundleRepository, testBundle, type Refs } from "./git.js";
import {
  ConnectorError,
  registerConnector,
  type BackupResult,
  type Connector,
  type DrillCheck,
  type ResourceIssue,
  type ResourceRef,
} from "@openlifeboat/connector-sdk";

type GitHubRepo = { full_name: string; private: boolean };

const API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 30_000;
const PAGE_SIZE = 100;

function retryAfterMs(headers: Headers): number | undefined {
  const retryAfter = Number(headers.get("retry-after"));
  if (retryAfter > 0) return retryAfter * 1000;
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (headers.get("x-ratelimit-remaining") === "0" && reset > 0) return Math.max(reset * 1000 - Date.now(), 1000);
  return undefined;
}

/** Returns the response for success and 404; every other status becomes a classified error. */
async function ghFetch(path: string, token: string, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "OpenLifeboat",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    throw new ConnectorError("GitHub could not be reached", "transient");
  }
  if (res.ok || res.status === 404) return res;
  if (res.status === 401) throw new ConnectorError("GitHub rejected the token", "auth");
  // GitHub uses 403 for both missing permission and rate limits; only the latter carries these headers.
  const wait = retryAfterMs(res.headers);
  if (res.status === 429 || (res.status === 403 && wait !== undefined)) {
    throw new ConnectorError("GitHub rate limit reached", "rate_limit", wait);
  }
  if (res.status === 403) throw new ConnectorError("The GitHub token lacks permission for this request", "permission");
  if (res.status >= 500) throw new ConnectorError(`GitHub returned status ${res.status}`, "transient");
  throw new ConnectorError(`GitHub returned status ${res.status}`, "validation");
}

/** The policy scope wins over the integration config; neither set means every accessible repository. */
function selectedRepos(config: Record<string, unknown>, scope: Record<string, unknown>): string[] {
  const selected = scope.repos ?? config.repos ?? [];
  if (!Array.isArray(selected) || selected.some((r) => typeof r !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(r))) {
    throw new ConnectorError("repos must be a list of owner/name strings", "validation");
  }
  return [...new Set(selected as string[])];
}

async function listRepos(
  config: Record<string, unknown>,
  token: string,
  scope: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ResourceRef[]> {
  const selected = selectedRepos(config, scope);
  if (selected.length) return selected.map((name) => ({ type: "repository", id: name, name }));
  const repos = new Map<string, ResourceRef>();
  for (let page = 1; ; page += 1) {
    const res = await ghFetch(`/user/repos?per_page=${PAGE_SIZE}&sort=full_name&page=${page}`, token, signal);
    if (!res.ok) throw new ConnectorError("GitHub could not list repositories", "transient");
    const batch = (await res.json()) as GitHubRepo[];
    for (const r of batch) {
      repos.set(r.full_name, { type: "repository", id: r.full_name, name: r.full_name, metadata: { private: r.private } });
    }
    if (batch.length < PAGE_SIZE) return [...repos.values()];
  }
}

export const githubConnector: Connector = {
  id: "github",
  version: "0.4.0",
  displayName: "GitHub",
  configSchema: {
    fields: [
      {
        name: "repos",
        type: "json",
        required: false,
        description: "Optional list of owner/name repositories to include",
      },
      { name: "token", type: "secret", required: true, description: "GitHub token with read access to the repositories" },
    ],
  },
  getCapabilities() {
    return [
      {
        resourceType: "repository",
        backup: true,
        export: true,
        verify: true,
        restore: false,
        limitations: [
          "Metadata from the GitHub API, such as description, topics and settings visible to the token",
          "Issues, pull requests, wikis, releases, Actions and organization settings are not backed up",
          "Restore is not supported; use export only",
        ],
      },
      {
        resourceType: "repository_code",
        backup: true,
        export: true,
        verify: true,
        restore: false,
        limitations: [
          "Every branch and tag with full history",
          "Git LFS files and submodule contents are not included",
          "Not pushed back to GitHub automatically: export repository.bundle and run git clone on it",
        ],
      },
      {
        resourceType: "repository_readme",
        backup: true,
        export: true,
        verify: true,
        restore: false,
        limitations: ["README of the default branch, when there is one"],
      },
    ];
  },
  async validateConnection(config, secret) {
    if (!secret) return { ok: false, message: "GitHub token is required" };
    try {
      selectedRepos(config, {});
      const res = await ghFetch("/user", secret);
      return res.ok ? { ok: true } : { ok: false, message: "Unable to validate GitHub token" };
    } catch (error) {
      if (error instanceof ConnectorError) return { ok: false, message: error.message };
      throw error;
    }
  },
  async enumerateResources(config, secret, scope) {
    return listRepos(config, secret, scope);
  },
  async backup(config, secret, ctx): Promise<BackupResult> {
    await ctx.reportProgress("listing_repos");
    const repos = await listRepos(config, secret, ctx.resourceScope, ctx.signal);
    const resources: BackupResult["resources"] = [];
    const failed: ResourceIssue[] = [];
    const skipped: ResourceIssue[] = [];

    for (const [index, repo] of repos.entries()) {
      await ctx.reportProgress("backing_up_repos", { done: index, total: repos.length });
      const folder = repo.id.replace("/", "__");
      try {
        const metaRes = await ghFetch(`/repos/${repo.id}`, secret, ctx.signal);
        if (!metaRes.ok) throw new ConnectorError("Not found, or the token cannot see it", "permission");
        const readmeRes = await ghFetch(`/repos/${repo.id}/readme`, secret, ctx.signal);

        const metadataPath = `${folder}/repository.json`;
        const metadata = (await metaRes.json()) as { default_branch?: string };
        await ctx.writeArtifact({
          relativePath: metadataPath,
          data: Buffer.from(JSON.stringify(metadata, null, 2), "utf8"),
          contentType: "application/json",
        });
        resources.push({ ...repo, artifactPath: metadataPath });

        const code: ResourceRef = { type: "repository_code", id: `${repo.id}#code`, name: `${repo.id} (code)` };
        try {
          const url = `${process.env.OPENLIFEBOAT_GITHUB_GIT_URL ?? "https://github.com"}/${repo.id}.git`;
          const bundlePath = `${folder}/repository.bundle`;
          const store = async (bundle: AsyncIterable<Buffer>, refs: Refs) => {
            await ctx.writeArtifact({ relativePath: bundlePath, data: bundle, contentType: "application/x-git-bundle" });
            await ctx.writeArtifact({
              relativePath: `${folder}/refs.json`,
              data: Buffer.from(JSON.stringify(refs, null, 2), "utf8"),
              contentType: "application/json",
            });
          };
          const stored = await bundleRepository(url, metadata.default_branch, store, secret, ctx.signal);
          if (stored) resources.push({ ...code, artifactPath: bundlePath });
          else skipped.push({ ...code, reason: "The repository is empty" });
        } catch (error) {
          if (!(error instanceof ConnectorError) || !["permission", "validation", "fatal"].includes(error.errorClass)) throw error;
          failed.push({ ...code, reason: error.message });
        }

        if (readmeRes.ok) {
          const readme = (await readmeRes.json()) as { content?: string; encoding?: string; name?: string };
          const readmePath = `${folder}/README.snapshot`;
          await ctx.writeArtifact({
            relativePath: readmePath,
            data:
              readme.encoding === "base64" && readme.content
                ? Buffer.from(readme.content, "base64")
                : Buffer.from(JSON.stringify(readme), "utf8"),
            contentType: "text/plain",
          });
          resources.push({
            type: "repository_readme",
            id: `${repo.id}#readme`,
            name: readme.name ?? "README",
            artifactPath: readmePath,
          });
        }
      } catch (error) {
        // One unreadable repository makes the backup partial; anything wider fails the attempt.
        if (error instanceof ConnectorError && ["permission", "validation"].includes(error.errorClass)) {
          failed.push({ type: repo.type, id: repo.id, name: repo.name, reason: error.message });
          continue;
        }
        throw error;
      }
    }
    return { resources, failed, skipped, completionStatus: failed.length ? "partial" : "complete" };
  },
  async drill(ctx) {
    const checks: DrillCheck[] = [];
    for (const resource of ctx.resources) {
      if (resource.type !== "repository_code" || !resource.artifactPath) continue;
      const refs = JSON.parse(
        (await ctx.readArtifact(resource.artifactPath.replace(/[^/]+$/, "refs.json"))).toString("utf8"),
      ) as Refs;
      checks.push({ name: resource.name ?? resource.id, ...(await testBundle(ctx.openArtifact(resource.artifactPath), refs)) });
    }
    if (!checks.length) throw new ConnectorError("This backup contains no repository code to test", "unsupported");
    return checks;
  },
};

registerConnector(githubConnector);
