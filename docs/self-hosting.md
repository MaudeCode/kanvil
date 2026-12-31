# Self-hosting

Kanvil runs as one application service and PostgreSQL 18. Tickets, comments, authentication, durable events, and attachment bytes live in PostgreSQL. PocketID is optional; local login remains available alongside OIDC, GitHub, Google, Discord, and emailed codes.

## Install from npm

Requires Node `>=24.22.0 <25` and a PostgreSQL 18 server. The package includes the backend, built web app, and schema migrations; pnpm and a source checkout are unnecessary.

```sh
npm install --global @maudecode/kanvil
mkdir kanvil-instance
cd kanvil-instance
kanvil configure --production https://kanvil.example.com
```

`configure` creates a mode-600 `.env` in the current directory and refuses to overwrite it. Edit `DATABASE_URL` to point at your PostgreSQL database, using a role that owns the database and can run schema migrations. For a PostgreSQL service on the same host, an administrator can create it with `createuser --pwprompt kanvil` and `createdb --owner=kanvil kanvil`. Set `DATABASE_URL=postgres://kanvil:URL_ENCODED_PASSWORD@127.0.0.1:5432/kanvil` and `HOST=127.0.0.1` in `.env`. The generated `POSTGRES_PASSWORD` belongs to the Compose path; use the password you assigned to the standalone database role instead.

```sh
kanvil start
```

Run from the instance directory so the CLI reads its `.env`. Startup defaults to production mode and applies migrations before listening. `kanvil migrate` applies migrations without starting HTTP; `kanvil recover --email admin@example.com` prompts privately for a replacement local password. `kanvil --version` reports the installed package version. Use a service manager to keep the process running, with the instance directory as its working directory and the absolute path from `command -v kanvil` as its executable. Run it as an unprivileged account that can read the configuration.

For an upgrade, back up PostgreSQL and `.env`, stop the service, install the desired version with `npm install --global @maudecode/kanvil@VERSION`, then restart from the same instance directory. `@latest` selects the latest stable release. Keep the same database URL and authentication secret. See the standalone backup instructions below before upgrading.

## Install the published Docker image

