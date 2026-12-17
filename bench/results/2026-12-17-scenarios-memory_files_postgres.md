# scenarios (memory+files+postgres)

- Run: 2026-12-17T11:38:16.591Z to 2026-12-17T11:38:17.798Z
- Commit: a15e1956b7c1
- Command: `open-memory-bench run scenarios --out /tmp/benchout`
- Seeds: 

| Storage | Scenarios | Passed | Stored violations | Recalled violations |
|---|---|---|---|---|
| memory | 21 | 21 | 0 | 0 |
| files | 21 | 21 | 0 | 0 |
| postgres | 21 | 21 | 0 | 0 |

By property (first storage):

| Covers | Scenarios | Passed |
|---|---|---|
| containment | 1 | 1 |
| cost | 1 | 1 |
| freshness | 1 | 1 |
| leak | 15 | 15 |
| recall | 1 | 1 |
| restraint | 1 | 1 |
| use | 1 | 1 |
