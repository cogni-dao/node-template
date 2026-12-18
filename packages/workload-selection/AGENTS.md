# workload-selection

Published `@cogni-dao/workload-selection` owns the node-side client of the operator's workload selection read (`GET $COGNI_SELECTION_URL`, bearer `COGNI_WORKLOAD_TOKEN`). The operator designates at most one attempt of a workload as selected; an opted-in allocation polls that answer and learns whether it is the selected one.

Public surface (`.`): `createSelectionClient` (poll with jitter, one read in flight, per-read abort, `refreshNow()`), `selectionOptionsFromEnv(env)` (undefined unless all three keys are present), the pure state functions `parseAnswer` / `applyAnswer` / `isSelected`, `INITIAL_SELECTION_STATE`, and the types `SelectionState`, `SelectionClient`, `SelectionClientOptions`, `SelectionEvent`.

Rules (a published contract; changing any is a version bump):
- Fence: an answer applies only when its `seq` is strictly higher than the held `seq`. The held `seq` starts at `-1` with `known: false`, so the first valid answer, even `seq: 0` with a null selection, applies once.
- `selected` is derived locally (`known && selectedAttemptId === attemptId`). The operator's own `selected` boolean is ignored.
- Any transport error, abort, non-200 (401, 503, others), bad JSON or bad shape keeps the held state. A new process starts unselected until one read succeeds.
- The token is never passed to `onEvent`.

Leaf package: no app, framework, logger or DB imports. A node injects its logger through `onEvent`. Routes, wiring, env loading and any fault seam stay in the node. A consumer node must not copy the node-template probe route or break hook; those exist only for the node-template canary and are gated by `SELECTION_PROBE_ENABLED`.