Install Docker with Compose. No Node installation or source checkout is required. In an empty instance directory, download `compose.yml` from the [release's tagged source](https://github.com/MaudeCode/kanvil/tags). Replace `X.Y.Z` with a published version:

```sh
kanvil_version=X.Y.Z
curl -fL "https://raw.githubusercontent.com/MaudeCode/kanvil/v${kanvil_version}/compose.yml" -o compose.yml
```

Create `.env` with an HTTPS origin and independent secrets:

```sh
umask 077
cat > .env <<EOF
KANVIL_URL=https://kanvil.example.com
POSTGRES_PASSWORD=$(openssl rand -hex 32)
BETTER_AUTH_SECRET=$(openssl rand -hex 48)
KANVIL_SETUP_TOKEN=$(openssl rand -hex 32)
KANVIL_IMAGE=ghcr.io/maudecode/kanvil:latest
EOF
docker compose pull
docker compose up -d --wait
```

The image supports Linux amd64 and arm64. Replace `latest` with a release version such as `0.1.0`, or pin `ghcr.io/maudecode/kanvil@sha256:YOUR_DIGEST` for an immutable deployment.

To run unreleased code from `main`, opt in explicitly. `ghcr.io/maudecode/kanvil:experimental` follows the newest `main` commit that passed CI; `ghcr.io/maudecode/kanvil:experimental-FULL_COMMIT_SHA` names one such commit and never changes. Experimental builds are not releases: they can carry unfinished features and migrations that a later stable release does not undo, so back up first and do not move an instance from experimental back to an older stable version. Stable tags and `latest` never point to an experimental build, and Renovate's default Docker versioning does not offer experimental tags to stable consumers:

```sh
KANVIL_IMAGE=ghcr.io/maudecode/kanvil:experimental-0123456789abcdef0123456789abcdef01234567
```

The app binds to loopback port 5180; change the host port with `KANVIL_PORT`. Set up the HTTPS reverse proxy below before opening the site. The application runs as the `node` user with a read-only root filesystem and temporary `/tmp`. Its health check verifies database connectivity. PostgreSQL storage is kept in the `postgres-data` volume. `docker compose down` retains that volume; removing volumes deletes instance data.

For source builds, use the repository's Node/pnpm versions and run:

```sh
pnpm install --frozen-lockfile
pnpm configure --production https://kanvil.example.com
docker compose -f compose.yml -f compose.build.yml up -d --build --wait
```

Keep both `-f` arguments on subsequent Compose operations for a source-built instance.

## First owner and configuration

Open the site, enter `KANVIL_SETUP_TOKEN` from your private configuration, and create the owner account. Setup closes after the first account exists. Create additional accounts in Administration → Users, then grant workspace access from the account detail sheet or workspace settings. Projects can inherit workspace roles or keep explicit private membership. Existing projects stay private when upgrading; see [workspaces](workspaces.md). Remove the setup token from configuration after onboarding if desired.

Retain `.env` securely. `BETTER_AUTH_SECRET` is required to read encrypted authentication state after restoration. It also encrypts saved integration credentials. Changing it is a deliberate credential rotation, not a routine upgrade. Both install paths serve the web app, API, MCP, and realtime at the same origin.

## HTTPS and streaming

Serve Kanvil at its own origin. A Caddy example is:

```caddyfile
kanvil.example.com {
    reverse_proxy 127.0.0.1:5180
}
```

With nginx, forward the original host and protocol, turn off response buffering for SSE, and allow persistent streaming connections:

```nginx
location / {
    proxy_pass http://127.0.0.1:5180;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 1h;
}
```

Keep `KANVIL_URL` equal to the public HTTPS origin. Add `KANVIL_TRUSTED_ORIGINS` only for additional browser clients you explicitly operate. Web, API, MCP, login, consent, and realtime use the same application origin. No separate message broker or search service is required.

Signed-in sessions and MCP OAuth clients may make `KANVIL_SESSION_WRITE_LIMIT` write requests per minute (120 by default) before receiving `429 rate_limited`. This counter is per application process.

API keys have a separate limit of 600 requests per minute per key across HTTP and MCP. Set `KANVIL_API_KEY_RATE_LIMIT_ENABLED=false` in `.env` and restart the server (with Compose, `docker compose up -d app`) to disable that limit for every existing and new API key. Restore `true` to enforce it again. This setting does not change session, MCP OAuth, or sign-in limits, and key expiration, revocation, scopes, and account permissions still apply.

Set `KANVIL_CLAIM_MAX_LEASE_SECONDS` in `.env` to change the maximum initial or renewed worker claim lease. The default is `86400` (24 hours); valid values are integers from `30` to `2147483647` seconds. Restart the server after changing it; with Compose, run `docker compose up -d app`. Omitting `leaseSeconds` requests 300 seconds, capped by this setting. Lowering the setting does not shorten existing claims, but their next renewal must use the new maximum. Expired claims can be explicitly recovered by callers with claim scope and ticket write permission after confirming the old worker stopped, without administrator intervention. A worker can pass `reschedule: true` and the current `expectedVersion` to recovery, then acquire a new claim, without needing a human to reset the ticket. Revoking a credential does not itself clear its claim; after stopping the worker, a project manager with admin scope can explicitly pass `cancelActive: true` to cancel live ownership immediately, including alongside version-checked rescheduling.

Each application process opens at most `KANVIL_DATABASE_POOL_MAX` (default `10`, minimum `2`) PostgreSQL connections for API, MCP, and authentication work, `KANVIL_INTEGRATION_POOL_MAX` (default `4`) for integration receipts, instance settings, background sync, and account guards, and one realtime `LISTEN` connection: 15 by default. Connections open on demand and close after 30 seconds idle. A request that waits longer than `KANVIL_DATABASE_ACQUIRE_TIMEOUT_MS` (default `30000`) for a free connection fails instead of queueing forever. Keep the sum for every process below PostgreSQL's `max_connections` with room for backups and administration; `pg_stat_activity` lists the connections as `kanvil`, `kanvil-integration`, and `kanvil-realtime`. Restart the server after changing these settings.

## Rolling updates

Several copies of Kanvil can share one PostgreSQL database, so an update can start the new copy before it stops an old one. Keep uploaded files in PostgreSQL or S3, which every copy reaches, and give a stopping copy a few seconds before it receives `SIGTERM`, so that the proxy stops choosing it first.

The new copy migrates the database while an old one still serves. Most migrations only add to the schema. When one breaks a request on the old copy, that copy commits nothing and answers `421 outdated_copy`. Configure the proxy to send a request that got a `421` again, writes included, until the new copy takes it: about 40 tries, up to a second apart. Retry no other status this way, because Kanvil uses `421` only for this. The proxy must buffer a request body to repeat it, and a larger one fails with the `421`. Without this rule, requests can fail for the seconds until the old copy stops.

## PocketID / OIDC

Create a confidential OIDC client in PocketID, enable PKCE, and register:

```text
https://kanvil.example.com/api/auth/callback/oidc
```

Set all three values together in `.env`, then recreate the app:

```dotenv
OIDC_DISCOVERY_URL=https://identity.example.com/.well-known/openid-configuration
OIDC_CLIENT_ID=your-client-id
OIDC_CLIENT_SECRET=your-client-secret
OIDC_NAME=PocketID
```

Sign in locally and explicitly link PocketID from account settings. The provider email must be verified but may differ from your local email. Linking preserves your local account, email, permissions, and password. Public signup and implicit account linking are closed. Use HTTPS for the provider, including native sign-in; the Expo integration requires it. The provider's ID-token signature is verified. For a private certificate authority, add a `compose.override.yml` pointing at its public certificate:

```yaml
services:
  app:
    environment:
      NODE_EXTRA_CA_CERTS: /certificates/identity-ca.pem
    volumes:
      - ./identity-ca.pem:/certificates/identity-ca.pem:ro
```

Native devices must also trust that authority. Never mount the authority's private key.

To skip the sign-in choice on the web, set `OIDC_AUTO_REDIRECT=true` (default `false`). A signed-out visit then goes straight to the OIDC provider and returns to the page it opened, including ticket links and their query parameters. The setting changes nothing without the three OIDC values, never selects GitHub, Google, or Discord, and leaves provisioning, password sign-in policy, setup, invitations, emailed links, OAuth consent, and the native apps as they are.

`https://kanvil.example.com/login?manual` always shows every permitted sign-in method; use it for local accounts and when the provider is down. After signing out, cancelling at the provider, or a failed sign-in, the browser tab shows that choice with a retry instead of redirecting again; a successful sign-in turns the redirect back on for the tab.

## GitHub, Google, and Discord

Each built-in provider turns on when both of its values are set, and appears on the web and native sign-in screens and in account settings in that order, after the OIDC provider. Register the matching callback URL with each provider's OAuth app:

```text
https://kanvil.example.com/api/auth/callback/github
https://kanvil.example.com/api/auth/callback/google
https://kanvil.example.com/api/auth/callback/discord
```

```dotenv
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
DISCORD_CLIENT_ID=
DISCORD_CLIENT_SECRET=
```

These providers only sign in accounts that linked them: sign in another way, then link the provider in account settings. They never create an account or claim one with the same email, whatever **Automatically create users from SSO** says, and the provider must have verified the email. GitHub and Google sign-in uses state and PKCE; Discord uses state. Google's ID token is checked against Google's signing keys, issuer, audience, and age, and posted ID tokens are refused.

## Email codes and password reset

With `SMTP_URL` and `SMTP_FROM` set and password sign-in enabled, the sign-in screens offer **Email me a sign-in code** and **Forgot password?**. Both email a six-digit code and a link that opens the page the request started on, such as an invitation, with that code filled in. A code works once, expires after 10 minutes, and is discarded after three wrong attempts. Asking again while a code is valid mails the same code and restarts its 10 minutes, so a resend never invalidates a code already received; codes are stored encrypted with `BETTER_AUTH_SECRET`. Codes reach existing, enabled accounts only: an unknown, disabled, or deleted address gets the same answer and no email, and each address receives at most three codes per 15 minutes per application process (an email the relay refuses does not count). Resetting a password signs out every session of the account. Deleting an account or changing its address discards its outstanding codes, and an account under a ban cannot use a code, whenever it was issued.

The first code sign-in to an account whose email was never verified removes the account's password, linked providers, and sessions before signing in, so access that predates proof of the mailbox does not carry over. Accounts created by an administrator start unverified; a password reset verifies the email without removing anything.

Better Auth also limits these endpoints per client IP when `NODE_ENV=production` (three requests per minute for sending codes). Behind a reverse proxy, forward the client address in `X-Forwarded-For`.

## Instance administration

Administrators can edit the instance name and description, manage accounts, review every workspace with its administrators and member/project counts (Administration → Workspaces) and manage its members without joining it, and configure local/S3 file storage, PostgreSQL/Elasticsearch search, and PostgreSQL/RabbitMQ event delivery in Administration. See [optional infrastructure](infrastructure.md) for deployment variables, adapter interfaces, recovery behavior, and S3 backup requirements. OIDC, public URL, and push credentials remain deployment settings.

## Optional outbound notifications

People can add notification channels in Settings → Notifications (ntfy, Gotify, a signed webhook, or email), and project administrators can send ticket activity to Slack, Discord, Mattermost, Telegram, or a signed webhook from Project settings → Integrations. Nothing is sent until someone configures a channel or destination; see [the API reference](api.md#notification-channels-and-project-destinations) for routing, signing, retries, and health.

- Email channels need an SMTP relay: set `SMTP_URL` (for example `smtp://user:password@mail.example.com:587`, or `smtps://` for implicit TLS) and `SMTP_FROM` (for example `Kanvil <kanvil@example.com>`). Without them the email option is hidden.
- Outbound HTTP refuses loopback and private-network addresses. Set `KANVIL_DELIVERY_ALLOW_PRIVATE=true` when channels must reach services on your own network, such as a LAN ntfy or Gotify. Only enable it when everyone who can add a channel or destination may reach those hosts.
- Project administrators can also connect GitHub, Gitea, and GitLab repositories under Project settings → Integrations. The code host must reach `KANVIL_URL` to deliver webhooks; set `KANVIL_GITHUB_API_URL` for GitHub Enterprise Server. Gitea and GitLab connections name their own instance URL; a self-managed instance on a loopback or private address also needs `KANVIL_DELIVERY_ALLOW_PRIVATE=true`. See [repository connections](api.md#repository-connections).
- Workspace writers can import Linear teams, Jira, Plane, and Kaneo projects, and Trello and PLANKA boards with their own credentials, which are never stored. The server must reach `api.linear.app`, `api.trello.com`, or the tracker's site; a self-hosted Jira, Plane, PLANKA, or Kaneo on a private network needs `KANVIL_DELIVERY_ALLOW_PRIVATE=true`. Plane and Kaneo limit requests per minute, so reading a large project can take minutes: let a reverse proxy keep `/api/v1/workspaces/*/imports/source` open that long. See [export and import](api.md#export-and-import).
- Channel and destination settings and repository tokens and webhook secrets, including signing secrets, are encrypted with a key derived from `BETTER_AUTH_SECRET`. Keep that secret with your backups; without it the saved settings cannot be decrypted and must be entered again.

## Optional mobile push

Set `KANVIL_PUSH_ENABLED=true` to enable the Expo push transport. If the Expo project has push access-token security enabled, also set its server-held `EXPO_ACCESS_TOKEN`. Recreate the app after changing configuration. A signed mobile build must contain the public Expo project ID and have APNs/FCM credentials configured; see [mobile setup](mobile.md). Accounts opt in through Settings and register each device separately.

Push is disabled by default. Setting `KANVIL_PUSH_ENABLED=false` again also stops sends to devices registered earlier; their queued notices end as `push_disabled`. Ticket storage, login, Inbox, realtime, and MCP work without Expo services. Push messages use a generic update or mention notice and ticket identifiers, without ticket titles, descriptions, comments, or evidence. The database outbox commits with each subscribed event, checks current account/project/session/subscription access before every send (a mention needs no subscription), retries failures, and checks Expo receipts. Expired login sessions and explicit session revocation remove their device registrations. A failed or interrupted transport may deliver duplicates; queued notices expire after one day. Delivery status is available in the `deliveries` table. Backups contain device tokens, so protect them alongside authentication state.

## Optional app links

Set `KANVIL_IOS_APP_IDS` to the signed iOS app's identifiers, comma-separated, each as `<team ID>.<bundle ID>` (for example `ABCDE12345.dev.kil.kanvil`). The server then answers `/.well-known/apple-app-site-association`, which lets a build that names this host in `KANVIL_LINK_HOSTS` open the instance's ticket, project, Inbox, My work, and Search links; see [mobile links](mobile.md#links). Apple's CDN fetches that file, so it must be reachable from the internet over HTTPS without a redirect, even when the rest of the instance is private. Without the setting the path returns 404 and links open in the browser.

## Backup

For a published Docker installation, run from the instance directory:

```sh
umask 077
docker compose exec -T db pg_dump -U kanvil -d kanvil --format=custom > /secure/location/kanvil.dump
```

Use a new output filename and check that `pg_dump` succeeds before treating it as a backup. Replace `kanvil` after `-d` if `KANVIL_DATABASE` differs. For npm installations, use PostgreSQL 18 client tools against the configured database:

```sh
umask 077
pg_dump --host=127.0.0.1 --username=kanvil --dbname=kanvil --format=custom --file=/secure/location/kanvil.dump
```

Supply authentication through a protected `.pgpass` or a password prompt. Keep `.env` and any external S3 backups alongside the database backup. For a source checkout, the existing wrapper refuses to overwrite backup files:

```sh
pnpm backup --output /secure/location/kanvil.dump
```

The command uses the PostgreSQL tools inside the database container to create a consistent custom-format archive. It includes locally stored attachment/photo bytes, pending external uploads, authentication tables, and encrypted integration settings. Completed S3 uploads need a separate backup of each referenced bucket. The output is private and existing files are never overwritten. Keep the original instance configuration, especially `BETTER_AUTH_SECRET`, securely with your backup. Copy backups off the application host using your normal protected backup storage.

## Restore without replacing the original database

Stop the application before switching databases. For a published Docker install:

```sh
docker compose stop app
docker compose exec -T db createdb -U kanvil kanvil_restored
docker compose exec -T db pg_restore -U kanvil -d kanvil_restored --exit-on-error --single-transaction < /secure/location/kanvil.dump
```

For npm, stop the service, create an unused database with `createdb --host=127.0.0.1 --username=kanvil kanvil_restored`, then run `pg_restore --host=127.0.0.1 --username=kanvil --dbname=kanvil_restored --exit-on-error --single-transaction /secure/location/kanvil.dump`. Change `DATABASE_URL` in the instance `.env` to the restored database, retain the original authentication secret, and restart the service. A failed restore leaves the new target available for inspection; keep the original database.

For the source wrapper, restore into a new, unused database name:

```sh
pnpm restore --file /secure/location/kanvil.dump --database kanvil_restored
```

The command refuses existing databases and restores in a single transaction. If it fails, the newly created target remains available for inspection; the previous database is retained. After a successful restore, set `KANVIL_DATABASE=kanvil_restored` in `.env`, retain the original authentication secret, and switch the application:

```sh
docker compose up -d --no-deps --wait app
```

Check login, tickets, attachment downloads, and consumer access before deleting any old database. Compose constructs the runtime `DATABASE_URL` from `POSTGRES_PASSWORD` and `KANVIL_DATABASE`; the `DATABASE_URL` entry in `.env` is also available for standalone Node operations. Use `COMPOSE_PROJECT_NAME` consistently if you operate multiple Compose instances.

## Authentication policy

Administration → Authentication controls **Email and password sign-in** and **Automatically create users from SSO** independently. Defaults keep password sign-in enabled and SSO provisioning disabled. Public email signup is always closed. Changes apply to subsequent authentication requests without restarting; sessions and scoped credentials keep their existing lifecycle.

Disabling password sign-in also turns off email codes and password reset. Before disabling it, configure OIDC and explicitly link the acting administrator's provider account in User settings. A binding must match the configured provider's issuer and client ID; relink the administrator after changing either. New SSO users require a provider-verified email and receive the ordinary user role with no workspace or project membership. A matching local email requires explicit account linking. Existing linked users can sign in with provisioning disabled. While password sign-in is disabled, users must retain at least one binding for the configured provider; enable password sign-in before unlinking the last one.

## Account recovery

A host operator can replace an existing account's local password:

```sh
docker compose exec app node dist/recover.mjs --email admin@example.com
```

The password is entered privately. For local source development, use `pnpm account:recover --email admin@example.com`. The command uses Better Auth's password format and revokes that account's sessions. Its role, linked OIDC account, and API credentials are retained. Revoke agent credentials separately if an account was compromised. A deleted account cannot be recovered: its tombstone has no address to match. Passwords are never accepted as command-line arguments.

Password recovery alone does not enable password sign-in. If the IdP is unavailable, a host operator can recover an active administrator and explicitly re-enable password sign-in with `--enable-password-sign-in` on the same recovery command. For example, `pnpm account:recover --email admin@example.com --enable-password-sign-in` for source development, or append that flag to the Docker command above. This updates the persisted policy and revokes the recovered account's sessions atomically, without restarting. Sign in locally, repair the deployment's OIDC settings, verify linking and SSO login, then disable passwords again in Administration. Keep host access and an active local administrator recovery account available.

## Updates and validation

Back up first and review changes. For published images, set the desired `KANVIL_IMAGE` in `.env`, then run `docker compose pull app` and `docker compose up -d --no-deps --wait app`. Source builds use `docker compose -f compose.yml -f compose.build.yml up -d --build --wait`. Startup applies the committed schema migrations under a database advisory lock. Database migrations and the application version should be upgraded together. Restore a backup into a new database if an incompatible database change requires rollback.

`pnpm test:docker` builds the image and starts an isolated Compose instance with generated test secrets. A real browser creates an owner, project, and ticket; the official MCP client connects; then the test recovers the account, backs up and restores into a new database, and verifies sessions, scoped credentials, tickets, and original attachment bytes. It also checks that existing backup files and databases are refused. Its containers and test volumes are removed afterward.

For standalone Node hosting, run `pnpm build`, provide the same configuration through the environment, and run `NODE_ENV=production pnpm --filter @kanvil/server start`. Use a PostgreSQL 18 service you operate and include its database in your backup process. The Docker backup/restore commands target the Compose database service.

Project icon rendering uses a bundled offline Lucide collection through Iconify. It does not require an external icon API. Icon license notices are served at `/third-party-icons.txt`; Kanvil remains MIT licensed.
