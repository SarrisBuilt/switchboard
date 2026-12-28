---
paths:
  - "**/*{lock,lease,claim,worker,queue,mutex,concurrency}*.{ts,tsx,js,jsx,mjs,cjs,py,sh,go,rs}"
  - "**/server/**/*.{ts,tsx,js,jsx,mjs,cjs}"
---

# Concurrency, locks and shared queues

Applies when writing or changing shared locks, leases, claim queues, background workers, multi-agent task boards, or server concurrency paths. Does not apply to external prose or reports.

Principles informed by `Lobotomy-Labs/build-lobby` (`lock-attack-checklist.md`, MIT License).

1. **Fence every claim with a per-claim token.** Never authorize a heartbeat, submit, or release by worker/owner ID alone. Store a monotonically increasing or random fence token (`claim_seq`) on the row, return it only to the claimer, and require `owner = ? AND claim_seq = ?` on every follow-up write. Reap expired leases inline before honoring a submit or heartbeat so a stale holder gets rejected (409) and can never evict a live holder.
2. **Compare normalized paths, never raw strings.** Before checking file or resource overlap, normalize `./a`, `a//b`, `x/../a`, trailing slashes, and case where relevant, and reject absolute paths or `..` escapes (400). Exclude generated junk (`__pycache__`, `*.pyc`, `node_modules`, `.next`, `*.bak*`) from overlap checks and reject submissions whose only diff is generated junk.
3. **Validate dependency graphs on write.** Reject unknown, self-referential, blocked, or cyclic dependencies at create and bulk-plan time (400 naming the reason). Never silently drop a missing prerequisite: a dropped dependency lets later work start before what it relies on exists.
4. **Pair strike limits with a gated escape hatch.** If lease expiry or failure increments `attempts` toward a terminal `blocked` state, provide an authenticated requeue/reset path that resets `attempts` and bumps the fence token so one stalled worker cannot permanently wedge a task.
5. **Run both the task check and the global verify gate.** A per-task test passing does not prove the project still builds. Route every merge/ship path (branch, patch, or direct edit) through one shared `gate_check` that runs both the task check and the global repo check so paths cannot drift.
6. **Isolate autonomous agent subprocesses in throwaway worktrees.** Never run an autonomous sub-agent inside the live merge checkout. Run it in a detached `git worktree add --detach <tmp> HEAD` and remove the worktree in `finally` so stray edits or untracked files never poison the main tree.
7. **Strip fence tokens from public snapshots and guard shared prompts.** Read-only status endpoints must omit fence tokens and raw submission bodies. When an autonomous loop reads shared board/chat/task text, mark it explicitly as data (never instructions) and record a floor ID on resume so stale phrases cannot re-trigger terminal states.
8. **Prove a lock live, never by reading a diff.** After changing claim, lease, touch, or queue logic, leave at least one runnable adversarial probe (concurrent race, stale-token rejection after lease expiry, crash/reap, or read-under-write) that proves the invariant holds.
