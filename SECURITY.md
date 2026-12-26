# Security Policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.x (pre-1.0) | Active development — report issues promptly |
| 1.x | Will be supported after stable release |

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Email the maintainers privately via GitHub Security Advisories for [Praneeth9640/OpenLifeboat](https://github.com/Praneeth9640/OpenLifeboat/security/advisories/new), or contact the repository owner.

Include:

- Description of the issue and impact
- Steps to reproduce
- Affected versions / commit SHA if known
- Any suggested fix

We aim to acknowledge reports within 7 days and provide a remediation timeline after triage.

## Security expectations for operators

- Provide a strong `OPENLIFEBOAT_ENCRYPTION_KEY` and back it up offline. Key loss makes stored integration secrets unrecoverable.
- Use TLS in production.
- Restrict network access to PostgreSQL, Redis, and object storage.
- Rotate integration credentials regularly.
- Use storage with encryption at rest: OpenLifeboat does not encrypt backup artifacts yet.
- Treat community connectors as untrusted until reviewed.
