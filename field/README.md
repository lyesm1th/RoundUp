# RoundUp field journal

Source copied from the authorized existing field application at https://roundup-89n.pages.dev/ (HTML, app.js, storage.js, zip.js, CSS, manifest and service worker). The original deployment is untouched. The icon was recreated from its existing logo SVG. No operational data is in this repository.

New deployment: roundup-field-lyesm1th.pages.dev (only after successful Pages deploy). The same RoundUp account is used, and all finished reports are saved to the per-account IndexedDB outbox before sending. Native ZIP export and offline capture remain. Photo upload requires a private R2 binding, supports JPEG/PNG/WebP up to 8 MiB each; other photos remain in the local ZIP/outbox and display an error. A finished report is an immutable snapshot; CRM edits are made in RoundUp. Browser session is kept in memory, and a fresh login is required after reload to resume queued reports. Old origin's IndexedDB cannot transfer automatically.
