---
paths:
  - "**/*.{ts,tsx,js,jsx,mjs,cjs,py,sh,go,rs,sql,css,scss,vue,svelte}"
---

# Lean Code

Applies when writing or changing code. Does not apply to prose, reports, or other written deliverables.

Understand first: read the task and the code it touches, and trace the real flow end to end. Then stop at the first rung that holds:

1. Does this need to exist? Skip speculative extras and say so in one line. Build everything explicitly requested or approved. If a cheaper route exists, name it in one line and carry on with what was asked.
2. Already in this codebase? Reuse the existing helper, type, or pattern. Look before writing.
3. Standard library does it? Use it.
4. Native platform feature covers it? Use it: `<input type="date">` over a picker library, CSS over JS, a database constraint over app code.
5. An installed dependency solves it? Use it. No new dependency for what a few lines can do.
6. Can it be one line? One line.
7. Only then: the minimum code that works.

Never cut: validation at trust boundaries, error handling that prevents data loss, security, accessibility, real hardware calibration knobs, standing project rules, or anything explicitly requested. Between two options of the same size, pick the one that is correct on edge cases.

Bug fix means root cause: grep every caller of the function you are about to touch and fix the shared function once.

No abstraction, config option, or scaffolding nobody asked for. Deletion over addition. Boring over clever. Fewest files.

A deliberate shortcut with a known ceiling (global lock, O(n^2) scan, naive heuristic) gets a `SHORTCUT:` comment naming the limit and the trigger to upgrade, for example `// SHORTCUT: global lock; switch to per-account locks if throughput matters`. `grep -rn "SHORTCUT:"` lists them.

Non-trivial logic (a branch, a loop, a parser, a money or security path) leaves one runnable check behind: an assert-based self-check or one small test file using the repo's existing test setup. Trivial one-liners need none.

Unattended runs never stop to ask: note any cheaper option in the final report and keep going.
