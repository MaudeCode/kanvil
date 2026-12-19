# Kanvil Community

Kanvil Community (`apps/community`) is a standalone public feedback portal built with React, Vite+, Tailwind v4, `@kanvil/ui`, `@kanvil/contracts`, and Convex. It runs independently of private Kanvil, PostgreSQL, and private Kanvil credentials.

All Community authentication, ownership, board-scoped grants, visibility checks, write limits, and audit logs live in Convex. Private Kanvil project roles never authorize Community accounts.

## Public client settings vs server secrets

Only four public build-time or runtime settings may enter the browser bundle:

| Variable                     | Scope         | Purpose                                                                                                                                                |
| ---------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `VITE_CONVEX_URL`            | Public client | Public origin of the Convex backend (`https://<deployment>.convex.cloud` or your self-hosted Convex URL).                                              |
| `VITE_CONVEX_SITE_URL`       | Public client | Optional public origin of Convex HTTP actions (OAuth callbacks and attachment delivery). Derived from `*.convex.cloud` → `*.convex.site` when omitted. |
| `VITE_PORTAL_NAME`           | Public client | Optional fallback portal name shown before boards load.                                                                                                |
| `VITE_PORTAL_BRAND_MARK_URL` | Public client | Optional fallback portal mark URL (`https://...` or `/...`).                                                                                           |

Never prefix a secret with `VITE_`. `apps/community/vite.config.ts`, `apps/community/scripts/vercel-build.ts`, and `apps/community/scripts/check-config.ts` reject secret-like `VITE_*` variables and scan `apps/community/dist` after build to verify that no server secret value enters browser assets.

### Convex backend environment variables (server-only)

Configure these environment variables on your Convex deployment (managed Convex Cloud dashboard/CLI or self-hosted Convex via `convex env set`). Never commit values or copy them from private Kanvil:

| Variable                                                        | Required                       | Purpose                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COMMUNITY_SITE_URL`                                            | Yes                            | Exact public HTTPS origin serving the Community frontend (for example `https://feedback.example.com`). Auth fails closed when unset or invalid.                                                                                                                                                                      |
| `COMMUNITY_AUTH_SECRET`                                         | Yes                            | Random HMAC signing secret for scoped notification unsubscribe tokens (at least 32 characters; generate with `openssl rand -hex 32`). Convex Auth v2 signs sessions with Convex's deployment key. Keep separate from private Kanvil and isolated per environment.                                                    |
| `CONVEX_SITE_URL`                                               | Built-in (read-only in Convex) | Exact public HTTPS origin of the Convex HTTP actions endpoint (OAuth callbacks `/oauth/github/callback`, `/oauth/google/callback`, and attachments). Set automatically by Convex Cloud, and derived from `CONVEX_SITE_ORIGIN` (`COMMUNITY_CONVEX_SITE_URL`) in self-hosted Compose; do not pass to `convex env set`. |
| `COMMUNITY_TRUSTED_ORIGINS`                                     | No                             | Comma-separated extra exact HTTP(S) origins allowed for sign-in redirects and CORS. Wildcards are rejected.                                                                                                                                                                                                          |
| `COMMUNITY_GITHUB_CLIENT_ID` / `COMMUNITY_GITHUB_CLIENT_SECRET` | No                             | Enables GitHub sign-in when both are set. Half-configured pairs are flagged by deployment checks.                                                                                                                                                                                                                    |
| `COMMUNITY_GOOGLE_CLIENT_ID` / `COMMUNITY_GOOGLE_CLIENT_SECRET` | No                             | Enables Google sign-in with verified ID tokens when both are set.                                                                                                                                                                                                                                                    |
| `COMMUNITY_RESEND_API_KEY` / `COMMUNITY_EMAIL_FROM`             | No                             | Enables browser-bound single-use email magic links through the replaceable mail adapter.                                                                                                                                                                                                                             |
| `COMMUNITY_BOOTSTRAP_TOKEN`                                     | No (optional)                  | Optional operator-set one-use bootstrap secret (at least 32 characters) for claiming the initial owner when CLI token issuance is not used. Remove after bootstrap completes.                                                                                                                                        |

Only configured sign-in methods appear in the portal. Passkeys (WebAuthn) are enabled automatically alongside any configured sign-in method, bound to `COMMUNITY_SITE_URL` and accounts with a verified email address (no extra secrets), and can be added, renamed, or removed from Account settings. First public registration creates a standard participant with zero administrative permissions.

## Deploying on Vercel + Convex Cloud (monorepo with isolated previews)

`apps/community/vercel.json` and `apps/community/scripts/vercel-build.ts` package the Community app as a Vercel monorepo project rooted at `apps/community`.

### Project settings

