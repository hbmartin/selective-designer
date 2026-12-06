# Reconcile unpublished Region masks

Reserve one durable final key for each manual Region upload before writing its immutable mask. PostgreSQL consumes the upload and publishes the Region and reservation together, so a retry can recover an uncertain reply. A scheduled sweep uses the new staging and final prefixes to find late writes and deletes a final mask only after its reservation is retired.

A published mask remains protected after its original Region is removed because carried Regions and render recipes can still refer to it. Legacy upload and mask keys share a namespace with historical data and are outside automatic cleanup.

The sweep replaces expired managed upload intents and reservations with records containing only the generated keys, grant expiry, and publication state. A late write can still be recognized on a later sweep without retaining the user ID or selection. After expiry, a lost save reply can be recovered from the original Region on an image the caller still owns.

Migration 0026 adds the partial expiry index for managed Region mask upload intents. The transactional index build scans `upload_intent` and blocks writes until commit. Time the build on a representative disposable database before the production merge. Pause upload-intent writers and drain the sweep during the migration window, then verify that the index is valid before resuming writes. The additive index is compatible with application rollback.
