# Secret lifecycle and incident response

## Allowed locations

| Material | Allowed location | Forbidden location |
|---|---|---|
| provider API keys | ignored local/server env or managed secret store | source, docs, tests, browser bundle, image layer |
| database/JWT/HMAC secrets | server-owned production env with restricted permissions | Compose defaults, examples with values, logs |
| deployment SSH key | ephemeral protected path or agent | repository, chat output, archived reports |
| test credentials | dedicated low-privilege seeded accounts | personal or production administrator credentials |

## Detection scope

- Current tracked files and staged diff.
- Full Git history when onboarding an old repository.
- Docker contexts and final images (`docker history`, extracted filesystem, image config).
- `dist`, source maps, Playwright traces/screenshots, test reports, backup scripts, shell history, CI logs, and application logs.
- Custom project patterns: `sk-...`, `DEEPSEEK_API_KEY`, `SILICONFLOW_API_KEY`, `JWT_SECRET`, `MYSQL_*PASSWORD`, OAuth secrets, private keys, and credential-bearing URLs.

## Exposure response

1. Stop copying or displaying the value.
2. Record provider and discovery location without the value.
3. Revoke/rotate at the source of authority.
4. Update only approved secret stores.
5. Recreate every consuming container/process.
6. Confirm the old value fails and the new value works without printing either.
7. Scan source, history, artifacts, logs, backups, and chat/test outputs.
8. Decide separately whether coordinated history rewriting is required.
9. Record timestamp, credential fingerprint, affected services, and verification result.

## CI policy

- Scan new commits on pull requests and the default branch.
- Pin scanner versions or action SHAs.
- Upload only redacted/SARIF metadata.
- Block new findings. Existing findings require owner, rotation evidence, expiry date, and a narrow rule/path exception.
