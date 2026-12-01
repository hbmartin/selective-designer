# Preserve submitted render recipes

Capture a submitted render's source and edit set separately from the user's mutable draft; revising a recipe creates a new render. Historical recipes must retain the versions of product images, cutouts and masks they used, even if the user later corrects those assets. This adds snapshot and asset-version storage but preserves meaningful comparisons and provenance; saved inputs do not guarantee identical future model outputs.

A batch pins its common edits once, validates every option, and writes every edit mask before creating render records or scheduling work. Each render owns its edit mask so its recipe remains independently readable and retryable. A mask failure can leave unused masks, but it starts no renders. Database and scheduling failures can still leave a partial batch once creation starts.
