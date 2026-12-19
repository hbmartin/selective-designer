# Draft editor implementation plan

Selective Designer · Option B with a simpler render review · D1–D5 accepted December 19, 2026

**First milestone** — Changing what happens when another tab saves should require one change to draft policy and its tests. A designer should be able to keep editing during a save, back out of leaving, and see exactly which work is saved before starting a paid render.

Keep TanStack Start, the existing per-editor Zustand store, Query, the current revision check and the public rendering gates. Deliver the first milestone with no database migration, new dependency, provider change or rewrite of the canvas.

## Accepted decisions

| Decision | Agreed behavior | Scope and implications |
| --- | --- | --- |
| D1 · Diverging edits | Pause automatic writes. Keep the local canvas, prompt and undo stack. Offer **Review changes** with **Use saved version**, **Save my version** and **Keep editing**. | Saving mine replaces the whole reviewed draft with a conditional write. Using saved discards local edits after an explicit warning. A separate copy feature is outside this milestone. |
| D2 · Render entry | The editor's **Render** button saves the version the user clicked and opens review only if that exact version is still current. The dialog's confirm button remains a second deliberate action. | A slow save delays review. An edit, cancellation, conflict or disconnect ends the request to open review. A read-only preview while dirty can be added later if the wait matters. |
| D3 · Leaving | Keep **Save and leave**, **Keep editing** and **Leave without saving**. Canceling the departure withdraws navigation. An already sent save may still finish. | “Leave without saving” suppresses unsent work only. If navigation is interrupted, keep the work visible but paused until the next edit or explicit save. A guaranteed rollback would require a separate undo operation. |
| D4 · Offline durability | Allow editing in the open tab. Warn before unloading dirty work. Reconnect can resume eligible draft saves only. | Closing or crashing the browser can lose unsynced work. Durable local storage and restoration are outside this milestone. |
| D5 · Scope of a draft | A draft contains the edit set and prompt for one render source. Unpublished brush or lasso work and cutout corrections retain their own save semantics. | Keep their status distinct. The draft navigation guard excludes unfinished drawings. Saving a draft does not publish a Region. |

Decide later whether draft acknowledgments require durable IDs, how long to retain render submission IDs, and how to handle old clients during the server rollout. Those choices need no schema work in the first milestone.

### What the designer sees

- **Ordinary editing.** Continue the 800 ms debounce. During a save, typing, undo and redo remain available. If a newer edit exists, finishing the earlier save never displays “Saved” for it.
- **Conflict.** One editor-level notice replaces recovery in multiple dialogs. Show the local and saved prompts and changed edits by item or Region, including additions, removals and placement changes. Start with a readable comparison, without an automatic merge. Keep editing closes the comparison while the pause remains visible. If either side changes during review, refresh the comparison and require a fresh choice.
- **Review.** While saving for review, show progress and a way to cancel opening it. On failure, stay in the editor with a retry. Retrying a save cannot start a render. A stale submission returns to the editor with one explanation and a fresh read. Preserve still-valid batch selections. Clear an unavailable placement and explain why. Never silently switch a rejected batch to a single submission.
- **Navigation.** If Save and leave encounters a conflict, stay on the source, release the pending navigation as blocked, and move focus to recovery. Keep the existing default focus on Keep editing in the leave dialog. A canceled action never resumes itself on reconnect.

### Submission decisions for PR 2

- After a batch placement rejection, keep a still-valid batch and require fresh confirmation whether the dialog stayed open or was dismissed. Clear an unavailable placement with an explanation.
- A lost reply permits a normal manual submission. Only confirmed acceptance of matching inputs triggers repeat confirmation. No automatic retry.

## The smallest architecture that supports those choices

All file names below are relative to [the rendering editor](../../src/modules/rendering/presentation/editor) unless a path is given.

