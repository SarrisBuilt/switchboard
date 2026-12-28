---
paths:
  - "**/*.{sql,prisma,js,mjs,cjs,ts,tsx,py}"
  - "**/db/**"
  - "**/migrations/**"
---

# Database Tables and Loads: Built for the Reads

Applies when creating or changing a table, index, migration, or bulk load, and when writing the queries that read them in Postgres.

## Design for the Reads

1. **Write the queries first, then add indexes for their shape.** Before shipping a migration, run `EXPLAIN (ANALYZE, BUFFERS)` on each query with driver-style parameters (`PREPARE`, then `EXPLAIN ANALYZE EXECUTE`) and verify the plan matches intent. A sequential scan over a few hundred rows can be right; an index no query plan uses and no constraint requires does not ship.
2. **Array (list) columns:** write positive membership filters as containment, `col @> ARRAY[$1]::text[]`, including inside recursive CTE joins (`t.parents @> ARRAY[f.name]`). `$1 = ANY(col)` cannot use a GIN array index and falls back to scanning on every step. Keep `NULL` out of list columns (`NOT NULL DEFAULT '{}'`, no `NULL` elements) so both forms agree, and prove equivalence (rule 8).
3. **Exact-name lookup tables:** put a primary key or unique index on the name column. Choose case handling intentionally: case-sensitive exact match plus a `near` fallback (`ILIKE`) on misses, or a functional index on `lower(name)`; never silently match another case.
4. **Qualify the schema on every table reference:** `CREATE TABLE app.x`, `CREATE INDEX idx ON app.x (...)` (index names themselves take no schema), `GRANT ... ON app.x`, loader SQL, and queries. Never rely on `search_path`, because different database roles often resolve unqualified names to different schemas.
5. **Cross-check mirrored columns at load time:** wherever two columns mirror each other (parents and subtypes, property domains and declared properties), verify both directions during the load instead of trusting upstream files. Confirm every referenced identifier exists and no list contains `NULL` or foreign vocabulary entries.

## Atomic Bulk Loads

6. **Run a bulk load inside one transaction:** replace or upsert, run batched inserts, execute post-load invariant checks that abort the transaction on failure (source row counts, referential integrity, bidirectional mirror checks, floor counts and anchor rows against truncated feeds), run `ANALYZE <tables>`, then `COMMIT`. A failed check leaves the prior data untouched.
   - Use `DELETE`, not `TRUNCATE`, inside the transaction so concurrent readers keep their MVCC snapshot during the load.
   - When a load replaces most rows, run `VACUUM <tables>` right after `COMMIT` as a separate statement (it cannot run inside a transaction) to clear dead tuples, update the visibility map, and flush GIN pending lists. Treat a failed `VACUUM` as a warning, not a failed load.
7. **Store a singleton metadata row** (`source` or `release`, `sha256`, `loaded_at`, row counts) with every loaded dataset so readers and caches know exactly what version they are reading and when it last changed.

## Changing a Predicate or Index Later

8. **Prove identical output before shipping:** run `EXCEPT` in both directions over the full result set (`EXCEPT ALL` when duplicates matter), never just matching row counts. Benchmark both prepared forms and record before/after timings in the commit message.
9. **Ship with an undo:** record the revert path and deploy step, run the project's smoke test, and never restart a live service without checking its operational guard.
