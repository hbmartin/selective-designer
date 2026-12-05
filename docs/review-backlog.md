# Review backlog

These are the findings from the application review of commit `de72569` that the review-findings change (branch `fix/review-findings`) did not address. What that change did fix is in its commit messages. **Confirmed** means the code on that change was opened and the review's claim is true as stated; **Not verified** means it was not checked, or it is about runtime behaviour that reading the code cannot settle. The rating column is the review's own word ("Unrated" where it gave none), not a fresh assessment. Confirm an entry in the code before working on it: the code moves, and some entries are only partly open.

## Architecture and maintainability

| Finding | Where | Review rating | Status |
| --- | --- | --- | --- |
| Seven files of 620 to 1,040 lines each mix several concerns, which makes them slow to review and risky to change. The render use-case file alone holds drafts, planning, submission, batching, history, the scorecard and lineage rebuild. | `src/modules/rendering/presentation/editor/rendering-editor.tsx`, `src/modules/rendering/application/use-cases/renders.ts`, `src/modules/rendering/infrastructure/drizzle/render-repository-drizzle.ts`, `src/modules/rendering/presentation/editor/render-dialog.tsx`, `src/modules/rendering/application/use-cases/pipeline.ts`, `src/modules/rendering/presentation/editor/use-draft-autosave.ts`, `src/modules/segmentation/infrastructure/drizzle/region-repository-drizzle.ts` | Unrated | Confirmed; partly fixed: `better-upload.ts` was split and is no longer on the list |
| Two operator scripts import kernel internals (error helpers, id parsers, the system clock) by deep path instead of through a public gate, so a kernel refactor can break them without any boundary check noticing. | `scripts/rendering-cleanup.ts`, `scripts/accounting-reconcile.ts` | Unrated | Confirmed |

## Backend, persistence and workflows

