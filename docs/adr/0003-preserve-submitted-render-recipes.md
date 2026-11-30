# Preserve submitted render recipes

Capture a submitted render's source and edit set separately from the user's mutable draft; revising a recipe creates a new render. Historical recipes must retain the versions of product images, cutouts and masks they used, even if the user later corrects those assets. This adds snapshot and asset-version storage but preserves meaningful comparisons and provenance; saved inputs do not guarantee identical future model outputs.

A batch pins its common edits once and checks every option before writing edit masks, creating render records, or scheduling work. Each accepted render owns its edit mask so its recipe remains independently readable and retryable. Once creation starts, a storage, database, or scheduling failure can leave a partial batch.