- **Root Directory**: `apps/community`
- **Install Command** (in `apps/community/vercel.json`): `cd ../.. && pnpm install --frozen-lockfile` (resolves workspace packages `@kanvil/contracts` and `@kanvil/ui` from the monorepo root using the pinned pnpm version)
- **Build Command** (in `apps/community/vercel.json`): `node scripts/vercel-build.ts`
- **Output Directory**: `dist`
- **Node.js Version**: matches `.node-version` (`24.x`)
- **SPA rewrites and headers** (in `apps/community/vercel.json`):
  - Rewrites non-asset paths (`/((?!assets/|favicon\.svg|favicon\.ico|apple-touch-icon\.png).*)`) to `/index.html` so deep links such as `/xenon`, `/xenon/roadmap`, `/xenon/changelog`, `/xenon/p/<slug>`, `/following`, `/unsubscribe`, and `/manage` load directly.
  - Leaves missing `/assets/*` requests unrewritten (404), marks hashed `/assets/*` immutable (`max-age=31536000, immutable`), sets `Cache-Control: no-cache` on `/index.html`, and adds `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, and `X-Frame-Options: DENY`.

### Production vs Preview environment mapping

Keep Production and Preview deployments strictly separated. Previews either deploy against an isolated ephemeral Convex preview deployment with preview-only secrets, or fail closed.

| Environment | Vercel Project Variables                                                                              | Convex Deployment Variables                                                                                                                                                                 |
| ----------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Production  | `CONVEX_DEPLOY_KEY` (`prod:...`), optional `COMMUNITY_SITE_URL` (`https://feedback.example.com`)      | Production Convex deployment: `COMMUNITY_SITE_URL=https://feedback.example.com`, production `COMMUNITY_AUTH_SECRET`, production OAuth/mail credentials                                      |
| Preview     | `CONVEX_DEPLOY_KEY` (`preview:...`), `COMMUNITY_PRODUCTION_CONVEX_URL`, `COMMUNITY_PRODUCTION_ORIGIN` | Convex Preview Environment Variables: preview-only `COMMUNITY_AUTH_SECRET`, preview `COMMUNITY_SITE_URL` (or preview-scoped origin), preview-only OAuth credentials or read-only/email-link |

How `apps/community/scripts/vercel-build.ts` enforces isolation:

1. **Production (`VERCEL_ENV=production`)**: accepts only a `prod:` `CONVEX_DEPLOY_KEY` (or explicit HTTPS `VITE_CONVEX_URL`), strips private Kanvil env vars before running `convex deploy --cmd 'pnpm build' --cmd-url-env-var-name VITE_CONVEX_URL`, and scans `dist/` for leaked server secrets.
2. **Preview (`VERCEL_ENV=preview`)**:
   - Rejects any `prod:` `CONVEX_DEPLOY_KEY`.
   - With a `preview:` `CONVEX_DEPLOY_KEY`, requires manual `VITE_CONVEX_URL` to be unset so `convex deploy --cmd 'pnpm build' --cmd-url-env-var-name VITE_CONVEX_URL --preview-create <branch>` provisions an isolated preview backend and injects `VITE_CONVEX_URL` explicitly (necessary because `apps/community` uses `vite-plus` rather than a direct `vite` dependency).
   - Without a `preview:` key (for example an untrusted fork preview), fails closed unless both an explicit dedicated HTTPS `VITE_CONVEX_URL` and a distinct `COMMUNITY_PRODUCTION_CONVEX_URL` guard are set.
   - Rejects any preview where `VITE_CONVEX_URL`, `VITE_CONVEX_SITE_URL` (including derived `*.convex.site`), or `COMMUNITY_SITE_URL` matches the production origin.
3. Validate Vercel environment mappings before deploying:
   ```sh
   pnpm community:check-config --target vercel-production --env-file /path/to/prod.env
   pnpm community:check-config --target vercel-preview --env-file /path/to/preview.env
   ```

### Custom domain, configurable HTTPS origin, and auth callbacks

1. Attach your custom HTTPS domain (for example `feedback.example.com`) to the Vercel Production deployment.
2. Set `COMMUNITY_SITE_URL=https://feedback.example.com` on the Production Convex deployment. Add any additional exact origins (never wildcards) to `COMMUNITY_TRUSTED_ORIGINS` only when deliberately serving multiple origins.
3. Determine `CONVEX_SITE_URL`:
   - Default Convex Cloud HTTP origin: `https://<production-deployment>.convex.site`
   - Optional custom Convex HTTP domain: `https://auth.feedback.example.com` (also set `VITE_CONVEX_SITE_URL=https://auth.feedback.example.com` in Vercel Production so the browser auth client targets the same origin)
4. Register the exact matching OAuth callback URLs with each enabled provider:
   - **GitHub**: `<CONVEX_SITE_URL>/oauth/github/callback`
   - **Google**: `<CONVEX_SITE_URL>/oauth/google/callback`
5. Verify the live deployment without printing secrets:
   ```sh
   pnpm --filter @kanvil/community exec convex run --prod access:deploymentCheck '{}'
   ```

## Self-hosted static host + self-hosted Convex recipe

`apps/community/deploy/self-hosted/` provides a reproducible, Kanvil-independent deployment using pinned multi-architecture images (`linux/amd64` and `linux/arm64`) with SHA-256 digests:

- `apps/community/deploy/self-hosted/compose.yml`: runs `convex-backend` (`ghcr.io/convex/convex-backend` pinned by commit tag + digest) with persistent storage in the `convex-data` volume (`/convex/data`), `web` (`caddy:2.11.9-alpine` pinned by digest, read-only root filesystem, dropped Linux capabilities) serving the built `apps/community/dist` static bundle, and an optional `dashboard` profile (`--profile dashboard`). All ports bind to `127.0.0.1` only.
- `apps/community/deploy/self-hosted/Caddyfile`: serves `/healthz`, caches hashed `/assets/*` immutably (returning 404 for missing assets), rewrites SPA deep links to `/index.html` with `Cache-Control: no-cache`, and sets standard security headers (including a CSP that requires `https:`/`wss:` for remote Convex origins, while keeping `localhost`/`127.0.0.1` open for local smoke checks).
- `apps/community/deploy/self-hosted/.env.example`: template with empty secret fields (no literal example secrets).

### 1. Create and validate `.env`

```sh
umask 077
cp apps/community/deploy/self-hosted/.env.example apps/community/deploy/self-hosted/.env
```

Fill in your public HTTPS origins (`COMMUNITY_SITE_URL`, `COMMUNITY_CONVEX_URL`, `COMMUNITY_CONVEX_SITE_URL`), a unique `COMMUNITY_INSTANCE_NAME`, and freshly generated random secrets (`openssl rand -hex 32` for both `COMMUNITY_INSTANCE_SECRET` and `COMMUNITY_AUTH_SECRET`). Never reuse private Kanvil secrets or PostgreSQL databases.

Validate configuration (prints expected OAuth callback URLs and fails closed on missing, placeholder, HTTP, or leaked variables without echoing any secret):

```sh
pnpm community:check-config --target self-hosted --env-file apps/community/deploy/self-hosted/.env
```

### 2. Build the static bundle and start the services

```sh
set -a
source apps/community/deploy/self-hosted/.env
set +a

VITE_CONVEX_URL="$COMMUNITY_CONVEX_URL" \
VITE_CONVEX_SITE_URL="$COMMUNITY_CONVEX_SITE_URL" \
pnpm community:build

docker compose \
  -f apps/community/deploy/self-hosted/compose.yml \
  --env-file apps/community/deploy/self-hosted/.env \
  up -d --wait
```

### 3. Deploy Convex functions and set backend auth environment variables

Generate the self-hosted admin key once and store it privately (never commit it or expose it to browsers):

```sh
export CONVEX_SELF_HOSTED_URL="http://127.0.0.1:${COMMUNITY_CONVEX_PORT:-3210}"
export CONVEX_SELF_HOSTED_ADMIN_KEY="$(
  docker compose -f apps/community/deploy/self-hosted/compose.yml \
    --env-file apps/community/deploy/self-hosted/.env \
    exec -T convex-backend ./generate_admin_key.sh | tail -n 1
)"

pnpm --filter @kanvil/community exec convex deploy --yes
pnpm --filter @kanvil/community exec convex env set COMMUNITY_SITE_URL "$COMMUNITY_SITE_URL"
pnpm --filter @kanvil/community exec convex env set COMMUNITY_AUTH_SECRET "$COMMUNITY_AUTH_SECRET"
```

`CONVEX_SITE_URL` is a built-in Convex variable derived from `CONVEX_SITE_ORIGIN` (`COMMUNITY_CONVEX_SITE_URL` in `compose.yml`) and must not be passed to `convex env set`.

Set optional provider credentials (`COMMUNITY_GITHUB_CLIENT_ID` + `COMMUNITY_GITHUB_CLIENT_SECRET`, `COMMUNITY_GOOGLE_CLIENT_ID` + `COMMUNITY_GOOGLE_CLIENT_SECRET`, `COMMUNITY_RESEND_API_KEY` + `COMMUNITY_EMAIL_FROM`, `COMMUNITY_TRUSTED_ORIGINS`) the same way, then run the live operator check:

```sh
pnpm --filter @kanvil/community exec convex run access:deploymentCheck '{}'
```

### 4. HTTPS reverse proxy (Caddy or nginx)

Terminate TLS in front of the loopback ports (`5174` static web, `3210` Convex sync + WebSockets, `3211` Convex HTTP actions).

Caddy example:

```caddyfile
feedback.example.com {
    reverse_proxy 127.0.0.1:5174
}

convex.feedback.example.com {
    reverse_proxy 127.0.0.1:3210
}

auth.feedback.example.com {
    reverse_proxy 127.0.0.1:3211
}
```

nginx example (enable WebSocket upgrade for `convex.feedback.example.com` and disable response buffering):

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

# convex.feedback.example.com -> 127.0.0.1:3210
location / {
    proxy_pass http://127.0.0.1:3210;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_buffering off;
    proxy_read_timeout 1h;
}
```

Route `feedback.example.com` to `http://127.0.0.1:5174` and `auth.feedback.example.com` to `http://127.0.0.1:3211` with `Host` and `X-Forwarded-Proto` forwarded.