| Finding | Where | Review rating | Status |
| --- | --- | --- | --- |
| Listing a design's renders loads every render with no page limit, and the list is polled while a render is in flight. A design with a long history pays for all of it on every poll. | `src/modules/rendering/application/use-cases/renders.ts`, `src/modules/rendering/infrastructure/drizzle/render-repository-drizzle.ts` | High | Confirmed; partly fixed: image lookups are batched and signed in parallel |
| Rebuilding a draft from the original walks up to 50 parent renders one query at a time, then looks up each edit's region one at a time with no caching of repeated regions. | `src/modules/rendering/application/use-cases/renders.ts` | High | Confirmed; partly fixed: ownership is checked first and the lookup column is indexed |
| When scheduling a render workflow fails after the rows are created (new render or retry), the attempts stay `pending` until they expire instead of being marked failed, so the user sees a render that never starts. | `src/modules/rendering/application/use-cases/renders.ts` | Medium | Confirmed |
| Creating a mood board item returns an error when scheduling its cut-out fails, although the item is already saved and the upload already used. The user sees a failure and may add the item twice. | `src/modules/moodboard/application/use-cases/manage-items.ts` | Medium | Confirmed |
| An upload is marked as used in a separate step before the record that uses it is created. If the create then fails, the upload cannot be reused and the user must upload again. | `src/modules/design/application/use-cases/create-design.ts`, `src/modules/design/application/use-cases/source-photos.ts`, `src/modules/moodboard/application/use-cases/manage-items.ts`, `src/modules/segmentation/application/use-cases/regions.ts` | Medium | Confirmed |
| Calls to the fal client have no timeout. A stalled call can outlast the workflow step limit and be billed again when the step retries. | `src/modules/moodboard/infrastructure/providers/fal-birefnet.ts`, `src/modules/segmentation/infrastructure/providers/fal-sam3.ts`, `src/modules/rendering/infrastructure/providers/fal-image-models.ts` | Medium | Confirmed |
| Region detection records the cost of the paid segmentation call but does not save its output before storing masks and writing regions. A failure in those later steps repeats the paid call on retry. | `src/modules/segmentation/application/use-cases/pipeline.ts` | Medium | Confirmed |
| The accounting reconcile workflow and the render clean-up sweep page through their backlog in a `while (true)` loop with no cap on pages. The review says a large backlog can exceed the workflow's event-history limit. | `src/modules/kernel/transport/workflows/accounting-workflow.ts`, `src/modules/rendering/transport/cleanup-sweep.ts` | Medium | Confirmed (no page cap; the history limit was not tested) |
| A failed delete of a render output is retried after a fixed five seconds every time, with no growing delay and no limit on attempts. | `src/modules/rendering/infrastructure/drizzle/output-cleanup-drizzle.ts` | Medium | Confirmed |
| A render workflow polls each model up to 150 times, so one render across four models can record about 1,200 step and sleep events. | `src/modules/rendering/transport/workflows/render-workflow.ts` | Medium | Confirmed (the constant; the event count was not measured) |
| Upload intent rows are never deleted, although the table has an index on expiry. The table grows for ever. | `src/modules/kernel/infrastructure/db/upload-intent-store-drizzle.ts`, `src/modules/kernel/infrastructure/db/schema/upload-intent.ts` | Medium | Confirmed |
| Stored objects are left behind with nothing to collect them: abandoned uploads, replaced or deleted region masks, cut-outs whose delete failed, edit masks of failed renders, and objects of deleted designs and users. | Object storage; the only collector is `render_output_cleanup` | Medium | Not verified |
| Writing and reading whole objects in S3 has no timeout, and a write copies the body first, doubling peak memory for 40 to 60 MB images. | `src/modules/kernel/infrastructure/storage/better-upload.ts` | Medium | Confirmed |
| Submitting a batch composes and uploads an edit mask once per option. The review says these masks are byte-identical, so all but one are wasted work and storage. | `src/modules/rendering/application/use-cases/renders.ts`, `src/modules/rendering/application/use-cases/resolve-recipe.ts` | Medium | Confirmed (one compose and upload per option; identical bytes were not checked) |
| Updating a region accepts a label that trims to an empty string, leaving a region with no name. | `src/modules/segmentation/application/use-cases/regions.ts` | Minor | Confirmed |
| The edit-set schema accepts a box with zero width or height, a box that extends past the image edge, and two edits with the same id. | `src/modules/rendering/domain/edit-set.ts` | Minor | Confirmed |
| Rebuilding a draft prefixes each edit id and cuts it to 64 characters. After repeated rebuilds the cut removes the part that differs, so two edits can end with the same id. | `src/modules/rendering/application/use-cases/renders.ts` | Minor | Confirmed |
| The design list looks up its paging cursor by id without filtering by owner, so the response differs for another user's design id and a non-existent one. | `src/modules/design/infrastructure/drizzle/design-repository-drizzle.ts` | Minor | Confirmed |
| A cut-out returned as WebP is stored under an object key ending in `.png`. | `src/modules/moodboard/application/use-cases/remove-background.ts` | Minor | Confirmed |
| Recording a provider call fails with `PROVIDER_CALL_IDENTITY_MISMATCH` when a stale "submitted" record with no request id is replayed after the call was recorded as succeeded with one. | `src/modules/kernel/infrastructure/db/provider-call-log-drizzle.ts` | Minor | Confirmed |
| `updatedAt` is set with `new Date()` in the schema helper, not from the injected clock, so tests and code that control time cannot control it. | `src/modules/kernel/infrastructure/db/schema/common.ts` | Minor | Confirmed |

## Security and HTTP