| File | Responsibility |
| --- | --- |
| `draft-store.ts` | Keep one vanilla Zustand store per active source, its edit helpers, selection and 100-step undo/redo history. All document changes and save outcomes enter through one synchronous transition. |
| New `draft-session.ts` | Pure TypeScript decisions. Given state and an event, return next state and requested effects. Use tagged unions and exhaustive matching. No React, DOM, timers, Query client or promises. |
| New `use-draft-session.ts` | Bind the store to debounce, connectivity, Query mutations, recovery reads and cancellation. Execute requested effects once, after applying the transition. Translate successes and failures back into events. |
| New `draft-recovery.tsx` | One editor-level retry and comparison surface with explicit replacement warnings, live announcements and focus restoration. Keep translations in `src/app/i18n/en/rendering.json`. |
| `draft-navigation-guard.tsx` | Keep TanStack Router's blocker, same-source detection, before-unload protection, focus and the actual navigation resolver. Ask the session for permission to continue. |
| `rendering-editor.tsx` and `render-dialog.tsx` | The editor requests review. The dialog gets a saved snapshot, manages planning, batch choice, repeat confirmation and submission. It reports stale results back to the editor. |

Keep session logic in rendering presentation. The app workspace continues composing item and Region data through public gates. The route still seeds Query, and components keep observing it. Add test exports only to `src/modules/rendering/testing.ts`. Avoid a second store or a general-purpose event bus.

### State and effect contract

- **Identity.** Scope the store by authenticated scope, design and resolved source image. Use the source's existing `designId`. Give each mount its own identity so returning to the same source cannot inherit callbacks. Omitted and explicit base-image search values identify the same source. A temporarily hidden Suspense tree retains the session.
- **Document.** Keep local `version`, `savedVersion`, base server `revision`, edit set and history. Track the newest observed server draft separately from the local base when they differ. A local edit increments version. An acknowledgment advances only the version sent. Replacing the document clears history and invalid selections. An ordinary acknowledgment preserves them.
- **Write.** Allow one in-flight draft write per session. Associate its request token with an immutable snapshot of base revision, local version and normalized contents. Coalesce later edits into the newest pending version. Query owns actual mutation pending and network state. The session records which result can affect which document.
- **Recovery.** Distinguish a failed request before dispatch, an unknown result after dispatch, and a confirmed conflict. Keep the existing normalized comparison for ambiguous replies initially. Compare equal contents only to establish that the desired draft is stored. Equality cannot identify which request succeeded. Never infer that newer edits were saved from a match to an older snapshot.
- **Intent.** At most one of idle, preparing review or saving to leave. Capture the requesting action's ID and local version. A route change cancels pending review. Repeated clicks join or are ignored. Recheck identity, version, revision and permissions immediately before opening review, releasing the blocker or submitting. No timer or reconnection event can submit.
- **Effects.** The binding owns scheduling and subscriptions. Before a queued write actually leaves, recheck its session and discard status. Guard late responses by operation and session. A late result may advance an existing, correctly scoped cache entry without creating a new entry after sign-out. A dead session has no authority over focus or navigation. Isolate notifications and logging from the write outcome.

### Required decision tests

Use these as named traces in `tests/unit/modules/rendering/draft-session.unit.spec.ts`. Check emitted effects and the final document, including forbidden writes and navigation.

| Sequence | Expected outcome |
| --- | --- |
| Save A at revision 7, edit B, acknowledge A at 8 | Keep B and undo history. Only A is acknowledged. The next write of B expects 8. |
| Lose A's reply, receive its normalized contents at 8 | Reconcile A. Preserve B if present. Keep the currently typed text intact when only normalization changed. |
| A committed at 8, another tab saved C at 9 | An A acknowledgment cannot authorize overwriting C. Show B versus C. Save mine expects 9. A write at 10 before the click causes a new comparison. |
| A read for 8 arrives after Query already contains 9 | The cache and recovery use 9. A stale attempt cannot dismiss a newer failure. |
| Save and leave joins A, user chooses Keep editing, A later succeeds or conflicts | No navigation. Apply an acknowledgment only to A or preserve both versions for review. |
| Discard while A is in flight and B is queued, then navigation fails | No automatic write of B. A may still advance the base. A later edit or explicit save can resume. |
| Request review of B, then edit, cancel or go offline | No dialog opens from that request. No submission on reconnect. A fresh request can succeed. |
| Confirm a saved draft, then receive a stale-draft rejection | Close that review, report the rejection once, read the latest draft, protect newer local edits and require another confirmation. |
| Dismiss after dispatch, then receive acceptance | Update history and repeat protection. Never redirect from the dismissed dialog. The same inputs still require explicit repeat confirmation. |
| Hide and reveal through Suspense, then switch source and return | The hide retains the session. The switch ends it. Old responses cannot overwrite the new session. |
| A cache, toast or store subscriber throws after a commit | Reconcile the actual stored result. Do not send the write a second time merely because an observer failed. |

