# Planned recovery drill: Night report 2026-12-23T14-07-55-947Z-412

The overnight run finished 1 task, and nothing needs your attention. Six items hit failures, waits, or restarts, so they're worth a look when you have time. 1 Tirion run ended incomplete and was checked independently.

## Ready for you

- case-8df4e4628f9d: TypeError in applyDiscount, seen 1 time\(s\); commit 27e7a76bbf89, gate success ([pull request](https://github.com/namannaitik34/orders-service/pull/8))

## Needs you

Nothing.

## What went wrong overnight

- 2026-12-23T14:11:45.913Z - crew resumed: planned drill, deadline 2026-12-23T15:07:55.947Z
- 2026-12-23T14:11:45.933Z case-8df4e4628f9d workflow resumed
- 2026-12-23T14:12:09.767Z case-8df4e4628f9d gate retrying: gh pr create in 2s: gh pr list failed: Post "https://api.github.com/graphql": dial tcp 20.207.73.85:443: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.
- 2026-12-23T14:12:32.807Z case-8df4e4628f9d gate retrying: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 in 2s: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 failed: Get "https://api.github.com/repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100": dial tcp 20.207.73.85:443: connectex: A
- 2026-12-23T14:12:56.567Z case-8df4e4628f9d gate retrying: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 in 4s: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 failed: Get "https://api.github.com/repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100": dial tcp 20.207.73.85:443: connectex: A
- 2026-12-23T14:13:28.038Z case-8df4e4628f9d publish retrying: gh pr ready in 2s: gh pr ready failed: Post "https://api.github.com/graphql": dial tcp 20.207.73.85:443: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.

## Timeline

- 2026-12-23T14:07:55.953Z - crew started: planned drill, deadline 2026-12-23T15:07:55.947Z
- 2026-12-23T14:07:55.989Z case-8df4e4628f9d investigate started
- 2026-12-23T14:08:04.839Z case-8df4e4628f9d investigate finished
- 2026-12-23T14:08:04.840Z case-8df4e4628f9d reproduce started
- 2026-12-23T14:08:56.256Z case-8df4e4628f9d reproduce unconfirmed: tirion ended incomplete; checking its work independently
- 2026-12-23T14:08:57.970Z case-8df4e4628f9d reproduce finished
- 2026-12-23T14:08:57.971Z case-8df4e4628f9d fix started
- 2026-12-23T14:09:47.069Z case-8df4e4628f9d fix finished
- 2026-12-23T14:09:47.070Z case-8df4e4628f9d gate started
- 2026-12-23T14:11:45.913Z - crew resumed: planned drill, deadline 2026-12-23T15:07:55.947Z
- 2026-12-23T14:11:45.933Z case-8df4e4628f9d workflow resumed
- 2026-12-23T14:11:45.961Z case-8df4e4628f9d gate started
- 2026-12-23T14:12:09.767Z case-8df4e4628f9d gate retrying: gh pr create in 2s: gh pr list failed: Post "https://api.github.com/graphql": dial tcp 20.207.73.85:443: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.
- 2026-12-23T14:12:32.807Z case-8df4e4628f9d gate retrying: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 in 2s: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 failed: Get "https://api.github.com/repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100": dial tcp 20.207.73.85:443: connectex: A
- 2026-12-23T14:12:56.567Z case-8df4e4628f9d gate retrying: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 in 4s: gh api repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100 failed: Get "https://api.github.com/repos/namannaitik34/orders-service/commits/\[redacted\]/check-runs?per\_page=100": dial tcp 20.207.73.85:443: connectex: A
- 2026-12-23T14:13:01.810Z case-8df4e4628f9d gate finished
- 2026-12-23T14:13:01.811Z case-8df4e4628f9d publish started
- 2026-12-23T14:13:28.038Z case-8df4e4628f9d publish retrying: gh pr ready in 2s: gh pr ready failed: Post "https://api.github.com/graphql": dial tcp 20.207.73.85:443: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.
- 2026-12-23T14:13:31.723Z case-8df4e4628f9d publish finished
- 2026-12-23T14:13:31.736Z case-8df4e4628f9d case finished
- 2026-12-23T14:13:31.740Z - crew finished: run over