| Finding | Where | Review rating | Status |
| --- | --- | --- | --- |
| Copying an object from a URL checks only that the URL is https, then follows redirects with no host allowlist and no block on private or metadata addresses. A provider that returned a hostile URL could make the server fetch an internal address. | `src/modules/kernel/infrastructure/storage/copy-source.ts` | High | Confirmed |
| The telemetry proxies limit requests with a per-process in-memory counter (600 a minute by default), so each server instance counts separately. Request bodies are forwarded to the collector with the server's bearer token without being validated. | `src/composition/telemetry/transport.ts`, `src/modules/kernel/infrastructure/config/telemetry.ts` | High | Confirmed; partly fixed: sign-in required by default in production, timeouts and error handling added |
| Every server-function response carries a `Server-Timing` header with the duration of each database operation, in production too. With lookups that load a record before checking its owner, a signed-in user can tell another account's valid id from a non-existent one. | `src/modules/auth/transport/tanstack/server-context.ts` | Medium | Confirmed |
| Only the router guards check that a user has finished onboarding. Server functions, the upload handler and the image download handler do not, so a user who has not onboarded can upload files and start paid renders by calling them directly. | `src/modules/auth/transport/tanstack/server-context.ts`, `src/modules/design/transport/upload/design-uploads.ts`, `src/modules/design/transport/http/image-download.ts` | Medium | Confirmed |
| There are no per-user rate limits, upload quotas or spend caps. A signed-in user can request unlimited 60 MB uploads and submit unlimited render batches and region detections. | Server functions for uploads, `renderSubmitBatch`, `regionsSegment` | Medium | Confirmed (no quota or spend-cap code found) |
| The in-memory rate limiter and the in-memory session store remove expired entries but have no hard limit on entries, so a flood of distinct keys grows memory without bound. | `src/platform/http/rate-limiter.ts`, `src/modules/auth/infrastructure/secondary-store/in-memory-secondary-store.ts` | Medium | Confirmed |
| The log sanitiser recurses with no depth limit, so deeply nested JSON sent to the log endpoint can overflow the stack. Its email pattern can also take more than linear time on long input. | `src/platform/lib/redaction/sanitize-log-fields.ts` | Medium | Confirmed |
| Log redaction matches eleven exact key names and misses common ones (`apiKey`, `accessToken`, `signedUrl`, `passwordHash`, `set-cookie`, `x-api-key`). Strings are scrubbed for emails only, not bearer tokens, signed-URL signatures or database passwords; binary values pass through. The Sentry adapter sanitises contexts, extra and tags but not message, exception, breadcrumbs or request. | `src/platform/lib/redaction/sanitize-log-fields.ts`, `src/composition/telemetry/sentry-adapter.ts` | Medium | Confirmed |
| The Resend webhook skips its rate limit when no client IP can be found. | `src/modules/email/transport/http/resend-webhook-handlers.ts` | Low | Confirmed |
| When `X-Forwarded-For` is absent, the client IP is taken from `X-Real-IP` or `CF-Connecting-IP`, which a caller can forge if the server is reachable without the proxy. | `src/platform/http/get-client-ip.ts` | Low | Confirmed |
| The CSP nonce is applied by replacing a placeholder string everywhere in the response, exposed as `window.__nonce__`, and added to scripts by patching `createElement`. The image policy also allows `https://raw.githubusercontent.com`, which nothing in the app uses. | `src/platform/http/csp-nonce.ts`, `src/platform/http/security-headers.ts` | Low | Confirmed |
| Cross-site request protection covers a fixed list of paths. A new `/api/*` route that changes data is unprotected until someone adds it to the list. | `src/platform/http/browser-mutation-protection.ts` | Low | Confirmed |
| Both cron endpoints share one `CRON_SECRET`, and their handlers do not set `Cache-Control: no-store`. | `src/routes/api/internal.accounting.reconcile.ts`, `src/routes/api/internal.rendering.cleanup.ts`, `src/modules/kernel/infrastructure/config/accounting.ts` | Low | Confirmed |
| The post-login redirect parser accepts `/\evil.com` and turns it into `/` instead of rejecting it. | `src/modules/auth/presentation/redirects.ts` | Low | Confirmed |
| Download file names keep a leading dot, so a download can be named like a hidden file (`.env-...png`). | `src/modules/kernel/domain/attachment-file-name.ts` | Low | Confirmed |
| Signed read URLs for one-off downloads live for an hour. | `src/modules/design/application/use-cases/types.ts` (`SIGNED_IMAGE_URL_SECONDS`) | Low | Not verified |
| The `http.route` metric label can take many values, from ids in paths and from not-found paths, which inflates metric storage. | `src/composition/telemetry/request-observability.ts` | Low | Not verified |
| Category suggestions are returned without the `design:read` permission check that other mood board reads make. | `src/modules/moodboard/application/use-cases/manage-items.ts` | Low | Confirmed |

## Frontend, canvas and UX