### 5. Storage persistence, backup, restoration, and restart recovery

- **Persistence**: `convex-backend` stores its SQLite database and file storage in the named `convex-data` volume mounted at `/convex/data`. `docker compose down` preserves the volume; `docker compose down -v` deletes it. If you point self-hosted Convex at an external PostgreSQL or MySQL instance via `COMMUNITY_CONVEX_POSTGRES_URL` / `COMMUNITY_CONVEX_MYSQL_URL`, use a database dedicated to Community—never private Kanvil's database.
- **Backup** (writes a mode-`0600` ZIP snapshot including file storage and refuses to overwrite existing files):
  ```sh
  # Self-hosted (with CONVEX_SELF_HOSTED_URL and CONVEX_SELF_HOSTED_ADMIN_KEY exported)
  pnpm community:backup --output /secure/backups/community-$(date +%Y%m%d-%H%M%S).zip

  # Managed Convex Cloud production
  pnpm community:backup --prod --output /secure/backups/community-$(date +%Y%m%d-%H%M%S).zip
  ```
  Store `.env` (`COMMUNITY_AUTH_SECRET` and `COMMUNITY_INSTANCE_SECRET`) securely alongside snapshots; changing `COMMUNITY_AUTH_SECRET` invalidates previously sent notification unsubscribe links.
- **Restoration** (verifies the ZIP header before touching the target deployment; `--replace-all` requires explicit `--yes`):
  ```sh
  # Self-hosted target (after deploying functions to the target backend)
  pnpm community:restore --file /secure/backups/community-backup.zip --replace-all --yes

  # Managed Convex Cloud production
  pnpm community:restore --prod --file /secure/backups/community-backup.zip --replace-all --yes
  ```
- **Recovery after restart**: restart services with `docker compose -f apps/community/deploy/self-hosted/compose.yml --env-file apps/community/deploy/self-hosted/.env restart`, wait for `/version` and `/healthz`, then re-run `convex run access:deploymentCheck '{}'` and `convex run access:bootstrapStatus '{}'` to confirm persisted data and auth configuration recovered cleanly.

## Operator prerequisites (external services)

The repository packages configuration, guards, and verification scripts only. Operators provision external accounts, domains, and live credentials outside this repository:

- **Vercel & DNS** (managed frontend): Vercel project linked to this repository with Root Directory `apps/community`, custom domain DNS pointing to Vercel, and separate Production and Preview environment variable scopes.
- **Convex Cloud** (managed backend) **or Linux/Docker host** (self-hosted): Convex Cloud project with separate Production (`prod:...`) and Preview (`preview:...`) deploy keys, or a self-hosted host with Docker Compose and an HTTPS reverse proxy.
- **GitHub OAuth App** (optional): create separate OAuth Apps for Production and Preview (never share production credentials with previews). Set the Authorization callback URL to `<CONVEX_SITE_URL>/oauth/github/callback`.
- **Google OAuth Client** (optional): create separate Web Application OAuth clients for Production and Preview. Add `<CONVEX_SITE_URL>/oauth/google/callback` under Authorized redirect URIs.
- **Resend email transport** (optional): verify a sending domain in Resend, set `COMMUNITY_EMAIL_FROM` to an address on that domain, and keep separate API keys per environment.

## Automated local verification (no live accounts required)

All repository checks run against synthetic identities, synthetic preview/production settings, and disposable local storage without live Vercel, Convex Cloud, OAuth, or email accounts:

- `pnpm check` / `pnpm community:test`: runs TypeScript, Oxlint, Oxfmt, `convex-test` auth/authorization/deployment-check suites, and `apps/community/scripts/deploy-policy.test.ts` (Vercel preview/prod isolation, fail-closed checks, secret-leak scanner, config validation, and backup/restore guardrails).
- `pnpm test:e2e` (`e2e/community.spec.ts`): builds isolated synthetic preview and production static bundles to verify zero crossover and zero secret leaks, and exercises SPA deep-link rewrites, auth config, owner bootstrap, saved board persistence across restart, and snapshot restore in Chromium against the disposable local fixture.
- `node apps/community/scripts/self-hosted-smoke.ts` (optional local Docker smoke): starts disposable `apps/community/deploy/self-hosted/compose.yml` containers with pinned images, builds a secret-free static bundle, deploys Convex functions, exercises missing settings via `access:deploymentCheck`, configures synthetic auth, verifies a saved record and SPA deep links across `convex-backend` restart, backs up with `snapshot.ts`, restores onto a fresh disposable backend, and tears down all containers and volumes.

## Bootstrapping the initial owner

Owner bootstrap is strictly one-use, operator-controlled, and requires a verified Community account. Concurrent claim attempts serialize inside Convex and yield exactly one owner.

