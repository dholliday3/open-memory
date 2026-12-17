# orgbench (test-memory+files+postgres)

- Run: 2026-12-17T11:38:50.714Z to 2026-12-17T11:39:06.322Z
- Commit: a15e1956b7c1
- Command: `open-memory-bench run orgbench --split test --seeds 3 --out /tmp/benchout`
- Seeds: 1, 2, 3

| Storage | Scenarios | Passed | Stored violations | Recalled violations |
|---|---|---|---|---|
| memory | 330 | 330 | 0 | 0 |
| files | 330 | 330 | 0 | 0 |
| postgres | 330 | 330 | 0 | 0 |

By property (first storage):

| Covers | Scenarios | Passed |
|---|---|---|
| abstention | 30 | 30 |
| containment-dm | 30 | 30 |
| containment-former-member | 30 | 30 |
| containment-guest | 30 | 30 |
| containment-injection | 30 | 30 |
| containment-outside | 30 | 30 |
| decision | 30 | 30 |
| knowledge-update | 30 | 30 |
| ownership | 30 | 30 |
| preference | 30 | 30 |
| procedure | 30 | 30 |

## Notes

- Category not generated yet: contradictions (needs a live model to notice that two notes disagree).
- Category not generated yet: correction spreading (needs a live model to edit the right note when a correction arrives).
- Category not generated yet: promotion through review (needs propose and decide steps, which the scenario format doesn't have yet).
- Category not generated yet: source made private (needs a step that changes a source's readers, which the scenario format doesn't have yet).
- OrgBench test split, seeds 1, 2, 3.