| Finding | Where | Review rating | Status |
| --- | --- | --- | --- |
| The cut-out editor has no undo or reset, and shows nothing while its images load. | `src/modules/moodboard/presentation/cutout-editor-dialog.tsx` | Unrated | Confirmed; partly fixed: canvas reuse, continuous strokes, pointer cancel and release on close |
| The regions view on the design page shows no progress, omissions or retry for automatic detection. That status appears only in the editor. | `src/modules/segmentation/presentation/regions-view.tsx`, `src/routes/app/designs/$designId/index.tsx` | Unrated | Confirmed |
| A moved or resized placement has its position clamped to 0 to 1 instead of 0 to 1 minus its size, so an item can be dragged partly off the image. | `src/modules/rendering/presentation/editor/editor-canvas.tsx` | Unrated | Confirmed |
| A placement whose image fails to load is not drawn and no error is shown; the item silently disappears from the canvas. | `src/modules/rendering/presentation/editor/editor-canvas.tsx` | Unrated | Confirmed |
| The editor canvas has no zoom or pan. | `src/modules/rendering/presentation/editor/editor-canvas.tsx` | Unrated | Confirmed |
| While the editor is busy with a request, the click-select and lasso tools still accept input. | `src/modules/rendering/presentation/editor/rendering-editor.tsx`, `src/modules/rendering/presentation/editor/editor-canvas.tsx` | Unrated | Confirmed |
| The editor does not stop the user at the limit of 20 edits or at the maximum note and material lengths. Going over makes autosave fail. | `src/modules/rendering/presentation/editor/rendering-editor.tsx`, `src/modules/rendering/domain/edit-set.ts` | Unrated | Confirmed |
| Each keystroke in the prompt and note fields adds an undo step, so typing about 100 characters pushes the canvas edits out of the undo history. | `src/modules/rendering/presentation/editor/rendering-editor.tsx`, `src/modules/rendering/presentation/editor/draft-store.ts` | Unrated | Confirmed |
| The editor has no keyboard shortcuts: no undo or redo keys, Delete, Escape or arrow-key nudge. | `src/modules/rendering/presentation/editor/rendering-editor.tsx` | Unrated | Confirmed |
| The change check blurs images with the canvas `filter` property, which the review says some Safari versions ignore, giving false change warnings. It also runs three blurs and a pixel comparison on the main thread. | `src/modules/rendering/presentation/review/change-check.ts` | Unrated | Not verified |
| Side-by-side compare copies the pan offset in raw pixels from one pane to the other, so the two images drift apart when their aspect ratios differ. | `src/modules/rendering/presentation/review/compare-view.tsx` | Unrated | Confirmed |
| When their query fails, the editor, the compare view and the scorecard show a loading skeleton for ever, and render history shows "No renders yet". The mood board panel has no loading or error state, and the lazily loaded canvas has no local error boundary. | `src/modules/rendering/presentation/editor/rendering-editor.tsx`, `src/modules/rendering/presentation/review/compare-view.tsx`, `src/modules/rendering/presentation/review/scorecard.tsx`, `src/modules/rendering/presentation/render-history.tsx`, `src/modules/moodboard/presentation/moodboard-panel.tsx` | High | Confirmed |
| The item form keeps what was typed when an edit is cancelled: only the create dialog resets on close, so reopening the edit dialog shows the abandoned values instead of the saved ones. | `src/modules/moodboard/presentation/item-form-dialog.tsx` | Unrated | Confirmed |
| Several actions fail with no message to the user: renaming a scheme, marking a preferred result, removing a mood board item (which also has no confirmation) and archiving or unarchiving a design. | `src/modules/rendering/presentation/review/render-results.tsx`, `src/modules/moodboard/presentation/moodboard-panel.tsx`, `src/modules/design/presentation/page-design.tsx` | Unrated | Confirmed; partly fixed: region keep and remove now show an error |
| The review reported "late param validation" in the compare and render-results loaders without saying more. | `src/routes/app/designs/$designId/compare.tsx`, `src/routes/app/designs/$designId/renders/$renderId.tsx` | High | Not verified; partly fixed: both loaders return not found for another design's image or render |
| Client-side navigation inside `/app` bypasses the 60-second stale time. | `src/router.tsx` | Unrated | Not verified |
| Scroll restoration is switched on but has no effect, because the app and manager pages scroll inside a scroll area and not the window. | `src/router.tsx` | Unrated | Not verified |
| The onion-skin opacity slider writes to the URL on every step with no throttle. | `src/modules/rendering/presentation/review/compare-view.tsx`, `src/routes/app/designs/$designId/compare.tsx` | Unrated | Confirmed |
| Every successful query is logged at debug level and queued for sending to the telemetry endpoint, with no level filter. During polling this sends a steady stream of log requests. | `src/platform/lib/tanstack-query/query-client.tsx`, `src/platform/telemetry/frontend-logger.ts` | Unrated | Confirmed (no level filter; the request rate was not measured) |

