# Kanvil Community

Kanvil Community (`apps/community`) is a standalone public feedback portal built with React, Vite+, Tailwind v4, `@kanvil/ui`, `@kanvil/contracts`, and Convex. It runs independently of private Kanvil, PostgreSQL, and private Kanvil credentials.

All Community authentication, ownership, board-scoped grants, visibility checks, write limits, and audit logs live in Convex. Private Kanvil project roles never authorize Community accounts.

## Environment variables (Convex)

Configure these environment variables on your Convex deployment (managed Convex Cloud dashboard/CLI or self-hosted Convex deployment):

| Variable                                                        | Required                                          | Purpose                                                                                                                                                                       |
| --------------------------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COMMUNITY_SITE_URL`                                            | Yes                                               | Public origin serving the Community frontend (for example `https://feedback.example.com`).                                                                                    |
| `COMMUNITY_AUTH_SECRET`                                         | Yes                                               | Random signing secret for Community Better Auth (at least 32 characters). Keep separate from private Kanvil secrets.                                                          |
| `CONVEX_SITE_URL`                                               | Managed: automatic; Self-hosted: set if different | Public origin of the Convex HTTP actions endpoint (`/api/community-auth`).                                                                                                    |
| `COMMUNITY_TRUSTED_ORIGINS`                                     | No                                                | Comma-separated extra exact HTTP(S) origins allowed for sign-in redirects and CORS.                                                                                           |
| `COMMUNITY_GITHUB_CLIENT_ID` / `COMMUNITY_GITHUB_CLIENT_SECRET` | No                                                | Enables GitHub sign-in when both are set.                                                                                                                                     |
| `COMMUNITY_GOOGLE_CLIENT_ID` / `COMMUNITY_GOOGLE_CLIENT_SECRET` | No                                                | Enables Google sign-in with verified ID tokens when both are set.                                                                                                             |
| `COMMUNITY_RESEND_API_KEY` / `COMMUNITY_EMAIL_FROM`             | No                                                | Enables single-use 6-digit email sign-in codes through the replaceable mail adapter.                                                                                          |
| `COMMUNITY_BOOTSTRAP_TOKEN`                                     | No (optional)                                     | Optional operator-set one-use bootstrap secret (at least 32 characters) for claiming the initial owner when CLI token issuance is not used. Remove after bootstrap completes. |

Only configured sign-in methods appear in the portal. First public registration creates a standard participant with zero administrative permissions.

## Bootstrapping the initial owner

Owner bootstrap is strictly one-use, operator-controlled, and requires a verified Community account. Concurrent claim attempts serialize inside Convex and yield exactly one owner.

### Option 1: Operator-issued one-use token (recommended for managed and self-hosted)

1. Deploy `apps/community/convex` to your Convex target:
   - **Managed Convex Cloud**: run `pnpm --filter @kanvil/community exec convex deploy` (or `npx convex deploy --prod`).
   - **Self-hosted Convex**: export `CONVEX_SELF_HOSTED_URL` and `CONVEX_SELF_HOSTED_ADMIN_KEY`, then deploy with `pnpm --filter @kanvil/community exec convex deploy`.
2. Issue a short-lived one-use bootstrap token (default TTL: 30 minutes, bounded 5–1440 minutes). Only the SHA-256 hash is stored in Convex:
   - **Managed Convex Cloud**:
     ```sh
     pnpm --filter @kanvil/community exec convex run --prod access:issueBootstrapToken '{}'
     ```
   - **Self-hosted Convex** (with `CONVEX_SELF_HOSTED_URL` and `CONVEX_SELF_HOSTED_ADMIN_KEY` set):
     ```sh
     pnpm --filter @kanvil/community exec convex run access:issueBootstrapToken '{}'
     ```
3. Sign in to the Community web app with your verified GitHub, Google, or email-code account.
4. Open `/manage` (or **Account → Manage**), paste the one-use token, and submit **Claim ownership**.
5. Verify completion from the CLI if desired:
   ```sh
   pnpm --filter @kanvil/community exec convex run access:bootstrapStatus '{}'
   ```

Once claimed, the token is immediately erased and `installationConfig.bootstrappedAt` permanently blocks any further bootstrap attempts or token issuance.

### Option 2: Environment-variable bootstrap token

On deployments where running a one-off CLI mutation is inconvenient:

1. Generate a high-entropy token of at least 32 characters and set `COMMUNITY_BOOTSTRAP_TOKEN` on the Convex deployment (managed Convex Dashboard/CLI or self-hosted environment).
2. Sign in to the Community web app with a verified account, open `/manage`, and claim ownership with that token.
3. Unset `COMMUNITY_BOOTSTRAP_TOKEN` after verification. Even if left set, Convex permanently rejects any second bootstrap claim once `bootstrappedAt` is recorded.

## Authorization model

Every Community mutation and restricted query routes through `apps/community/convex/authz.ts` and rechecks Convex identity, participant suspension, installation owner roles, and board-scoped grants on every call:

- **Owner (`installationRoles`)**: administers installation write-limit settings, creates and archives boards, grants and revokes board-scoped maintainer rights for existing accounts, promotes or revokes other owners, suspends or restores accounts, and reads the full audit trail. Removing or suspending the last active owner is refused (`last_owner_required`).
- **Board Maintainer (`boardGrants`)**: manages visibility and participation policies (`published`, `submissionsEnabled`, `discussionsEnabled`, `votingEnabled`) and inspects board-scoped audit logs for their granted boards only. Maintainers cannot grant roles, archive boards, modify installation settings, or view or edit other boards.
- **Participant**: contributes on published, non-archived boards where the corresponding participation setting is enabled.
- **Guest**: reads published, non-archived boards and published items only.
- **Suspended account**: immediately refused (`account_suspended`) on every mutation and restricted query even with an existing active session.

Revoking a grant or suspending an account takes effect immediately on the next Convex query or mutation without waiting for session expiry.

## Input bounds, write limits, and audit trail

- **Input bounds and capacity (`apps/community/convex/policy.ts`, `portal.ts`, `access.ts`)**: every text field, board slug (excluding reserved route segments such as `manage`, `api`, `admin`, and `auth`), and rate-limit parameter is validated server-side for length, allowed characters, and integer ranges. Installations cap total boards at `100`, submissions enforce both per-account-per-board (`50` active items for non-managers) and per-board (`500` items) capacity caps, and owners or board maintainers can remove items (`portal.deleteFeedbackItem`, recorded in `auditLogs`) to reclaim quota. Public readers (`portal.status`, `portal.getBoard`, `portal.getItem`) apply visibility filters before bounding results and support composite `(createdAt, id)` cursor pagination so older items and discussion links remain reachable without exhausting read budgets.
- **Configurable write limits**: `installationConfig` stores installation-wide per-account (default `20` writes per `60s`) and per-board (default `100` writes per `60s`) sliding-window limits, with optional per-board overrides. Exceeding a limit rejects with structured `ConvexError` data `{ code: "rate_limited", scope: "account" | "board", retryAfterMs }`.
- **Restricted audit trail (`auditLogs`)**: records privileged ownership, grant, suspension, board, and write-limit changes with sensitive values redacted (never storing emails or bootstrap tokens). Queries apply permission, board, and action filters via Convex indexes before limiting results and support `beforeCreatedAt` cursor pagination; the Management UI renders localized whole-sentence summaries across all 21 locales.