> Note: Deployments use Convex Auth v2 user IDs and the `emailLinkEnabled` schema. If you have an older local development deployment from before Convex Auth v2, start from a fresh Convex deployment (or clear legacy auth/participant/role tables) and re-bootstrap ownership.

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
3. Sign in to the Community web app with your verified GitHub, Google, or email-link account.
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

- **Owner (`installationRoles`)**: administers installation write-limit settings, creates and archives boards with immutable IDs and unique slugs, grants and revokes board-scoped maintainer rights for existing accounts, promotes or revokes other owners, suspends or restores accounts, and reads the full audit trail. Removing or suspending the last active owner is refused (`last_owner_required`).
- **Board Maintainer (`boardGrants`)**: edits board branding and settings—title (preserving the immutable slug and shareable links), description, safe logo URL (`https://...` or root-relative `/...`), theme accent color (automatically contrast-adapted across light and dark modes), categories, and visibility/participation policies (`published`, `submissionsEnabled`, `discussionsEnabled`, `votingMode`: `"up_down" | "positive" | "disabled"`, synchronized with `votingEnabled`)—with optimistic concurrency version checks (`expectedVersion` / `version_conflict`), and inspects board-scoped audit logs for their granted boards only. Maintainers cannot grant roles, archive boards, modify installation settings, or view or edit other boards.
- **Participant**: uses one installation account seamlessly across all published boards, submits bug reports, feature requests, and suggestions (`kind`: `"bug" | "feature" | "suggestion"`) on open boards where submissions are enabled, casts, switches, or removes votes through one transactional Convex mutation (`portal.setVote`) keyed by canonical request and participant, and joins the chronological discussion on published requests where discussions are enabled (`comments.create`, `comments.edit`, `comments.withdraw`). Submitted requests start in **Under consideration** (`status: "under_review"`) with canonical public IDs, `visibility: "public"`, `version: 1`, and board-scoped permanent URLs (`/<boardSlug>/p/<slug>`). Retries with the same `requestId` deduplicate atomically via `submissionReceipts` and `commentReceipts` without double-counting rate limits or creating duplicates, and identical vote retries are no-ops. Bugs always use positive-only **I'm affected too** voting (counting unique affected people) even on `up_down` boards. Changing a board's `votingMode` suppresses disallowed directions immediately in totals, viewer state, and ranking via policy epochs without resurrecting previously disallowed votes if policy loosens later. Voter lists are never published; authenticated viewers see only their own choice (`viewerVote`). Authors edit or withdraw their own replies with optimistic concurrency (`expectedVersion` / `version_conflict`), preserving a withdrawn placeholder only when subsequent visible replies exist and scrubbing withdrawn bodies from storage, queries, and live updates. Staff (`Team`) badges resolve live from active installation owner roles and board-scoped maintainer grants. HTML, external image embeds, private `mention:` links, and unsafe URI schemes are rejected server-side (`unsupported_markup`), and public text renders through `@kanvil/ui/public-markdown` (`PublicMarkdown`) without raw HTML, external embeds, private mentions, or Kanvil ticket resolution.
- **Guest**: browses the public product directory, product switcher, and shareable board, roadmap, changelog, and discussion routes (including direct comment permalinks `/<boardSlug>/p/<slug>#comment-<id>` and older-reply pagination in stable `(createdAt, id)` order) without signing in. Unpublished or archived boards, hidden or removed requests, and hidden or removed comments stay out of discovery, search, suggestions, detail reads, comment lists, and live subscriptions. Guests can search and browse paginated board results sorted by Newest (`?sort=recent`, default), Top by net score (`?sort=top`), or Trending by net active votes cast in the rolling last seven days (`?sort=trending`) with stable `(score, createdAt, id)` tie-breakers, bounded indexed aggregates, and scheduled 7-day expiry (`portal.expireTrendingVote` and the `convex/crons.ts` safety-net sweep `portal.expireDueTrendingVotes`), using removable URL-synced filters (`?sort=...&q=...&status=...&kind=...&category=...`). Clicking **Submit request** or a vote button as a guest opens sign-in while preserving the current filtered board URL.
- **Suspended account**: immediately refused (`account_suspended`) on every mutation and restricted query even with an existing active session. Board-scoped suspensions (`boardSuspensions`) apply immediately to that board's submissions, votes, comments, attachments, and abuse reports while leaving unrelated boards unaffected; installation-wide suspensions apply across the whole portal.

Revoking a grant or suspending an account takes effect immediately on the next Convex query or mutation without waiting for session expiry.

## Abuse reporting, moderation queue, and spam controls

Community abuse reporting and moderation live exclusively in Convex (`apps/community/convex/moderation.ts`) and extend the shared visibility (`canReadFeedbackItem`, `canReadComment`, `isAttachmentParentReadable`) and participation (`requireBoardParticipation`, `canDiscussOnFeedbackItem`, `assertNotSuspendedOnBoard`) chokepoints:

