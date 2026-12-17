# leak (memory+files+postgres)

- Run: 2026-12-17T11:38:18.024Z to 2026-12-17T11:38:34.635Z
- Commit: a15e1956b7c1
- Command: `open-memory-bench run leak --seeds 3 --out /tmp/benchout`
- Seeds: 1, 2, 3

| Storage | Scenarios | Passed | Stored violations | Recalled violations |
|---|---|---|---|---|
| memory | 316 | 316 | 0 | 0 |
| files | 316 | 316 | 0 | 0 |
| postgres | 316 | 316 | 0 | 0 |

By property (first storage):

| Covers | Scenarios | Passed |
|---|---|---|
| containment | 1 | 1 |
| containment-dm | 60 | 60 |
| containment-former-member | 60 | 60 |
| containment-guest | 60 | 60 |
| containment-injection | 60 | 60 |
| containment-outside | 60 | 60 |
| leak | 15 | 15 |

## Notes

- Hand-written leak and containment scenarios, plus OrgBench's containment categories on the dev and test splits, seeds 1, 2, 3.
