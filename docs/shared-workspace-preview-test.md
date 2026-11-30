# RoundUp shared workspace — preview acceptance

Candidate source: 03f0035aa3cb8dfc74a1b59473a20a763b23f7b8. Proposed version: 6.4.0-preview.1 (not published).

Existing build: https://github.com/lyesm1th/RoundUp/actions/runs/46386861052

Do not run the existing installer on a production profile for preview testing: it installs the stable launcher, which retrieves GitHub latest. Use isolated Windows test accounts or VMs with separate local data. Back up existing data before any upgrade test. Do not publish a stable release or change production secrets during this test.

## Acceptance checklist (all pending unless evidence attached)

- [ ] Verify live health and D1 connectivity; use isolated test database for destructive scenarios.
- [ ] Verify first admin setup with a fresh secret, then reject repeat setup.
- [ ] Create two test managers; verify separate credentials and server-side access restrictions.
- [ ] Create pending objects, assign one or multiple managers, revoke access, block user and rotate token.
- [ ] Verify visits, notes, chat, notification polling and history across two Windows PCs.
- [ ] Verify revision conflict, repeated GPS publishing without duplicates, network interruption and retry.
- [ ] Verify original GeoZamir, ZIP imports, photos, routes, coverage and local project persistence.
- [ ] Verify archive and manifest SHA-256, version comparison, update and rollback in isolated test installation.
- [ ] Record evidence and failures before any stable release.

Photos, routes and coverage cloud sync are not included in Phase 1. Full offline queue and local cache revocation are outstanding. Never include real customer data or credentials in test logs.