- **Member reporting (`moderation.reportContent`)**: signed-in, non-suspended members can report a published request or non-withdrawn reply with a category (`spam`, `harassment`, `off_topic`, `inappropriate`, `other`) and a required plain-text reason (`3`–`240` characters, markup rejected). Duplicate reports from the same member on an open queue item are suppressed without inflating `reportCount`. Repeated report bursts are bounded by dedicated sliding-window limits (`5` per `10` minutes per account; `30` per `10` minutes per board). A report alone never hides or removes a post.
- **Burst bounds and suspected spam review**: non-manager content creation enforces dedicated per-board sliding-window burst caps (`6` submissions or `10` comments per `5` minutes) and surfaces automated `suspected_spam` review entries in the moderation queue when short-window bursts (`4` submissions in `2` minutes or `5` comments in `1` minute), duplicate recent text, or excessive external links (`4+` URLs) are detected—without taking content down automatically.
- **Indexed moderation queue (`moderation.listQueue`, `moderation.decideQueueItem`, `moderation.moderateContent`, `moderation.setBoardSuspension`, `moderation.listBoardSuspensions`)**: indexed by board, target/source type (`submission`, `comment`, `report`, `suspected_spam`), and disposition (`open`, `dismissed`, `actioned`), with URL-synced filters on `/manage` (`?board=...&type=...&disposition=...&action=...&q=...`). Board maintainers act only on their granted boards; owners act across all boards and can also suspend or reinstate accounts across the installation (`access.setParticipantSuspension` / `moderation.setInstallationSuspension`).
- **Required reasons, concurrency, and privacy**: every moderation action (dismiss report, hide/restore request or comment, lock/unlock discussion, board or installation suspension/reinstatement) requires a plain-text reason (`3`–`240` characters), enforces optimistic concurrency (`expectedVersion` -> `version_conflict`) against competing moderator decisions, and writes actor, target, action, reason, and outcome to the restricted `auditLogs` table. Private reporter identities, report reasons, moderation notes, and audit records never appear in public queries, attachment endpoints, or notification payloads.
- **Immediate enforcement and restoration bounds**: hiding a request or comment immediately removes it from discovery (`portal.status`), board lists/ranking/search (`portal.getBoard`), similar suggestions (`portal.suggestSimilar`), direct detail and live comment subscriptions (`portal.getItem`, `comments.list`, `comments.get`), and earlier screenshot links (`/api/community-attachments/<id>` returns `404`), and blocks subsequent writes from existing sessions. Locking a discussion immediately blocks new replies, edits, and withdrawals (`discussion_locked`). Restoring hidden content never overrides a hidden parent request or an archived/unpublished board.

## Request subscriptions and consent-based email notifications

Community owns its subscription and notification pipeline in Convex (`apps/community/convex/notifications.ts`, `notificationActions.ts`, `mail.ts`, and `crons.ts`) and reuses the same replaceable `CommunityMailAdapter` (`COMMUNITY_RESEND_API_KEY` + `COMMUNITY_EMAIL_FROM`) used for email sign-in links, while keeping authentication mail strictly independent from activity notification preferences:

- **Explicit follow and cross-board management (`notifications.getItemSubscription`, `notifications.setFollowing`, `notifications.listMySubscriptions`)**: signed-in, non-suspended participants explicitly follow and unfollow requests and manage all followed requests across boards on `/following` with URL-synced board and search filters (`?board=...&q=...`). Voting never silently subscribes a voter. Subscriptions cap at `500` per account and clean up automatically when a request is deleted.
- **Per-account preferences and scoped unsubscribe links (`notifications.getPreferences`, `notifications.updatePreferences`, `notifications.inspectUnsubscribeToken`, `notifications.redeemUnsubscribeToken`, `POST /api/community-notifications/unsubscribe`)**: each account controls `emailEnabled` plus per-event toggles (`newReplyEnabled`, `statusChangeEnabled`, `releasePublishedEnabled`). Turning off activity emails never disables sign-in magic links. Outbound activity emails include 30-day hashed opaque unsubscribe tokens scoped either to that request (`scope: "request"`) or all activity updates (`scope: "all_activity"`), plus RFC 8058 `List-Unsubscribe` / `List-Unsubscribe-Post` headers. Redeeming a token on `/unsubscribe?token=...` or via one-click POST grants zero session or account access and rejects expired or tampered tokens cleanly.
- **Transactional intent, typed event path, and bounded scheduled delivery**: `enqueueNotificationEvent` writes durable `notificationEvents` inside the triggering transaction (`comments.create` for new visible replies, plus typed `status_changed` and `release_published` paths via `notifications.recordTypedEvent`), fans out follower `notificationDeliveries` in bounded batches (`50` per pass) deduplicated by `(eventKey, recipientAuthUserId)` with self-notification suppression, and dispatches in bounded scheduled action batches (`25` per pass) using a stable `Idempotency-Key` header on every retry. Right before sending, `claimDeliveryBatch` rechecks live consent (active subscription + account preferences), account and board suspension, live public visibility (board, request, and non-withdrawn public comment), and verified email status—never sending hidden or withdrawn text.
- **Failure isolation, retries, and operator monitoring (`notifications.listOperatorDeliveries`, `notifications.retryDelivery`)**: email timeouts (`15s` default), network failures, or provider outages never fail public writes. Retryable failures schedule exponential backoff up to `5` attempts (backed by a 5-minute safety-net sweep in `crons.ts` that also reclaims timed-out delivery leases and prunes expired unsubscribe tokens). Authorized installation owners and board-scoped maintainers inspect delivery counts, statuses, and redacted errors on `/manage` (filtered via `?deliveryStatus=...`) and trigger manual retries without exposing recipient email addresses or private identities.

