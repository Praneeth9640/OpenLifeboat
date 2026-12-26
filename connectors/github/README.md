# GitHub connector

## Scope (MVP)

- Selected repositories (`repos` in the policy scope or integration config), or every repository the token can list
- Every branch and tag with full history, as `repository.bundle`
- Repository metadata via GitHub REST API
- README snapshot when available

## Required permissions

- Personal access token with read access to target repositories (`repo` for private repos, or fine-grained Contents: Read)

## Limitations

- Git LFS files and submodule contents are not included. The worker needs disk space for one
  repository at a time
- Issues, pull requests, Actions artifacts, Wiki, Packages, and organization settings are **not** backed up in MVP
- **Nothing is pushed back to GitHub.** Download `repository.bundle` under Recovery, then run `git clone repository.bundle`
- An unreadable repository makes the backup partial and is named in the manifest
- Provider rate limits apply; `retry-after` is honoured, up to three attempts

## Recovery drill

Unpacks each bundle into an empty repository, runs `git fsck`, and compares every branch and tag with the commits recorded
at backup time. Needs `git` on the worker.
