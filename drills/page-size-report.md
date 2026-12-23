# Planned recovery drill: Night report 2026-12-23T13-51-24-883Z-463

One task finished, nothing needs your attention, and nine items failed, are waiting, or were restarted. The failures, waits, and restarts are listed in the stats but I have no details on which is which, so they will need a closer look when you have time.

## Ready for you

- case-dca1f4ac5553: RangeError in paginate, seen 1 time\(s\); commit a1d13bf7f4e3, gate success ([pull request](https://github.com/namannaitik34/orders-service/pull/3))

## Needs you

Nothing.

## What went wrong overnight

- 2026-12-23T13:51:38.492Z - crew resumed: planned drill, deadline 2026-12-23T14:51:24.883Z
- 2026-12-23T13:51:38.503Z case-dca1f4ac5553 workflow resumed
- 2026-12-23T13:52:22.129Z case-dca1f4ac5553 gate retrying: gh pr create in 2s: gh pr list failed: Post "https://api.github.com/graphql": dial tcp 20.207.73.85:443: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.
- 2026-12-23T13:52:45.968Z case-dca1f4ac5553 gate retrying: gh pr create in 4s: gh pr list failed: Post "https://api.github.com/graphql": dial tcp 20.207.73.85:443: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.
- 2026-12-23T13:53:15.377Z - crew resumed: planned drill, deadline 2026-12-23T14:51:24.883Z
- 2026-12-23T13:53:15.392Z case-dca1f4ac5553 workflow resumed
- 2026-12-23T13:53:57.098Z case-dca1f4ac5553 gate retrying: git push in 2s: git push failed: command timed out
- 2026-12-23T13:54:24.002Z case-dca1f4ac5553 gate retrying: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 in 2s: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 failed: Get "https://api.github.com/repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100": dial tcp 20.207.73.85:443: connectex: A
- 2026-12-23T13:54:46.015Z case-dca1f4ac5553 gate retrying: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 in 4s: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 failed: Get "https://api.github.com/repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100": dial tcp 20.207.73.85:443: connectex: A

## Timeline

- 2026-12-23T13:51:24.894Z - crew started: planned drill, deadline 2026-12-23T14:51:24.883Z
- 2026-12-23T13:51:24.942Z case-dca1f4ac5553 investigate started
- 2026-12-23T13:51:38.492Z - crew resumed: planned drill, deadline 2026-12-23T14:51:24.883Z
- 2026-12-23T13:51:38.503Z case-dca1f4ac5553 workflow resumed
- 2026-12-23T13:51:38.539Z case-dca1f4ac5553 investigate started
- 2026-12-23T13:51:50.873Z case-dca1f4ac5553 investigate finished
- 2026-12-23T13:51:50.876Z case-dca1f4ac5553 reproduce started
- 2026-12-23T13:51:54.086Z case-dca1f4ac5553 reproduce finished
- 2026-12-23T13:51:54.088Z case-dca1f4ac5553 fix started
- 2026-12-23T13:51:58.745Z case-dca1f4ac5553 fix finished
- 2026-12-23T13:51:58.747Z case-dca1f4ac5553 gate started
- 2026-12-23T13:52:22.129Z case-dca1f4ac5553 gate retrying: gh pr create in 2s: gh pr list failed: Post "https://api.github.com/graphql": dial tcp 20.207.73.85:443: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.
- 2026-12-23T13:52:45.968Z case-dca1f4ac5553 gate retrying: gh pr create in 4s: gh pr list failed: Post "https://api.github.com/graphql": dial tcp 20.207.73.85:443: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.
- 2026-12-23T13:53:15.377Z - crew resumed: planned drill, deadline 2026-12-23T14:51:24.883Z
- 2026-12-23T13:53:15.392Z case-dca1f4ac5553 workflow resumed
- 2026-12-23T13:53:15.417Z case-dca1f4ac5553 gate started
- 2026-12-23T13:53:57.098Z case-dca1f4ac5553 gate retrying: git push in 2s: git push failed: command timed out
- 2026-12-23T13:54:24.002Z case-dca1f4ac5553 gate retrying: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 in 2s: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 failed: Get "https://api.github.com/repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100": dial tcp 20.207.73.85:443: connectex: A
- 2026-12-23T13:54:46.015Z case-dca1f4ac5553 gate retrying: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 in 4s: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 failed: Get "https://api.github.com/repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100": dial tcp 20.207.73.85:443: connectex: A
- 2026-12-23T13:54:59.692Z case-dca1f4ac5553 gate finished
- 2026-12-23T13:54:59.693Z case-dca1f4ac5553 publish started
- 2026-12-23T13:55:20.253Z case-dca1f4ac5553 publish finished
- 2026-12-23T13:55:20.266Z case-dca1f4ac5553 case finished
- 2026-12-23T13:55:20.270Z - crew finished: run over
