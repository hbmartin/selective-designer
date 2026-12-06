# Run without containers outside production

Local development, tests and CI use no containers and no local service installs. Outside production the database is PGlite and object storage is a folder on disk; both are injected behind the same ports production uses. What those stand-ins cannot prove is covered by live checks that a person runs against real services before a deploy.

The container setup had stopped working and was hiding it. Every end-to-end job failed at "Start MinIO server" after MinIO withdrew its Docker Hub images in September 2026, so no end-to-end or visual test ran in CI in the last hundred runs. The 31 native-PostgreSQL recovery tests needed Docker and ran nowhere automatically. Docker was also the only thing a new contributor had to install besides Node.

**Database.** `pnpm dev` starts a file-backed PGlite server on a loopback port, migrates it on every start and seeds it when first created; `pnpm db:reset` deletes it. End-to-end and integration tests use in-memory PGlite. Pointing `DATABASE_URL` at a real PostgreSQL still works. Production uses Neon.

The local database listens on port `54330`. A separate loopback listener on `54331` holds ownership from before PGlite opens until after it closes, or for the duration of a reset. An on-demand Node process owns PGlite for the lifetime of the checkout’s active leases. Dev and CLI commands can share it, and a temporary command can exit while another command is using the database. First-time initialization records pending seed work and retries it after interruption.

**Object storage.** `STORAGE_MODE=filesystem` stores objects under `LOCAL_STORAGE_DIR` and serves signed, expiring upload and read URLs from the app itself. It is the default outside production and is refused in production. `PROVIDER_MODE=live` requires `STORAGE_MODE=s3`, because model providers download their inputs by URL and cannot reach a developer's machine. One contract suite runs against every adapter of the storage port. Playwright isolates each run’s filesystem store with a loopback guard. The webserver and runner clean up on exit, and the next run recovers a stopped store if both processes were interrupted.

**Live checks.** Three opt-in commands exercise the real services: `pnpm test:integration:postgres` against a disposable PostgreSQL named by `RECOVERY_TEST_DATABASE_URL`, `pnpm test:storage:s3` against a test bucket, and `pnpm smoke:model` against a model provider. They are not part of `pnpm verify` or CI.

Keeping Docker only for PostgreSQL was rejected: it keeps the install and the CI service for the sake of tests that an occasional run against a Neon branch covers better, since that is the driver and server production uses. A hosted test bucket in CI was rejected for now: it puts storage credentials in CI for a contract the filesystem and fake adapters already exercise on every run.

Consequences:

- PGlite is one PostgreSQL session shared by every connection. Row locks and advisory locks never contend, so locking, transaction isolation and recovery under contention are proven only by the PostgreSQL live check. Changes in those areas need it before deploy.
- Because the session is shared, a PGlite socket server must keep each connection's query whole or concurrent connections receive each other's rows. Every socket server in this repository wraps its database with `scripts/lib/pglite-one-connection-at-a-time.mjs`.
- The filesystem adapter implements the upload negotiation itself. It is checked against the upload client's own response parser, and S3 behaviour (presigning, CORS, bucket policy) is proven only by the storage live check.
- Visual regression tests run on the developer's machine only; their baselines depend on local font rendering.
- CI jobs may still run a tool from its published image (Semgrep does). The rule is about services the app depends on, not about how a CI tool is packaged.