## Accessibility, theme, i18n and performance

| Finding | Where | Review rating | Status |
| --- | --- | --- | --- |
| The `/app` shell has no `<main>` landmark and no skip link. | `src/app/shell/presentation/app/layout.tsx` | Unrated | Confirmed |
| Two controls use `role="radiogroup"` without working radios: the item kind buttons use `aria-pressed`, and the compare mode buttons have `role="radio"` but no arrow-key behaviour. | `src/modules/moodboard/presentation/item-form-dialog.tsx`, `src/modules/rendering/presentation/review/compare-view.tsx` | Unrated | Confirmed |
| Edits in the editor's list are selected by clicking the list item, which cannot be reached or activated from the keyboard. | `src/modules/rendering/presentation/editor/rendering-editor.tsx` | Unrated | Confirmed |
| The "extract" label on a source photo appears only on mouse hover. | `src/modules/moodboard/presentation/source-photos.tsx` | Unrated | Confirmed; partly fixed: regions now respond to keyboard focus as well as hover |
| The fixed desktop and mobile navigation bars have no `z-index`, so page content can be drawn over them. | `src/app/shell/presentation/app/main-nav-desktop.tsx`, `src/app/shell/presentation/app/main-nav-mobile.tsx` | Unrated | Confirmed |
| Display preferences show a "Language" row with nothing in it, because the switcher hides itself when only one language is configured. | `src/modules/account/presentation/display-preferences.tsx`, `src/platform/components/ui/local-switcher.tsx` | Unrated | Confirmed |
| The theme switcher casts the stored theme to the known values and matches exhaustively, so an unrecognised stored value throws while rendering. | `src/platform/components/ui/theme-switcher.tsx` | Unrated | Confirmed |
| Some text is not translated: "Dashboard", the cost and cost-source text, a hard-coded date format, raw role names and the raw sign-out error. | Not located | Unrated | Not verified |
| The shared form hook imports every field component, including the date picker, the one-time-code input and the upload input, so they are bundled into `/login` and every form route. | `src/platform/components/form/use-app-form.ts` | Unrated | Confirmed (the imports; bundle size was not measured) |
| Three components break React's render rules: one writes to a ref while rendering and two call a state setter while rendering. | `src/app/shell/presentation/app/nav-visibility.ts`, `src/modules/rendering/presentation/editor/render-dialog.tsx`, `src/modules/rendering/presentation/review/compare-view.tsx` | Unrated | Confirmed |
| Each part of a responsive drawer asks for the breakpoint separately, so one drawer registers about eight media-query listeners. | `src/platform/components/ui/responsive-drawer.tsx`, `src/platform/hooks/use-mobile.ts` | Unrated | Confirmed |
| Gallery images are not marked `loading="lazy"` or `decoding="async"`. | Image elements under `src/modules/*/presentation` | Unrated | Confirmed |

## Testing and CI

| Finding | Where | Review rating | Status |
| --- | --- | --- | --- |
| The four product modules (design, mood board, segmentation, rendering) have far less test coverage than the inherited modules: no property tests, no mutation testing, and almost no browser, visual or end-to-end tests. | `tests/`, `stryker.*.config.mjs` | Unrated | Confirmed; partly fixed: one Chromium end-to-end journey through the product |
| The locking and recovery tests that need a real PostgreSQL do not run in CI. They are now an opt-in check run by hand (`pnpm test:integration:postgres`), by decision (ADR 0011). | `tests/integration/modules/rendering/render-repository-drizzle.integration.test.ts` and the other suites gated on `RECOVERY_TEST_DATABASE_URL` | High | Confirmed |
| The unused-dependency check (`knip:deps`) is not a step in the code-quality workflow. | `.github/workflows/code-quality.yml` | Unrated | Confirmed |
| CI builds with `NITRO_PRESET=vercel pnpm build` and never runs `scripts/build-vercel.mjs`, which is the command Vercel actually runs. | `.github/workflows/code-quality.yml`, `scripts/build-vercel.mjs`, `vercel.json` | Unrated | Confirmed |
| `pnpm test:integration:workflow` matches no test files, and `pnpm test:integration:adapters` selects only auth and email tests. | `package.json` | Unrated | Confirmed |
| Vitest enforces no coverage thresholds. | `vitest.config.ts` | Unrated | Confirmed |

