---
"@statewalker/kernel.core": minor
---

Upgrades a host can offer and keep (statewalker/statewalker-root#262): `kernel.upgradeOf(id)` reads the last upgrade the profile records (what a rollback goes back to, and the migrations that forbid it); `kernel.checkUpgrade(id, files)` gives the refusals an upgrade would raise, upgrading nothing. An install of the archive a fragment's record names, as on a host's next start, keeps that upgrade, so the fragment can still be rolled back. `createProfileArchiveStore(profile)` keeps archives in the user's profile under `archives/<hash>`. A new refusal code, `host-refuses`, for a host's own refusals.
