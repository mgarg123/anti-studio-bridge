# Security Architecture

Anti-Studio Bridge is designed as a local-only developer tool with defense-in-depth across browser isolation, context filtering, logging, and patch application.

## Threat Model & Controls

1. **Isolated Browser Session & Zero Credential Storage**
   - Uses a dedicated Chrome user-data directory (`data/browser-profile/`), completely separate from the user's default Chrome profile.
   - Never stores Google passwords, OAuth tokens, or API keys.
   - Never attempts to bypass Google login, 2FA, or CAPTCHA challenges.

2. **Localhost / Stdio-Only Transport**
   - The MCP server binds strictly to `stdin`/`stdout` (no listening TCP/HTTP ports).

3. **Secret Filtering in Context Engine**
   - `config/exclusions.json` and `PathFilter` exclude `.env`, `.env.*`, private keys (`*.pem`, `*.key`, `id_rsa`, `id_ed25519`), credential/secret JSON files, `.git`, `node_modules`, and `.gitignore` matches.
   - `RepositoryScanner` also scans file content for private-key PEM headers (`-----BEGIN ... PRIVATE KEY-----`) and rejects symlinks or `included_files` escaping `repositoryRoot`.

4. **Path Traversal Protection**
   - `resolveSafeSubpath` validates all task artifact paths, patch paths, backup paths, and patch target files against their allowed root directories (`PATH_TRAVERSAL`).
   - `validateParsedPatch` explicitly forbids modifying `.git/`, `.env*`, and key/certificate extensions.

5. **Safe Patch Application & Rollback**
   - Patches are never auto-applied from model output.
   - `anti_studio_apply_patch` requires explicit `approved: true`, validates hunk integrity and `git status` cleanliness (blocking overwrites of uncommitted local changes by default), creates a backup snapshot before touching files, and supports atomic rollback.

6. **Log Redaction**
   - Pino writes exclusively to `stderr` (fd 2) and redacts keys (`password`, `token`, `cookie`, `cookies`, `authorization`, `apiKey`, `secret`) and bearer/API-key patterns in string logs.