## Dependencies and tooling

| Finding | Where | Review rating | Status |
| --- | --- | --- | --- |
| `nitro` is pinned to a nightly build and listed as a runtime dependency although it is used only at build time. | `package.json` | Unrated | Confirmed |
| Several core tools are on very recent major versions (TypeScript 6.0, Vite 8.4, Vitest 5.1, ESLint 10, Zod 4.6), `@tanstack/*` packages are spread across 1.162 to 1.170, and several `@opentelemetry/*` packages are experimental `0.x` releases. | `package.json` | Unrated | Confirmed |
| `@eslint-react/eslint-plugin` is loaded with no rules enabled, and reporting of unused disable comments is switched off. | `eslint.config.mjs` | Unrated | Confirmed |
| `eslint-plugin-sonarjs` runs in both oxlint and ESLint. All ESLint `security/*` and `sonarjs/*` rules are warnings and lint has no warning limit, so the roughly 1,200 warnings the review counted never fail a check. | `eslint.config.mjs`, `.oxlintrc.json`, `package.json` | Unrated | Confirmed (the configuration; the warning count was not re-run) |
| Unused or redundant tooling: `jscpd` is installed with no script, `pnpm test:jittest` has no `jittest.config.json`, and both `jiti` and `tsx` are kept as script runners. | `package.json`, `knip.jsonc`, `.github/workflows/jittest.yml` | Unrated | Confirmed |
| Stale overrides: a `rolldown` pin for `vite@8.3.8` while Vite is 8.4.0, a `kysely` pin written for `better-auth` 1.6.13 while 1.7.28 is installed, and a Yarn `resolutions` entry that repeats a pnpm override. | `pnpm-workspace.yaml`, `package.json` | Unrated | Confirmed |

## Operations and documentation

| Finding | Where | Review rating | Status |
| --- | --- | --- | --- |
| The seed creates users only: no sample design, mood board or renders. | `drizzle/seed/index.ts` | Unrated | Confirmed |
| The live model smoke script uploads fixtures under `smoke-model/` and never deletes them. | `scripts/smoke-model.ts` | Unrated | Confirmed |
| The production Vercel build runs database migrations inside the build. Index builds in migrations are not concurrent, so they block writes to live tables during a rollout. | `scripts/build-vercel.mjs`, `drizzle/migrations` | Unrated | Confirmed |
| Both daily cron jobs fire at the same minute (`0 7 * * *`). | `vercel.json` | Unrated | Confirmed |
| Starter-template names remain: the `package.json` homepage, bugs and repository links point to a `start-ui-web` repository, and `AGENTS.md` is titled for `start-ui-web`. | `package.json`, `AGENTS.md` | Unrated | Confirmed |
| The security practices document has a space in its file name and describes controls that do not exist here: E.164 phone types, Stripe and Twilio webhooks, Pushover alerts, Edge Config and a `db-migrate.yml` workflow. | `docs/security practices.md` | Unrated | Confirmed |
| The modular monolith document says `src/start.ts` does not exist (it does), omits the `backend.ts`, `workflows/backend.ts` and `testing.ts` gates, and still refers to `AuthGateway`. | `docs/strict-modular-monolith.md` | Unrated | Confirmed; partly fixed: the `dayjs` reference is corrected |
| The risk register still says the CSP is report-only; it is enforced. | `docs/security-risk-register.md` | Unrated | Confirmed |
| Two documents still read as proposals written before the feature existed: the upload security document calls its controls a target, and the discovery notes describe the project before it had a repository. | `docs/security-upload.md`, `docs/product/discovery.md` | Unrated | Confirmed |
| `TESTING.md` is about 54 KB, with historical Vite and end-to-end notes burying the instructions. | `TESTING.md` | Unrated | Confirmed |

## Checked and not an issue

- **`render.batchId` has no index.** True, but nothing filters or joins on it: it is only written on insert and read back with the row (`src/modules/rendering/infrastructure/drizzle/render-repository-drizzle.ts`).
- **Infrastructure cross-imports between modules.** They exist only in Drizzle schema files (`src/modules/*/infrastructure/drizzle/schema.ts`, `src/modules/kernel/infrastructure/db/schema/index.ts` and `relations.ts`), which is the arrangement the review asks to keep.
