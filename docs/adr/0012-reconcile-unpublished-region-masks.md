# Reconcile unpublished Region masks

Reserve one durable final key for each manual Region upload before writing its immutable mask. PostgreSQL consumes the upload and publishes the Region and reservation together, so a retry can recover an uncertain reply. A scheduled sweep uses the new staging and final prefixes to find late writes and deletes a final mask only after its reservation is retired.

A published mask remains protected after its original Region is removed because carried Regions and render recipes can still refer to it. Legacy upload and mask keys share a namespace with historical data and are outside automatic cleanup.