## Delivery sequence

Each PR below should have a single owner of writes and a working application at its end. PRs 1–5 deliver the editor milestone. The numbers indicate dependency order. File and line references describe the baseline at `22a4ff4bf` (the same tree as `3c946866f`).

### PR 1 · Establish the behavioral baseline

1. Keep the existing browser suite green. Identify each scenario as **preserve**, **change by decision** or **move to a cheaper test**. Do not encode today's automatic replacement of a dirty draft as a permanent requirement.
2. Extract the pure rule for acknowledging a particular saved version into `draft-session.ts` and call it from the existing store. Add table-driven tests for late acknowledgment, edits during save, invalidated versions and undo. Introduce no new request path.
3. Use the existing deferred-response browser fixtures to pin the order of actual requests in the Save and leave → Keep editing case and single versus batch submission. Add only missing assertions. Keep the old tests for staging until their replacements are live.

**Exit** — One place computes which local version a successful save acknowledges. The observable behavior, HTTP payloads and UI remain unchanged.

The first extraction is [`acknowledgeDraftSave`](../../src/modules/rendering/presentation/editor/draft-session.ts). The [store](../../src/modules/rendering/presentation/editor/draft-store.ts) passes the current progress and an acknowledgment carrying the request's base revision and load generation, the confirmed local version and the returned server revision. An intervening edit, undo or redo stays dirty. A replacement load invalidates the reply even at the same server revision. The [unit cases](../../tests/unit/modules/rendering/draft-session.unit.spec.ts) cover both rules.

