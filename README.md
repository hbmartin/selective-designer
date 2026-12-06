# Selective Designer

Place selected products and materials into an architect's image, render the edits on several image models, and choose between the results.

Selective Designer is a TanStack Start application in TypeScript: React and a Konva canvas editor in the browser; server functions, Drizzle on PostgreSQL, Better Auth and durable workflows on the server. Renders, background removal and region detection are done by hosted image models.

| To learn about | Read |
| --- | --- |
| The words the product uses | [GLOSSARY.md](GLOSSARY.md) |
| What is being built and why | [docs/product](docs/product) |
| Decisions and their reasons | [docs/adr](docs/adr) |
| How the code is organised, and the rules for changing it | [AGENTS.md](AGENTS.md), [docs/strict-modular-monolith.md](docs/strict-modular-monolith.md) |
| Which test to write and how to run it | [TESTING.md](TESTING.md) |
| Uploads, rate limits and the security risk register | [docs/security-upload.md](docs/security-upload.md), [docs/security-rate-limiting.md](docs/security-rate-limiting.md), [docs/security-risk-register.md](docs/security-risk-register.md) |

## Requirements

- [Node.js](https://nodejs.org) 24.x
- [pnpm](https://pnpm.io/) 11 (the exact version is pinned in `package.json`; `corepack enable` installs it)

Nothing else. There is no Docker, no database to install and no storage server to run ([ADR 0011](docs/adr/0011-no-containers-outside-production.md)).

## Setup and run

```bash
cp .env.example .env
# Run this and set AUTH_SECRET in .env to the generated value.
openssl rand -base64 32
pnpm install
pnpm dev               # http://localhost:3000
```

`pnpm dev` starts the app and everything it needs:

| Part | Locally | In production |
| --- | --- | --- |
| Database | PGlite, a PostgreSQL that runs inside `pnpm dev`. Data is kept in `.local-database/`. It is migrated on every start and seeded when first created. | PostgreSQL (Neon) |
| Object storage | A folder, `.local-storage/`, served by the app with signed, expiring URLs (`STORAGE_MODE=filesystem`). | A private S3-compatible bucket (`STORAGE_MODE=s3`) |
| Image models | Fakes that return deterministic results at once, with no network calls and no cost (`PROVIDER_MODE=fake`). | fal.ai and Black Forest Labs (`PROVIDER_MODE=live`) |
| Sessions | Memory of the dev server: you are signed out when it restarts. | Redis (required) |

The seed creates two accounts, `admin@e2e.local` and `user@e2e.local`. Both use the password `local-development-only-password` unless `SEED_ACCOUNT_PASSWORD` is set.

Useful commands:

```bash
pnpm db:reset    # Delete the local database; the next `pnpm dev` recreates and seeds it
pnpm db:ui       # Browse the local database in Drizzle Studio
pnpm db:generate # Create a migration after changing a Drizzle schema file
pnpm auth:password create person@example.com "Person" user   # Add an account
```

Commands that need the database (`db:*`, `auth:password`, `rendering:cleanup`, `segmentation:cleanup`, `accounting:reconcile`) share an on-demand PGlite process for this checkout. The database stops after the last command or dev server releases its lease.

The local database owner and its migration and seed commands write their output to `.local-database/owner.log`. The next owner moves that file to `.local-database/owner.log.1`. A start that fails before the owner takes over keeps its output in `.local-database/failed-start.log` instead. Startup failures name the log to read and report a short excerpt when available. A second stop signal ends an owner whose shutdown is stuck.

The local database and its ownership listener bind to loopback ports `54330` and `54331`. A second checkout fails clearly while the first owns those ports. If first-time seeding was interrupted, the next start retries it. If an older, unmarked database has no seed accounts, run `pnpm db:seed`.

To use a real PostgreSQL instead, set `DATABASE_URL` to it. To call real models locally, set `PROVIDER_MODE=live`, both model keys and `STORAGE_MODE=s3` with a bucket: the providers download their inputs by URL and cannot reach a folder on your machine.

Editor settings: copy `.vscode/settings.example.json` to `.vscode/settings.json`, or `.zed/settings.example.json` to `.zed/settings.json`.

## Verification

```bash
pnpm format:changed  # Format the files you changed
pnpm check           # Static checks: format, lint, types, architecture, test layering, security, audit
pnpm test            # Unit, browser-component, architecture/security and PGlite integration tests
pnpm test:e2e        # Playwright journeys through the running app
pnpm test:e2e:visual # Screenshot comparison in Chromium (local only)
pnpm test:property   # Focused property/invariant tests
pnpm verify          # Pre-merge gate: check, test and a production build
pnpm verify:task     # The same checks with timestamped logs; add --visual, --e2e-chromium or --build
```

After a code change run `pnpm format:changed && pnpm check && pnpm test`. `pnpm verify:task` writes its logs under `test-results/task-verification/`. See [AGENTS.md](AGENTS.md) and [TESTING.md](TESTING.md) for which test proves what.

### End-to-end tests

Playwright starts its own server with a fresh in-memory database, an empty storage folder and fake models, so the tests need nothing running and leave your development data alone. The server migrates and seeds before serving.

```sh
pnpm test:e2e                    # Every browser
pnpm test:e2e --project=chromium # Chromium only, as CI runs it
pnpm e2e:ui                      # Pick tests and watch them run
```

`tests/e2e/core-journey.spec.ts` walks the whole product: create a design, add a mood board item, select a region, render with every model and mark a result preferred.

Visual regression tests run on your machine only; their baselines depend on local font rendering. Update them with `pnpm test:e2e:visual:update` and say why in the change.

## Live checks before a deploy

Local development and CI never touch a real PostgreSQL, a real bucket or a real model. Three commands do, and are run by hand before deploying a change in the area they cover. None of them is part of `pnpm verify` or CI.

| Check | Run it when you changed | Command |
| --- | --- | --- |
| Native PostgreSQL | Locking, transactions, migrations, recovery, raw SQL, the database driver | `RECOVERY_TEST_DATABASE_URL=… pnpm test:integration:postgres` |
| Object storage contract | The storage port or the S3 adapter, bucket settings | `pnpm test:storage:s3` |
| Model smoke | A model adapter, masks, prompts | `pnpm smoke:model <model-id> --live` |

**Native PostgreSQL.** PGlite runs every connection in one session, so row locks and advisory locks never contend there. Point `RECOVERY_TEST_DATABASE_URL` at a direct (not pooled) connection to a disposable database whose name starts with `selective_designer_recovery_test_`, for example a Neon branch or a local PostgreSQL. Every table in it is truncated. Do not point it at shared data.

```sh
RECOVERY_TEST_DATABASE_URL=postgres://USER@HOST/selective_designer_recovery_test_1 \
  pnpm test:integration:postgres
```

**Object storage contract.** One suite defines what every storage adapter must do. `pnpm test` runs it against the filesystem and fake adapters; `pnpm test:storage:s3` runs it against the bucket in your `S3_*` settings. Use a test bucket: the suite writes and deletes objects.

**Model smoke.** `pnpm smoke:model <model-id>` writes a synthetic source, reference, provider mask when applicable, and request preview under `test-results/smoke-model-*`. Model IDs are `krea-3`, `flux-3-image`, `ideogram-4-5`, and `gpt-image-2`. To submit one paid request, configure `PROVIDER_MODE=live`, provider keys, and private HTTPS object storage, then add `--live`. The script uploads only synthetic images under the bucket's `smoke-model/` prefix and gives the provider short-lived signed URLs. Set a lifecycle policy on this prefix or clean it up after testing. Review the source and output side by side for target placement, framing, and changes outside the target. The script saves the result, elapsed time, and available cost data locally.

## Auth Route Freshness

Authenticated route guards live in TanStack Router `beforeLoad` hooks on the protected layout routes. The guards share the `auth.currentSession` query through router context so SSR requests and concurrent route checks use one sanitized session read.

Freshness differs by route:

* `/manager` passes `requireFresh: true` to `requireAuthenticatedRouteOrForbidden`. Client navigations always refetch the current session before allowing the manager shell, so revocation, sign-out, and role changes are observed before privileged manager UI renders.
* `/app`, `/login`, and `/onboarding` use the default session freshness. On SSR they fetch from the request context; on the client they may reuse the current-session query cache when it already has a value, and fetch when it does not. Auth boundary actions such as sign-in, onboarding completion, and sign-out clear or refresh the session cache and invalidate the router so the relevant `beforeLoad` hook reruns.

Use `requireFresh: true` for protected routes whose UI or loaders must observe authorization changes before render. The default cached session path is acceptable for lower-risk route transitions where avoiding an extra client fetch is preferred.

## Observability

The app uses OpenTelemetry for traces, metrics, and server-emitted logs, with Sentry kept for rich error tracking. Browser telemetry must stay same-origin:

* Browser OTel traces and metrics are exported with OTLP/HTTP protobuf to `/api/telemetry/otel/v1/traces` and `/api/telemetry/otel/v1/metrics`.
* Browser Sentry sends errors only, disables browser tracing, and uses the `/api/telemetry/sentry-tunnel` tunnel.
* Frontend logs are batched to `/api/telemetry/logs`; production source should use `frontendLogger` instead of `console.*`.
* Browser fetch instrumentation only propagates `traceparent` and `baggage` to same-origin requests and ignores `/api/telemetry/*`.
* Server OTel exports to `OTEL_COLLECTOR_URL` when configured. A collector bearer token requires a URL. `TELEMETRY_REQUIRE_AUTH=true` requires a session for OTLP forwarding. Without a collector, the proxy returns 204 without looking up a session or reading the body. An enabled local SQLite sink records the signal and outcome. Set `VITE_OTEL_BROWSER_ENABLED=false` to stop browser exports.
* Server and workflow Sentry prefer `SENTRY_DSN` and fall back to `VITE_SENTRY_DSN`. Leave both unset or blank to disable server and workflow reporting. Server telemetry keeps user attribution scoped to each request.
* Server and workflow logs default to `error` in production, which filters intermediate warnings. Warnings admitted by `LOGGER_LEVEL` use best-effort batching when OTel is configured. The ordinary OTLP log exporter defaults to a ten-second timeout. Set `OTEL_EXPORTER_OTLP_LOGS_TIMEOUT` or the shared `OTEL_EXPORTER_OTLP_TIMEOUT` in milliseconds to override the exporter timeout. The batch processor independently stops waiting for export after 30 seconds.
* Terminal unresolved diagnostics attempt configured OTel and Sentry delivery once per sink within a separate five-second deadline. Failed preparation or missing or failed delivery produces one sanitized console record. With invalid logger configuration, diagnostic reporters write one `telemetry.logger_config_invalid` notice per process and send each terminal event only to the console. The default Nitro Node server and Vercel can retain upload diagnostics through the request's `waitUntil` while the response returns. When the hook is absent or registration fails, the upload writes one sanitized console record immediately. Sentry groups terminal issues by event name. Set `LOGGER_CONSOLE_MIRROR=true` to also mirror successful exports.

The telemetry layer derives Query and mutation operation names from static TanStack Query key segments, such as `design.getAll`. Dynamic key values are hashed before becoming attributes; raw dynamic values are only exposed in localhost/debug mode. Route loaders and `beforeLoad` guards are wrapped with route-level spans so navigation time, guard time, loader time, and Query time can be separated.

TanStack Query retry policy is intentionally bounded: queries retry transient/network and 5xx-style failures up to two times, do not retry numeric 4xx client errors, and mutations do not retry by default. Keep query keys aligned with `validateSearch` and `loaderDeps` for routes that read search params.

No Collector ships with the repository. To look at telemetry locally, leave `OTEL_LOCAL_SQLITE_ENABLED=true`: signals and their outcomes are recorded in `.telemetry/telemetry.sqlite`. To forward them, run any OTLP/HTTP collector and set `OTEL_COLLECTOR_URL` (for example `http://localhost:4318`). Production browser CSP should not need Sentry, Honeycomb, or Collector origins in `connect-src`; browser traffic goes through the app proxy routes. Rate limits on those routes are described in [docs/security-rate-limiting.md](docs/security-rate-limiting.md).

TypeScript is configured for ES2024 syntax. The Vite browser build target stays on the evergreen baseline (`baseline-widely-available`) rather than targeting IE-era browsers.

### CodeQL

CodeQL runs in GitHub Actions with the default and `security-extended` query suites plus repo-local queries under `.github/codeql/start-ui-web-queries`. Local CodeQL commands call the CodeQL CLI directly, install the local query pack dependencies first, and require the [CodeQL CLI](https://github.com/github/codeql-cli-binaries/releases) on your `PATH`.

```bash
pnpm codeql:test     # Compile and test local custom queries
pnpm codeql:db       # Create test-results/codeql/start-ui-web-db
pnpm codeql:analyze  # Analyze that DB and write test-results/codeql/start-ui-web.sarif
```

### Emails in development

#### Resend delivery

Email delivery is optional. Startup and password sign-in do not require any
`RESEND_*` or `EMAIL_*` variables. Build and runtime boot validate a configured
sender and transport. Blank optional strings count as unset.

To send emails with [Resend](https://resend.com), configure `RESEND_API_KEY`
with a Resend API key and set `EMAIL_FROM` to a sender from a verified domain.
Set `RESEND_WEBHOOK_SECRET` to the Resend/Svix signing secret for
`/api/webhooks/resend` delivery status callbacks.
Use `EMAIL_DELIVERY_DISABLED=true` to skip sends without delivery credentials.
A configured signing secret keeps callbacks active even when sending is disabled;
without a secret, the callback endpoint returns 404.

### Generate custom icons components from svg files

Put the custom svg files into the `src/platform/components/icons/svg-sources` folder and then run the following command:

```bash
pnpm gen:icons
```

For more icons in the same duotone style, see [Phosphor](https://phosphoricons.com/).

> [!WARNING]
> All svg icons should be svg files prefixed by `icon-` (example: `icon-external-link`) with **square size** and **filled with `#000` color** (will be replaced by `currentColor`).

## Production

```bash
pnpm install
pnpm cosmos-export # Optional: Build the React Cosmos component library export
pnpm build
pnpm start
```

When rolling forward from an older deployment, unset any legacy
`PROVIDER_CALLBACK_MODE` value other than `poll` before deploying. Server
configuration accepts polling only.

Production requires a private S3-compatible bucket (`STORAGE_MODE=s3`, the production default); filesystem storage is refused there. Set `S3_HOST` to a hostname with an optional port and path prefix, such as
`storage.example.com/uploads`. Separate path segments with single slashes.
Use brackets for IPv6 addresses, as in `[::1]:9000`, and set the protocol with
`S3_SECURE`. Set `S3_FORCE_PATH_STYLE=true` for IP addresses and single-label
hosts such as `localhost:9000` before building or starting the app.

Use path style for any endpoint without bucket-subdomain routing, including
private DNS names such as `storage.internal.example`. Virtual-hosted access (`S3_FORCE_PATH_STYLE=false`,
the default for qualified DNS names) requires `<bucket>.<host>` to resolve and
route to the storage service. When TLS is enabled, the certificate must cover
the bucket hostname.

## Deploy

This app is a TanStack Start app with Nitro already enabled in `vite.config.ts`. `pnpm build` creates the production `.output` directory, and `pnpm start` runs `.output/server/index.mjs`. Run `pnpm test:telemetry:production` after building to exercise diagnostic delivery through the generated workflow steps.

Sign-in uses email and password. Public signup is disabled. An operator can change the login email in the user manager; the existing password works with the new address without an email verification or confirmation step. The local seed creates a development admin and user with the same password. Set `SEED_ACCOUNT_PASSWORD` for both the seed and browser tests if you override the local default, `local-development-only-password`. Rerunning the seed preserves existing passwords. Use the operator reset command if you change the value for an existing local account.

To provision an account, run the operator CLI in a terminal configured for the intended database. It generates a password and displays it once after creating the account. Share it privately with the invited user.

```sh
pnpm auth:password create person@example.com "Person" user
```

Use `admin` to provision an operator account. For recovery, run `pnpm auth:password reset person@example.com` with the new password on standard input. Use a unique password of 12–128 characters. The reset commits the password and session version together in PostgreSQL. Previous sessions stop authorizing requests within 30 seconds, without requiring Redis credentials or a restart. Native password writes and impersonation are disabled.

When the database cannot return a fresh credential version, the app denies the request and keeps the session cookie. A later request can use the same cookie once validation succeeds.

For the credential-version rollout, apply the migration before deploying the app, replace all instances serving the target database, then use the revised CLI. Unstamped sessions must sign in again. After using the revised reset command, keep the version check in place during any rollback.

Before deploying anywhere:

* Use Node.js 24 or newer to match the current `package.json` engine.
* Set production values for the required variables in `.env.example`, especially `DATABASE_URL`, `AUTH_SECRET`, `CRON_SECRET`, `VITE_BASE_URL`, S3 storage, `FAL_KEY`, `BFL_API_KEY`, and any public `VITE_*` values. Email configuration and an external OpenTelemetry collector are optional.
* Connect Redis (Upstash). Sessions and auth rate limits live only there, and production refuses to start without it ([ADR 0010](docs/adr/0010-sessions-only-in-the-session-store.md)). Both `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` and Vercel's `KV_REST_API_URL` / `KV_REST_API_TOKEN` naming conventions are supported. Nonblank explicit Upstash settings select that pair; otherwise the KV pair is used. Only the selected pair is validated, and it must be complete. Separate Redis stores are the recommended default for Preview and Production. This project deliberately shares its selected resources; sharing Redis credentials also shares session and rate-limit keys, even with separate auth secrets. Deployment isolation is not enforced by this app.
* The telemetry forwarding endpoints require a signed-in caller in production unless `TELEMETRY_REQUIRE_AUTH=false`. Add rate limits at the platform edge as described in [docs/security-rate-limiting.md](docs/security-rate-limiting.md).
* Point `VITE_BASE_URL` at the deployed HTTPS URL. For preview domains, also configure `AUTH_ALLOWED_HOSTS` as needed.
* Production builds require both model keys. The GitHub Actions compilation job uses placeholders that Vercel rejects.
* Run your versioned migration command against the production database before serving production traffic. Do not use `pnpm db:push` for production deployments because it bypasses migration history.
* The app derives the browser’s bucket origin from the S3 settings used to sign object URLs. Remove any legacy `VITE_S3_BUCKET_URL` value when updating the environment.
* Run the [live checks](#live-checks-before-a-deploy) that cover what you changed.

### Manual Region mask cleanup

`pnpm segmentation:cleanup --dry-run` reports expired managed grants, eligible, protected, unknown, and failed objects, and malformed header encounters. The filesystem adapter scans the entire store for each of the two mask prefixes. A malformed header encountered anywhere in the store, including on an unrelated object, can count once per prefix scan. A filesystem read or permission error fails the listing. Omit `--dry-run` to replace expired grants and reservations with records containing their keys, expiry, and publication state, and to delete eligible objects. The scheduled sweep runs daily at 08:00 UTC through the existing `CRON_SECRET` authorization. A save attempts to remove its staged copy once publication is confirmed. The sweep can collect late writes and staged copies the save could not delete. Published masks stay available to previous render recipes.

Before deploying the additive migration, exercise the S3 storage contract on a designated bucket. The runtime credential needs `s3:ListBucket` scoped to the `region-masks/staged-v2/` and `region-masks/manual-v2/` prefixes and object access for those prefixes. On a versioned bucket, use a noncurrent-version expiration rule for those prefixes when you need to reclaim the underlying bytes. Automatic cleanup covers the new prefixes only. During a rollback to PR #154, saved Regions are still readable and an in-progress upload can be retried with a fresh grant.

### Migration 0023 and rollback

The [PR #141 merge](https://github.com/hbmartin/selective-designer/commit/fb6b99823bf6f0b39454be117114da548b29ce37) is the oldest supported production rollback release after migration `0023`. Earlier builds query the retired PostgreSQL session table. Live sessions remain in Redis.

For separately managed databases still on `0022`, pause mood board version writes and run this audit before applying `0023`.

```sql
SELECT "itemId", "number", count(*)
FROM "item_version"
GROUP BY "itemId", "number"
HAVING count(*) > 1
ORDER BY "itemId", "number";
```

If the audit finds duplicates, back up the database. Within a maintenance transaction, keep the earliest row by `createdAt` and `id` at each duplicated number. Assign the remaining rows consecutive unused numbers above the item's maximum, ordered by original number, `createdAt`, and `id`. Preserve version IDs and every item's `currentVersionId`. Re-run the audit, apply the versioned migration, then resume writes.

<details>
<summary><strong>Vercel</strong></summary>

Vercel supports TanStack Start with Nitro, and this repo already has the required `nitro()` Vite plugin.

`vercel.json` selects `pnpm build:vercel` for Git deployments and manual redeploys. Enable Vercel system environment variables: this command requires `VERCEL_ENV=production` or `preview`; `VERCEL_TARGET_ENV`, when present, must match. Missing, Development, custom, and contradictory targets fail before any release stage. Use `pnpm build` for ordinary local builds.

**Before the first Production merge**, configure `DATABASE_MIGRATION_URL` with the direct or session-sticky production maintenance connection and `DATABASE_MIGRATION_DRIVER=node-pg`. A direct/session-sticky `DATABASE_URL` can serve as the fallback; a transaction-pooled URL is rejected. Run `pnpm db:validate-migration-config` to validate the connection settings without opening a database connection. This command explicitly enables Production TLS checks, including when invoked from a development terminal; loopback development connections remain supported. This check is separate from ordinary application environment validation.

Both hosted targets run `pnpm validate:hosted-runtime` to check the Redis settings and the S3 bucket origin without contacting those services. Production then runs migration configuration validation, the app build, and `pnpm db:migrate` before Vercel publishes the deployment. A failed stage fails the release. The migration journal and advisory lock make completed migrations safe to rerun. Preview builds explicitly report that migrations are disabled.

Keep production migrations compatible with the app version serving traffic while the next deployment builds. Review migrations that require coordinated schema locks before merging.

Deploy from Git:

1. Import the repository in Vercel.
2. Use the TanStack Start preset if it is shown, otherwise use the default project settings.
3. Set Node.js Version to `24.x`.
4. Use the repository's Build Command, `pnpm build:vercel`.
5. Leave Output Directory empty/default.
6. Add the environment variables from `.env.example`. Use a pooled Neon URL, a private R2 bucket with CORS for the app origin, and Upstash for shared auth state.
7. Deploy.

Deploy from the CLI:

```bash
pnpm dlx vercel
pnpm dlx vercel --prod
```

Preview needs its own environment configuration. Generate a private `AUTH_SECRET` for Preview, separate from Production. Configure `AUTH_PROVIDER`, `DATABASE_DRIVER`, `PROVIDER_MODE`, `RENDER_ENABLED_MODELS`, and the `S3_*` storage settings for the resources Preview should use. The database, Redis, `FAL_KEY`, `BFL_API_KEY`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY` must also cover Preview. Sharing resources means preview edits, uploads, and provider usage can affect the same data, assets, and balances as Production. Keep cron and automatic migration credentials in Production; Preview builds do not run migrations. With a shared database, Production owns schema changes: Preview code must tolerate the currently applied schema.

For an already isolated Preview database, an operator must apply the versioned schema from the reviewed matching commit before testing code that needs it. In a private terminal configured explicitly for that Preview database, select its direct/session-sticky maintenance connection with `DATABASE_MIGRATION_URL` and `DATABASE_MIGRATION_DRIVER=node-pg`. Run `pnpm db:validate-migration-config`, then `pnpm exec cross-env NODE_ENV=production pnpm db:migrate`. Keep those maintenance credentials outside normal Preview runtime settings. Do not use `db:push` or seed a deployed database; never run a Preview branch migration against the shared Production database.

The Vercel build wrapper derives an unset or blank Preview `VITE_BASE_URL` from `VERCEL_BRANCH_URL`, falling back to `VERCEL_URL`, using HTTPS. It passes the URL to the build so browser and server bundles agree without depending on framework-prefixed system variables. An explicit `VITE_BASE_URL` takes precedence. Enable access to Vercel system environment variables at build and runtime. Server auth automatically allows the exact Preview branch host (`<project>-git-<branch>-<scope-slug>.vercel.app`) and unique deployment host (`<project>-<hash>-<scope-slug>.vercel.app`) supplied by Vercel, alongside the canonical base URL. Additional aliases require explicit exact hosts, for example `AUTH_ALLOWED_HOSTS="review.example.com"`. Do not configure a broad Vercel wildcard. Existing explicit settings retain compatibility; remove obsolete wildcards only after the exact-host code reaches `main`, then redeploy and verify both URLs. Existing deployments retain their original environment. Set Preview telemetry environment labels to `preview` and `OTEL_LOCAL_SQLITE_ENABLED=false`.

Keep the Vercel project's Node.js Version at `24.x` to match `package.json` and avoid the version override warning. Environment changes apply to new deployments, so redeploy after updating Preview settings.

Docs: [TanStack Start on Vercel](https://vercel.com/docs/frameworks/full-stack/tanstack-start), [Vercel Node.js versions](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions)

</details>

<details>
<summary><strong>Other Node hosts</strong></summary>

`pnpm build` then `pnpm start` runs the app as an ordinary Node server on any host that provides the same environment: PostgreSQL, Redis, a private S3-compatible bucket and the model keys. Nitro reads the host's `PORT`. Vercel Cron is not available there, so schedule the two daily endpoints yourself or use the operator commands (see "Provider accounting recovery" below), and run `pnpm db:migrate` before serving a new version. Only Vercel is exercised by this project ([ADR 0004](docs/adr/0004-vercel-workflow-hosting.md)).

</details>

## Show hint on development environments

Setup the `VITE_ENV_NAME` env variable with the name of the environment.

```
VITE_ENV_NAME="staging"
VITE_ENV_EMOJI="🔬"
VITE_ENV_COLOR="teal"
```

## Provider accounting recovery

Renders, cutouts and SAM calls capture durable receipts for each provider request. Once captured, a cost-log delivery outage does not block usable output. Receipts survive Retry and parent deletion; no provider call is made by accounting recovery.

Cost-log delivery runs only in accounting workers, with bounded lock and statement waits. Prompt dispatch happens after the output operation and never delays an interactive response. Workflow execution owns worker dispatch; Vercel [`waitUntil`](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package) owns HTTP background dispatch. Local or unsupported request lifetimes use daily/operator reconciliation. Dispatch is observed for at most five seconds; its failure leaves the durable receipt for reconciliation. Reconciliation processes pages of 100 with five continuously replenished delivery slots per workflow. Failed delivery gets bounded prompt workflow retries. A Vercel Cron invokes `/api/internal/accounting/reconcile` daily at **07:00 UTC** as a backstop. Set `CRON_SECRET` to at least 32 URL-safe random characters in the production environment before deployment. Missing or incorrect authorization is rejected. Production runtimes, including deployments outside Vercel, require a private secret. Previews may omit it to disable the endpoint; deployments reject the documented local example. Scheduled jobs run only against production; preview and local verification invoke the handler explicitly.

Accepted render submissions are journaled before receipt/submission persistence. Durable persistence retries reuse that acceptance until the original 30-minute deadline; unresolved attempts then remain owner-retryable. Permanent identity or validation errors fail visibly without automatically buying another request. A superseded accepted request can remain submitted with unavailable final cost. No independent polling is added for abandoned requests.

Replaced render outputs have a durable cleanup queue written atomically with Retry. The replacement owns prompt cleanup; `/api/internal/rendering/cleanup` redrives pending records daily at **07:00 UTC** with the same `CRON_SECRET` authentication. Operators can run `pnpm rendering:cleanup` without invoking providers. Cleanup validates the original result/attempt key, checks image and checkpoint references, and retains objects on uncertainty. Records survive parent deletion; no historical objects are scanned or backfilled. Apply migration 0016 before deploying. It creates a new empty table and its pending index; prior migrations and their rollout constraints remain unchanged.

For a local production build or `pnpm verify`, supply all existing synthetic build settings and a fresh private cron secret, for example `CRON_SECRET="$(openssl rand -hex 32)" pnpm build`. This is a compilation credential, not a reason to copy the public development example into production. Production runtime secret validation remains enabled. Non-Vercel hosts need an external schedule or the operator commands; Vercel cron is not installed on those hosts.

Operators can redrive pending accounting with `pnpm accounting:reconcile`. The command reports delivered, failed and remaining receipts and closes its database client. Monitor `provider_accounting.delivery_failed`, `provider_accounting.dispatch_failed` and `provider_accounting.summary`; summaries include the pending count and oldest pending age. Exhausted delivery leaves receipts pending for the next reconciliation.

Apply the additive accounting migration before serving the new app. The new ordinary indexes on image object keys and render checkpoint keys take a write lock while PostgreSQL builds them; coordinate rollout with writers, as for migration 0012. Existing migrations are immutable. Online index builds, historical accounting repair and orphan sweeps remain outside this release.

Migration **0021_steady_valeria_richards.sql** adds a partial index on undelivered receipt IDs for the existing ID-cursor reconciliation pages. It leaves migration 0015 and the cursor contract unchanged. This ordinary index build temporarily blocks receipt writes; coordinate its application with accounting capture and delivery workers. The existing time-based pending index remains available for cutoff filtering and summary reads.

Only an owning workflow may fail a render. If execution never claims ownership, the result stays pending and its owner can start a fresh, potentially paid attempt after 30 minutes. Replaced output deletion is best effort after confirmed loss and global reference checks.


Render acceptance always gets one database persistence attempt, even after its original 30-minute deadline. Further recovery retains that cutoff. Delivery is dispatched only after receipt capture is confirmed; an unconfirmed capture may remain solely in the workflow journal, and daily accounting reconciliation cannot recreate it.

Apply migration **0017** before deploying this change. It adds the independent blocked-cleanup registry; prior migrations remain unchanged. Invalid checkpoint keys retain their files and produce blocked evidence in the Retry transaction instead of blocking the user. Invalid queued targets are quarantined before storage access. `pnpm rendering:cleanup` reports blocked counts and static reasons as well as completed and failed work. Blocked evidence and completed queue records are retained; no automatic repair or pruning is provided. Explicit operator recovery is described below. Queue eligibility, leases and snapshot pagination use database time and the indexed time/key order. No active workflows require adoption for this release.

### Blocked render cleanup recovery

Apply migration **0018** before deploying. It adds a nullable safe locator to blocked evidence and a new append-only recovery audit table with its lookup index. No existing fingerprints or accounting are backfilled. The additive changes still require brief schema locks; preserve earlier migration rollout constraints.

```sh
pnpm rendering:cleanup                         # Sweep eligible cleanup work
pnpm rendering:cleanup blocked 100             # Recent blocked evidence; no locators
pnpm rendering:cleanup inspect FINGERPRINT     # Explicit privileged locator/history inspection
pnpm rendering:cleanup requeue FINGERPRINT RESULT_ID ATTEMPT
pnpm rendering:cleanup                         # Process repaired work without calling providers
```

Requeue uses the retained locator, never a supplied key. It accepts only the exact `results/<result>/<attempt>/raw.<extension>` target and enqueues normal reference-checked cleanup. Safe locators are bounded, unchanged ASCII relative paths; URLs, query strings, encoded escapes, traversal, whitespace and malformed values remain fingerprint-only. Normal logs and HTTP responses never expose locators. Existing fingerprint-only evidence reports `locator_unavailable`; there is no historical scan or reconstruction.

Repair and audit commit atomically. Existing pending jobs keep their leases. An operator may explicitly recheck a previously retained object, with its old completion outcome saved in history; deleted-object tombstones stay closed. Requeue alone does not access storage or contact providers. Referenced objects remain retained, and uncertain reference checks or deletion failures remain pending. If a repair write is uncertain, the command prints its request identity; inspect the evidence/history before issuing another request. Records survive parent deletion and do not pin objects.

Sweep reports use `completed`, `failed` and `blockedThisRun` for this execution, plus `blockedTotal` and reason counts for all retained blocked evidence, including evidence linked to past repair requests. Unknown CLI arguments fail instead of starting a sweep.

A valid journaled acceptance receives its initial fenced save even if the retry deadline is malformed. Successful persistence continues the current request. If persistence fails, recovery can restore the original cutoff from the matching owned attempt’s database start time. A reconciled save continues polling; unresolved persistence remains pending/submitted when reconciliation is unavailable or the cutoff is exhausted. It never creates a new deadline, treats uncertainty as rollback, or makes another provider submission. Valid deadlines retain the original 30-minute cutoff.

### Safe cleanup intervention and replay

Apply migration **0020_faithful_micromacro.sql** after earlier migrations and before deploying. It extends allowed acknowledgment reasons and adds durable acknowledgment request aliases. Its constraint replacement/validation and foreign-key creation require coordinated schema locks. Existing evidence and audit events are unchanged; earlier migrations remain immutable.

Cleanup repair permits replaced attempts, missing parents and terminal current attempts. A current pending/submitted attempt or future attempt is ineligible, even when its output is not yet referenced. Workers quarantine unexpectedly active queued targets before storage access; finishing the render does not automatically revive that cleanup. Explicit repair is required later. Every eligible deletion still checks global image and checkpoint references.

```sh
pnpm rendering:cleanup blocked 100                    # Historical view; safe metadata only
pnpm rendering:cleanup blocked 100 --outstanding      # Still requires operator intervention
pnpm rendering:cleanup blocked 100 --after CURSOR     # Use the previous response's nextCursor
pnpm rendering:cleanup requeue FINGERPRINT RESULT_ID ATTEMPT --request-id UUID
pnpm rendering:cleanup acknowledge FINGERPRINT --request-id UUID
```

Requeue and acknowledgment print a generated request ID before writing when none is supplied. Reuse the printed ID with the identical command to replay an uncertain outcome; changing its action or target returns a conflict. Inspection includes the retained audit history. Each fingerprint has one canonical acknowledgment; fresh acknowledgment request IDs become durable aliases rather than duplicate audit events. Successful acknowledgment responses include `requestId` and `canonicalRequestId`. Matching old request replays remain valid after repair handoff; cross-action or different-fingerprint reuse conflicts. Existing duplicate historical acknowledgments stay unchanged, with the earliest as canonical. Acknowledgment accepts deliberate retention of any blocked target, including safe non-render locators and active attempts. It records `locator_unavailable_retained` when there is no validated locator, or `operator_retained` otherwise, without accessing storage or changing the render. It cannot accept a replacement key or bypass deletion safeguards. New acknowledgments are refused after repair handoff and never cancel queued cleanup. A later explicit repair of acknowledged evidence remains possible and changes its intervention state to `handed_off`.

`blockedTotal` and its reason counts include all retained evidence. `blockedOutstanding` and `outstandingReasons` count only evidence without a successful audited handoff or acknowledgment. A matching pending/completed cleanup job counts as handoff; workers then own remaining cleanup. Reports retain execution-local `completed`, `failed` and `blockedThisRun` separately. No evidence, audit events or completion tombstones are pruned or backfilled.

Submission reconciliation uses one database snapshot and compares the full saved submission. A match confirms receipt capture under the capture-before-save contract, including after a lost step reply. Read-only reconciliation uses three total SDK attempts with five-second delays for transient failures; it may confirm an existing save after the cutoff, but cannot extend the original deadline for submission writes. Interrupted recovery preserves confirmed accounting delivery and records safe unresolved diagnostics without another provider submission.

Polling uses the pinned SDK’s durable suspension and completion behavior directly; unexpected workflow exceptions use the existing failure handler. Submission-persistence recovery still reconciles uncertain writes after an interrupted wait. Capture confirmation comes from application outcomes, including captured work that loses its submission fence, and confirmed accounting dispatch remains independent of publication. Manual Retry remains a fresh, potentially paid attempt, with the existing 30-minute deadline for pending/submitted work. Deterministically invalid render rows fail without transient retries across repository readers; database outages retain normal retries.

A blocked submission’s failure retries preserve the original reason, workflow owner, attempt and provider-request fence, including permission to fail that owned pending submission. A secondary database failure is logged separately; it cannot change the failure mode or imply supersession. Computed recovery deadlines must also fit JavaScript’s date range before formatting.

Driver-specific recovery cases, including unreadable timestamps and computed deadline overflow, run only against a real PostgreSQL. They are skipped in CI and whenever `RECOVERY_TEST_DATABASE_URL` is absent; run them with the native PostgreSQL [live check](#live-checks-before-a-deploy). The SDK sleep contract checks the public export’s normal suspension/completion lifecycle; it does not guarantee every possible behavior of future SDK versions.


Failure recording uses replay-safe, fenced writes and workflow-owned backoff for up to two minutes. If it cannot confirm persistence, the workflow reports an internal unresolved outcome instead of claiming the render was marked failed. Its saved state and 30-minute owner Retry deadline remain unchanged; confirmed accounting still dispatches. A manual Retry remains a fresh, potentially paid attempt.

Invalid attempt timestamps return permanent validation errors and require operator data repair. Pending/submitted starts may be at most five minutes ahead of the injected server clock, inclusive; historical terminal records retain structural validation without a future-time limit. A suspicious future recovery deadline is checked against the original persisted start rather than extending the cutoff. No automatic timestamp repair or new repair UI is provided.
