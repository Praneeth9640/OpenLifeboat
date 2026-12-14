# GitHub connector

## Scope (MVP)

- Selected repositories (or recent user repos)
- Repository metadata via GitHub REST API
- README snapshot when available

## Required permissions

- Personal access token with read access to target repositories (`repo` for private repos, or fine-grained Contents: Read)

## Limitations

- Issues, pull requests, Actions artifacts, Wiki, Packages, and organization settings are **not** backed up in MVP
- **Restore is not supported** — backups are export/verify only
- Provider rate limits apply; transient failures are classified for bounded retry