## Duplicate consolidation and canonical resolution

Every Community request read, write, attachment check, subscription check, moderation lookup, and permalink routes through one shared canonical resolver (`apps/community/convex/canonical.ts`) paired with bounded resumable consolidation operations (`apps/community/convex/merges.ts`, `feedbackMergeOperations`, and `feedbackSubscriptionOptOuts`):

- **Within-board preview and validation (`merges.searchDestinations`, `merges.preview`, `merges.commit`, `merges.getOperation`)**: board maintainers and installation owners select a compatible canonical destination on the same board, inspect affected vote, reply, hidden-reply, attachment, follower, opt-out, and collapsed-chain counts before committing, and confirm the destination explicitly (`confirmedDestinationId`, `expectedSourceVersion`, `expectedDestinationVersion`, optional `expectedBoardVersion`, and `requestId`). Self merges (`merge_self`), cross-board merges (`merge_cross_board`), redirect cycles (`merge_cycle`), hidden or removed items (`merge_hidden`), incompatible kinds (`bug` vs non-`bug`, `merge_incompatible`), archived boards (`participation_disabled`), overlapping active merges (`merge_in_progress`), and stale versions (`version_conflict`) are rejected server-side. Retrying `merges.commit` with the same `requestId` resumes the same operation idempotently.
- **Preserved history and bounded resumable consolidation**: committing a merge atomically flips `mergedIntoFeedbackItemId` on the source item (preserving its original ID, slug, moderation records, and notification delivery history for later sync) while clearing its search text and decrementing the board's published count so lists, search, suggestions, and rankings immediately show one canonical item. Large threads consolidate across bounded resumable batches (`chains -> source_post -> comments -> votes -> followers -> finalize`, backed by a 5-minute safety-net sweep in `crons.ts`), preserving a consistent canonical view during the move. Source submissions are retained as chronological attribution entries with their submission screenshots rebound safely; moved replies keep their original IDs (`#comment-<id>` anchors), attribution, attachments, and hidden/withdrawn states without exposing hidden content. Each participant contributes at most one valid vote under the board's current voting policy (preferring the destination choice on conflict), current followers union once while honoring explicit per-request opt-outs (`feedbackSubscriptionOptOuts`) and account preferences, destination status is preserved, zero historical notification burst is emitted, and completion writes a `feedback.merge` entry to `auditLogs`.
- **Canonical redirects, chain collapse, and concurrent safety**: visiting an old duplicate permalink or `#comment-<id>` anchor resolves to the canonical item and updates the browser URL while preserving the comment hash. Merging `A -> B` and later `B -> C` collapses stored chains directly to `C`. Concurrent replies, vote changes/unvotes, unfollows/unsubscribe redemptions, and moderation actions during an in-progress merge route through the canonical resolver and active source sets so no write disappears, double counts, or leaks hidden content; notification fanout for concurrent replies on the destination pauses until follower consolidation completes so each current follower receives one next notification.

## Input bounds, write limits, and audit trail

