import { ConnectorError, registerConnector, type Connector, type ResourceRef } from "@openlifeboat/connector-sdk";

type GitHubRepo = {
  id: number;
  full_name: string;
  default_branch: string;
  private: boolean;
};

async function ghFetch(path: string, token: string): Promise<Response> {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "OpenLifeboat",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (res.status === 401 || res.status === 403) {
    const retryAfter = res.headers.get("retry-after");
    throw new ConnectorError(
      "GitHub authentication or rate limit problem",
      res.status === 401 ? "auth" : "rate_limit",
      retryAfter ? Number(retryAfter) * 1000 : undefined,
    );
  }
  return res;
}

export const githubConnector: Connector = {
  id: "github",
  version: "0.1.0",
  displayName: "GitHub",
  configSchema: {
    fields: [
      {
        name: "repos",
        type: "json",
        required: false,
        description: "Optional list of owner/name repositories to include",
      },
      { name: "token", type: "secret", required: true, description: "GitHub PAT with repo read scope" },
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
          "Initial scope: repository metadata + README snapshot via API",
          "Issues, Actions artifacts, and org settings are out of scope for MVP",
          "Restore is not supported; use documented export only",
        ],
      },
      {
        resourceType: "repository_readme",
        backup: true,
        export: true,
        verify: true,
        restore: false,
        limitations: ["Best-effort README contents when available"],
      },
    ];
  },
  async validateConnection(config, secret) {
    if (!secret) return { ok: false, message: "GitHub token is required" };
    const res = await ghFetch("/user", secret);
    if (!res.ok) return { ok: false, message: "Unable to validate GitHub token" };
    void config;
    return { ok: true };
  },
  async enumerateResources(config, secret) {
    const selected = Array.isArray(config.repos) ? (config.repos as string[]) : [];
    if (selected.length > 0) {
      return selected.map((fullName) => ({ type: "repository", id: fullName, name: fullName }));
    }
    const res = await ghFetch("/user/repos?per_page=50&sort=updated", secret);
    if (!res.ok) throw new ConnectorError("Failed to list repositories", "transient");
    const repos = (await res.json()) as GitHubRepo[];
    return repos.map((r) => ({ type: "repository", id: r.full_name, name: r.full_name, metadata: { private: r.private } }));
  },
  async backup(config, secret, ctx) {
    await ctx.reportProgress("listing_repos");
    const resources = await this.enumerateResources(config, secret, ctx.resourceScope);
    const exported: ResourceRef[] = [];

    for (const resource of resources) {
      await ctx.reportProgress("backing_up_repo", { repo: resource.id });
      const [owner, name] = String(resource.id).split("/");
      if (!owner || !name) continue;
      const metaRes = await ghFetch(`/repos/${owner}/${name}`, secret);
      if (!metaRes.ok) {
        throw new ConnectorError(`Failed to read ${resource.id}`, metaRes.status === 404 ? "validation" : "transient");
      }
      const meta = await metaRes.json();
      await ctx.writeArtifact({
        relativePath: `${owner}__${name}/repository.json`,
        data: Buffer.from(JSON.stringify(meta, null, 2), "utf8"),
        contentType: "application/json",
      });

      const readmeRes = await ghFetch(`/repos/${owner}/${name}/readme`, secret);
      if (readmeRes.ok) {
        const readme = (await readmeRes.json()) as { content?: string; encoding?: string; name?: string };
        const content =
          readme.encoding === "base64" && readme.content
            ? Buffer.from(readme.content, "base64")
            : Buffer.from(JSON.stringify(readme), "utf8");
        await ctx.writeArtifact({
          relativePath: `${owner}__${name}/README.snapshot`,
          data: content,
          contentType: "text/plain",
        });
        exported.push({ type: "repository_readme", id: `${resource.id}#readme`, name: readme.name ?? "README" });
      }
      exported.push(resource);
    }

    return { resources: exported, completionStatus: "complete" };
  },
};

registerConnector(githubConnector);
