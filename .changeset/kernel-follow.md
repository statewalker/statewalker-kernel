---
"@statewalker/kernel.core": minor
---

Kernels sharing one profile follow one another's upgrades (statewalker/statewalker-platform#131): `kernel.follow(id)` brings a fragment to the archive the profile records, after another kernel (another tab) upgraded or rolled it back, running no migration and writing nothing; `KernelOptions.onArchiveChange(id)` is called once an upgrade or a rollback has settled and changed the recorded archive.