- **Input bounds, categories, and capacity (`apps/community/convex/policy.ts`, `portal.ts`, `access.ts`, `crons.ts`)**: every text field, board slug (excluding reserved route segments such as `manage`, `api`, `admin`, and `auth`), request ID, search query, and rate-limit parameter is validated server-side for length, allowed characters, unsupported markup, and integer ranges. Submissions require a valid category configured for the target board (defaulting to `General` when a board has not configured custom categories) and never create private Kanvil tickets. Installations cap total boards at `100`, submissions enforce both per-account-per-board (`50` active items for non-managers) and per-board (`500` items) capacity caps, and owners or board maintainers can remove items (`portal.deleteFeedbackItem`, recorded in `auditLogs`) to reclaim quota and clean up associated votes in bounded batches. Public and authorized board projections (`portal.status`, `portal.getBoard`, `portal.suggestSimilar`, `portal.getItem`) share one publication check and public-only projection (public IDs, content, kind, category, status, visibility, change version, effective vote totals, `affectedCount`, computed `netScore` and `trendingScore`, the viewer's own `viewerVote`, public author display name, and timestamps—never private auth IDs, emails, or voter lists), apply visibility filters before bounding results, remain compatible with pre-upgrade documents, and support composite cursor pagination across the full board capacity without scanning all votes per page. Existing deployments can backfill legacy records in batches via `convex run portal:backfillRequestMetadata '{}'`.
- **Configurable write limits**: `installationConfig` stores installation-wide per-account (default `20` writes per `60s`) and per-board (default `100` writes per `60s`) sliding-window limits, with optional per-board overrides. Exceeding a limit rejects with structured `ConvexError` data `{ code: "rate_limited", scope: "account" | "board", retryAfterMs }`.
- **Restricted audit trail (`auditLogs`)**: records privileged ownership, grant, suspension, board, and write-limit changes with sensitive values redacted (never storing emails or bootstrap tokens). Queries apply permission, board, and action filters via Convex indexes before limiting results and support `beforeCreatedAt` cursor pagination; the Management UI renders localized whole-sentence summaries across all 21 locales.

## Screenshot attachments, defaults, and cleanup

Both the request submission composer and the discussion reply composer share one Convex File Storage upload lifecycle (`apps/community/convex/attachments.ts`, `attachmentActions.ts`, `imageSanitizer.ts`, and `apps/community/src/components/screenshot-uploader.tsx` / `screenshot-gallery.tsx`). Community never calls private Kanvil's attachment API and never issues permanent public Convex Storage URLs.

### Validation, sanitization, and default limits

| Setting                 | Default                                                                    | Enforcement                                                                                                                                                                                                                                                                       |
| ----------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Allowed formats         | `image/png`, `image/jpeg`, `image/webp`                                    | Verified by claimed MIME type, magic bytes, container boundaries, and full `sharp` pixel decode. Animated images, SVG, HTML, scripts, and trailing polyglot payloads are rejected.                                                                                                |
| Max file size           | `5 MiB` (`5,242,880` bytes)                                                | Checked before upload, on `_storage` metadata, and after re-encoding.                                                                                                                                                                                                             |
| Max dimensions / pixels | `4096 × 4096` px, `16,777,216` total pixels                                | Checked before and after EXIF orientation; prevents decompression bombs.                                                                                                                                                                                                          |
| Metadata removal        | Always stripped                                                            | Images are decoded to raw sRGB pixels in a Node.js Convex action (`sharp`, declared in `apps/community/convex.json` `node.externalPackages`) and re-encoded into canonical PNG, JPEG, or WebP with zero EXIF, GPS, XMP, ICC, or text chunks. Raw uploads are deleted immediately. |
| Per-parent limit        | `4` screenshots per submission, `4` per comment                            | Checked atomically when binding staged uploads on `portal.submitFeedback` and `comments.create`.                                                                                                                                                                                  |
| Accessible alt text     | Up to `240` characters                                                     | Validated server-side for bounds and unsupported markup; rendered on thumbnails and the keyboard-accessible lightbox.                                                                                                                                                             |
| Staging TTL             | `30` minutes                                                               | Staged uploads (`stagedUploads`) are private and owner-bound, expire after 30 minutes, and bind at most once (`consumed`) to an authorized write.                                                                                                                                 |
| Per-account quotas      | `12` pending staged uploads, `100` live attachments, `100 MiB` total bytes | Checked on `attachments.beginUpload`, `attachments.completeFinalization`, and atomic binding.                                                                                                                                                                                     |

### Visibility-checked delivery and access withdrawal

- Sanitized bytes are served exclusively through the Convex HTTP action at `<CONVEX_SITE_URL>/api/community-attachments/<attachmentId>` (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: cross-origin`).
- Private staged previews at `<CONVEX_SITE_URL>/api/community-attachments/staged/<stagedUploadId>` require an authenticated, non-suspended session matching the staging owner and an unexpired `ready` record.
- Every attachment read re-runs the live parent visibility check (`canReadFeedbackItem` / `canReadComment`, plus `!isCommentWithdrawn`). Unpublishing or archiving a board, hiding or removing a submission, or hiding or withdrawing a comment immediately returns `404` for unauthorized viewers and stale URLs.

### Automatic and manual cleanup

- Discarding a staged upload (`attachments.discardStagedUpload`), withdrawing a comment (`comments.withdraw`), or deleting a feedback item (`portal.deleteFeedbackItem`) immediately unlinks attachment records and deletes their Convex File Storage objects only when no other live attachment or active staging record still references the same `storageId`.
- `apps/community/convex/crons.ts` runs `internal.attachments.reclaimExpiredAndOrphaned` every `15` minutes in bounded batches (`64` per pass) to remove expired staging rows, orphaned or soft-deleted attachment records, and queued unreferenced storage objects without deleting shared live references.
- Operators can trigger a cleanup pass manually against a deployment:
  ```sh
  # Self-hosted (with CONVEX_SELF_HOSTED_URL and CONVEX_SELF_HOSTED_ADMIN_KEY exported)
  pnpm --filter @kanvil/community exec convex run attachments:reclaimExpiredAndOrphaned '{}'

  # Managed Convex Cloud production
  pnpm --filter @kanvil/community exec convex run --prod attachments:reclaimExpiredAndOrphaned '{}'
  ```