The existing [autosave hook](https://github.com/hbmartin/selective-designer/blob/22a4ff4bf824dc8ddb8f2f1a9a46e3f7d4f49a02/src/modules/rendering/presentation/editor/use-draft-autosave.ts) remains the only writer. It still recognizes normalized contents after a lost response and selects the matching attempt. The [navigation guard](../../src/modules/rendering/presentation/editor/draft-navigation-guard.tsx) still decides whether to leave. PR 1 keeps the current conflict policy and confirmation flow in place.

#### Browser coverage inventory for PR 1

These are the dispositions for all 113 baseline cases in [render-submission.browser.spec.tsx](https://github.com/hbmartin/selective-designer/blob/22a4ff4bf824dc8ddb8f2f1a9a46e3f7d4f49a02/tests/browser/modules/rendering/presentation/render-submission.browser.spec.tsx). Line ranges identify the original tests, including every row of each parameterized test. Keep the whole suite running in PR 1. When a case changes, carry its remaining guarantees forward.

| Baseline lines | Disposition | What to carry forward |
| --- | --- | --- |
| 292–604 | Preserve | Item retry, announcements, focus, brush retry and staged selection cleanup stay in browser tests (D5). |
| 605–647 | Preserve | A deleted placement is cleared on desktop and mobile. |
| 648–974 | Change by D1 and D2 | Replace automatic dirty adoption and in-dialog refresh with editor recovery. Keep fresh confirmation, independent reads, rejection feedback and throwing-listener coverage. |
| 975–1136 | Move to a cheaper test | Test which retry failure is still current in the session. Keep the visible failure in a browser case. |
| 1137–1314 | Preserve | Repeated announcements, one placement notice, valid batch choices and re-planning after a reload. Exercise these at the new recovery surface. |
| 1315–1559 | Change by D1 and D2 | Separate a committed save from divergence. Exercise background and review failures without loading over dirty work. |
| 1560–1660 | Move to a cheaper test | Test supersession for both read outcomes in the session. |
| 1661–1788 | Preserve | Real Query retry policy and errors in mutation lifecycle callbacks. |
| 1789–2047 | Change by D2 and D4 | Exercise disconnects while preparing review and offline confirmation of an existing review. A new click is required. |
| 2048–2116 | Preserve | Late failure reporting and reconnect reconciliation against normalized contents. |
| 2117–2204 | Move to a cheaper test | Exercise lost replies, rebasing and newer edits for all four triggers in the session. Keep browser checks for the actual save, submit and navigation calls. |
| 2205–2391 | Preserve | Offline retry, same-source navigation, switching sources, discard, resumed edits and interrupted departures. |
| 2392–2598 | Move to a cheaper test | Model queued and dispatched saves after discard, including lost replies. Retain an interrupted route and a late cache update in the browser. |
| 2599–2785 | Change by D1 and D3 | Keep the user's edits on divergent reconnect and leave attempts. Test the editor comparison, cancellation, a single shared write and no late navigation. |
| 2786–2893 | Change by D1, D2 and D4 | Retain development loopback and explicit retry. Remove the dialog as a second conflict handler. |
| 2894–3313 | Preserve | Cache ordering, removal, rejection after navigation, accepted render links, diagnostics and Suspense lifetimes. |
| 3314–3577 | Move to a cheaper test | Test superseded retries, debounce and overlapping reads as session transitions before retiring direct hook harnesses. |
| 3578–3706 | Change by D1 and D2 | Exercise a superseded read and canceled review in the editor. Keep rejection feedback and prevent submission after cancellation. |
| 3707–3903 | Preserve | Dismissed submissions, repeat charges, batch history, undo and single delivery of late rejections. Move reload controls to the editor. |

PR 1 also checks that canceling a departure cannot start another write or navigate after the response, and that both submission modes wait for the confirmed revision. In PR 2, move the save wait before review and keep the assertions at the request boundary.

### PR 2 · Save before review and take draft recovery out of the dialog

1. Replace `setRenderOpen(true)` at the [Render button](../../src/modules/rendering/presentation/editor/rendering-editor.tsx#L1116) with `requestReviewAction`. Use the existing `flushAction(expectedVersion)` once, from the editor binding. Join an applicable pending save. Expose progress and cancellation while waiting. Retain the existing requirement for at least one edit.
2. The current `flushAction` returns only local version and server revision on success. Retain the acknowledged `Draft` alongside that result, seeded by the initial load and updated on save or reconciliation. A matching clean version may reuse it. If a newer server head is known, reconcile first. Open review with a read-only snapshot of the source, local version, server revision, load generation and normalized saved edit set. Retain the plan key's protection against an identical-content reload. Invalidate review if the document changes. Check the snapshot and online state synchronously at confirm, then send the existing single or batch request using the reviewed revision.
3. Route `draft_out_of_date` and `batch_placement_missing` through one editor callback scoped to the originating review. Invalidate that review, supply one notice and reuse the existing independent read. For a clean editor, apply the latest draft and require another review. For newer local work, keep the edits and surface the existing recovery control until PR 3. A failed read blocks review until retry. An obsolete review cannot close its replacement.
4. Keep the dialog mounted or lift accepted-input and batch state above it. Closing before dispatch withdraws the action. Closing after dispatch cannot undo acceptance. Keep the accepted-render link, pending submission guard and separate repeat confirmation. An uncertain submit must never auto-retry.

**Delete here** — [Dialog-side draft reload and save paths](../../src/modules/rendering/presentation/editor/render-dialog.tsx#L254), including `recordReloadFailure`, `refreshDraft`, `retryReload`, the flush inside `confirm`, the second `DraftReloadNotice`, its focus ref, `autosaveRecovery`, `getReloadSignal` and `reloadDraftAction` props. Replace `recoverRejectedSubmission` with reporting a typed outcome. Retire the inline versus toast bookkeeping once single delivery and dismissal tests pass. Keep the editor's own recovery implementation for now.

**Exit** — Pressing Render on a dirty document saves exactly the requested edits and opens review with zero paid submissions. Confirming once sends one request. Offline, changed and failed cases stay in the editor. Existing single, batch and repeat protections pass. This milestone can ship separately.

### PR 3 · Make one conflict policy apply everywhere

1. Replace the two branches in [autosave conflict handling](https://github.com/hbmartin/selective-designer/blob/22a4ff4bf824dc8ddb8f2f1a9a46e3f7d4f49a02/src/modules/rendering/presentation/editor/use-draft-autosave.ts#L421) with a single decision. First reconcile matching acknowledgments. If the latest saved draft differs from unacknowledged work, preserve local contents and enter conflict review regardless of the trigger. Clean refreshes may adopt a newer server draft.
2. Implement D1 in `draft-recovery.tsx`. Track which local version and remote revision the user compared. **Use saved version** explicitly loads the reviewed server document. **Save my version** sends the reviewed local document against that remote revision. Keep both sides until success or a fresh conflict. No force-write API. Dismissing the comparison leaves saving paused. Announce repeated errors and restore focus when controls disappear.
3. Let the guard report a canceled leave or a failed save to the session. Do not let opening or closing a navigation dialog alter conflict policy. Keep explicit handling for late results after discard.

**Delete here** — `preserveConflict`, `conflictProtection.keepLocal`, `conflictRecoveryRevision`, editor `navigationPending` and `handleNavigationPendingChange`, guard `onNavigationPendingChange`, automatic loading over a divergent dirty draft, and dialog-specific conflict review versions. Replace `draft-reload-notice.tsx` once its accessibility behavior is covered. Remove obsolete error strings only after checking all callers.

**Exit** — Background save, reconnect, Retry save, preparing review and Save and leave produce the same conflict decision. Either explicit resolution is tested, including a third write during review. No route or submission resumes after resolution without a new action.

### PR 4 · Finish transferring authority to the session

1. Move the remaining ordering rules for debounce, queued saves, retry, discard, reload and intent invalidation into the same transition function. Route `apply`, `undo`, `redo`, load and acknowledgment through the store. Keep synchronous reads for pre-dispatch checks.
2. Bind `use-draft-session.ts` to the current Query options. Move the editor's [load, cache and fresh-read block](../../src/modules/rendering/presentation/editor/rendering-editor.tsx#L396) behind the binding. Preserve independent reads, newest-revision selection and the existing cache comparison. Avoid global Query changes. Keep the normalized uncertain-save comparison isolated until server evidence replaces it.
3. Wire the guard to `requestLeaveAction`, cancel and discard. The guard alone owns the router's resolver and resolves each attempt once. The binding disposes subscriptions and timers on true removal. Verify Strict Mode replay, Suspense hides, old responses and display of repeated failures before removing lifetime checks.
4. Switch callers and remove the old writer in the same PR. Do not mount the old hook alongside the new one. Preserve Query's own pending state and use a tagged session decision for paused, conflicted or uncertain work.

**Delete here** — `use-draft-autosave.ts` as a separate controller, paired `saveIssueRef` / `saveIssue` and `failedReloadRef` / `failedReload` state, duplicated snapshot guards and conflict feedback types in `editor-types.ts` once unused. Retire `whileRenderingServerReachable` only when session disconnect handling has replaced both callers. Keep `canReachRenderingServer` and its local development opt-in.

**Exit** — One transition function decides whether to save, reconcile, request review or allow leaving. React views no longer coordinate competing saves. No parallel writers or orphaned timers. The conflict rule can be tested without mounting React.

### PR 5 · Remove obsolete tests and prove the result

The existing [3,903-line browser suite](../../tests/browser/modules/rendering/presentation/render-submission.browser.spec.tsx) covers several independent subjects. Use the following map as a starting inventory. Line numbers refer to the baseline.

| Current coverage | Destination and deletion rule |
| --- | --- |
| Lines 292–604, item retry, focus and manual selection | Move unchanged into focused editor item and manual Region browser specs. Do not rewrite those features. |
| Lines 605–1314, batch selection, reload and rejection | Keep visible behavior and batch validity in browser tests. Replace dialog-local retry assertions with editor recovery and fresh-confirmation tests. |
| Lines 1315–2225, recovery, offline behavior and late saves | Move ordering and conflict permutations to session unit tests. Keep real Query retries, connectivity callbacks, normalization and throwing-observer coverage. |
| Lines 2226–2893, routing, discard and reconnect | Keep a browser journey for every user choice, source switching and interrupted navigation. Generate request ordering permutations below the browser. |
| Lines 2894–3903, late outcomes, Suspense and repeat submission | Retain cache, portal, dismissal, remount and repeat-payment tests. Retire direct `useDraftAutosave` harnesses after their effects are covered. |

Use the existing `@tests/support/property-testing` helpers to generate bounded edit, undo, save, response, disconnect and cancellation sequences. Assert that the cache never regresses, no later edit is marked saved by an older reply, user cancellation stays canceled and no draft event can directly dispatch a render. Never delete coverage solely to hit a line target.

**Exit** — Each retired test points to a replacement or an approved behavior change. Removing the “preserve B” rule fails a fast unit test. Removing the actual navigation blocker still fails a browser or E2E test.

### Where the editor milestone is tested

The inventory above describes the original suite. The following files cover the resulting behavior, including the changed decisions.

| Baseline cases | Current checks |
| --- | --- |
| 292–604 | [Item loading and keyboard focus](../../tests/browser/modules/rendering/presentation/editor-items.browser.spec.tsx) and [manual Region retries and cleanup](../../tests/browser/modules/rendering/presentation/manual-region.browser.spec.tsx) keep their original browser scenarios. |
| 605–1314, 1661–2047, 2786–3313, 3578–3903 | [Render submission](../../tests/browser/modules/rendering/presentation/render-submission.browser.spec.tsx) exercises review, batch validity, independent reads, Query callbacks, dismissal, repeat warnings, Suspense and remounts. D1 and D2 replace dialog-local retry controls and automatic adoption over local edits. |
| 1315–1559, 2048–2204, 2599–2785 | [Draft recovery](../../tests/browser/modules/rendering/presentation/draft-recovery.browser.spec.tsx) checks the conflict choices, another intervening save, normalization, offline retry and the real requests. |
| 2205–2785 | [Navigation](../../tests/browser/modules/rendering/presentation/draft-navigation.browser.spec.tsx) checks the route blocker, interrupted departures, reconnection and late replies. [Full-stack navigation and comparison](../../tests/e2e/draft-navigation.spec.ts) exercises persistence across visits and replacement from a second tab at desktop and phone widths. |
| 975–1136, 1560–1660, 2117–2204, 2392–2598, 3314–3577 | [Session decisions](../../tests/unit/modules/rendering/draft-session.unit.spec.ts) replace direct autosave hook harnesses. Named sequences cover invalidated reads, normalized receipts, queued work, cancellation and throwing observers. Generated sequences check the latest revision, acknowledgment limits and permitted effects. |

The [session](../../src/modules/rendering/presentation/editor/draft-session.ts) decides what to do. The [binding](../../src/modules/rendering/presentation/editor/use-draft-session.ts) executes the resulting effects. The browser checks still use the real store, Query observers, React lifecycle and router blocker.

## What stays, and which changes come later

**Retain during the editor milestone.** The [conditional database write](../../src/modules/rendering/infrastructure/drizzle/render-repository-drizzle.ts#L250), revision-zero creation, [Query revision comparison and independent recovery read](../../src/modules/rendering/presentation/queries.ts#L25), load generation, unsent-discard protection, submitted-input repeat check, and diagnostics isolation each have a distinct purpose. Keep the model-plan warnings, batch validation, immutable recipe and workflow attempt protections. Move the behavior intact before removing any wrapper.

**Next, in independent reviews**

1. **Draft acknowledgments.** If reliable identification of the latest write is enough, add nullable last-save ID and matching write revision to `render_draft`. Include a fresh ID for each immutable save request. Reuse it only for retries of that exact request. Verify the authenticated owner and source, resulting revision, expected base and normalized contents before recognizing a replay. Store both fields with the conditional write. If a newer revision has intervened, show conflict review. This supports recognition of the current write only. Choose a separate receipt table instead if replay must recover an earlier outcome after another writer wins.
2. **Compatibility.** Update the rendering DTO, use case, repository port, Drizzle adapter and fake together. Keep tagged success and conflict results. The [base-draft rebuild](../../src/modules/rendering/application/use-cases/renders.ts#L1022) and [revised-design copy](../../src/modules/rendering/application/use-cases/pipeline.ts#L768) must clear the marker or supply an independent one. Treat a marker whose stored write revision differs from the row revision as stale, including writes by older code. Deploy additive schema first, then compatible server readers and writers, then clients. Only then retire the session’s `unconfirmed` map and normalized comparison for lost replies. Do not rely on the marker to identify a paid render.
3. **Stable editing surfaces.** Put the Edit item dialog above cards as the cutout editor already is. Defer nonessential reordering during editing, while letting deletion and availability updates through. Keep prepared Region bytes, upload key and retry outcome together per selection. Stage both cutout assets before one version-checked publication. Review those changes separately from draft sync.
4. **Paid submission.** Today's draft revision cannot freeze changing item versions, masks or models. Share an input resolver for preview and submit. Reconfirm changes to reviewed inputs. Persist one ID per explicit confirmation, bind it to the reviewed inputs, and atomically accept all render rows and pending dispatch work. Recover the same result after a lost reply. A deliberate repeat gets a fresh ID. Keep repeat-charge warnings even then. Replace the per-option create-and-schedule loop and purely in-memory acceptance history only when replay, partial failure and duplicate worker tests pass. Provider billing still has its own failure windows.

**Rollback.** Revert editor PRs in reverse dependency order. Never run competing writers in production. Later database changes stay additive through rollback, and workers must continue draining already accepted renders. Keep old workflow signatures replayable.

## Verification

Baseline run on `22a4ff4bf` before any implementation. **110 unit tests, 113 Chromium component tests and one targeted PGlite draft-revision test passed.** The integration filter excluded 39 unrelated cases. No E2E, live services or merge gate ran for this planning exercise.

```sh
pnpm test:unit tests/unit/modules/rendering/draft-session.unit.spec.ts tests/unit/modules/rendering/draft-store.unit.spec.ts tests/unit/modules/rendering/rendering-queries.unit.spec.ts tests/unit/modules/rendering/rendering-connectivity.unit.spec.ts tests/unit/modules/rendering/rendering-use-cases.unit.spec.ts
pnpm test:property
pnpm test:browser tests/browser/modules/rendering/presentation/{render-submission,manual-region,editor-items,draft-navigation,draft-recovery}.browser.spec.tsx --browser.headless
RECOVERY_TEST_DATABASE_URL='' pnpm test:integration tests/integration/modules/rendering/render-repository-drizzle.integration.test.ts -t 'saves drafts with optimistic revisions'
```

The commands above include the new session spec, generated sequences and split browser specs. For each code change run `pnpm format:changed && pnpm check && pnpm test`. For the UI and routing changes, inspect desktop and mobile in the in-app browser with local fake providers. Capture focus, errors and layout. Run the draft-navigation and core-journey E2E cases, the full Chromium project and the visual suite. Exercise the cross-browser matrix for focus, navigation and unload behavior. Run `pnpm verify` before merge.

For later persistence work, generate new migrations with `pnpm db:generate`, run `pnpm check:migrations`, run the complete affected PGlite integration files, and add a two-writer race using a disposable PostgreSQL with `pnpm test:integration:postgres` before deployment. Include a lost reply after commit, a stale save ID surviving an old writer, and a replay with changed payload.
