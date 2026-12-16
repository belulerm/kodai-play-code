## Roll out challenge execution on the existing Lovable Cloud backend

Scope: backend ygaywoyauvdcaxqyskiu only, using the files already synced from GitHub commit b967c79 (confirmed as the current HEAD). No source file is edited, the frontend is not published, and nothing else is touched.

### What I checked (read-only, nothing changed yet)

| Item | Current state |
|------|---------------|
| Synced commit | `b967c79 feat: run and grade KodAI challenges through execute-code` is HEAD |
| `challenge_templates` table | Does not exist |
| `challenge_test_cases` table | Does not exist |
| Policies on those tables | None exist |
| `challenges.language` column | Already exists (text, NOT NULL, default `javascript`) |
| `user_progress` unique (user_id, challenge_id) | Exists, so the function's upserts will work |
| Migration `20261212140000_add_challenge_execution_tables.sql` | Pending |
| `execute-code` function | Not deployed (the backend answers "Requested function was not found") |
| `COMPILE_API_KEY` secret | Missing (only the managed `LOVABLE_API_KEY` is listed among user-visible secrets) |

### Build diagnostic from the latest sync

The "Build unsuccessful" entry is a type-check error in the function, not in the frontend:

```text
Check supabase/functions/execute-code/index.ts
TS18048 [ERROR]: 'newXp' is possibly 'undefined'.
    newLevel = Math.floor(newXp / 200) + 1;
                          ~~~~~
    at supabase/functions/execute-code/index.ts:781:35
error: Type checking failed.
```

`supabase/functions/ai-tutor/index.ts` was checked in the same run and reported no error. Per your instruction, I will not edit the file. The value is assigned on the line directly above, so this is a strictness complaint rather than a runtime fault, but the build will keep showing as unsuccessful until that line is fixed in GitHub.

### Steps once approved

1. Apply `supabase/migrations/20261212140000_add_challenge_execution_tables.sql` exactly as written (byte for byte, by file path). Effect:
   - `challenges.language`: no change (the statement is `ADD COLUMN IF NOT EXISTS`, and the column is already there).
   - Creates `challenge_templates` with a read-only policy for signed-in users.
   - Creates `challenge_test_cases` with an index and a policy letting signed-in users read only non-hidden cases.
   - No existing rows, tables or migration history entries are altered or removed.
2. Confirm the schema with a read-only query: both tables, their columns, row-level security enabled, the two policies and the index.
3. Deploy only `execute-code` from the existing, unchanged `index.ts`. `ai-tutor` is not redeployed.
   - If the deploy is rejected because of the type error above, I stop and report the exact message. I will not edit the file or work around it.
4. Confirm the function status with one harmless call that runs no code and writes nothing.
5. Open the secure secrets form for `COMPILE_API_KEY` so the owner can enter it. The value never passes through chat or logs. Until it is saved, the function answers with its own "not configured" message (503).
6. Report: schema state, function status, secret present or not, and the build diagnostic.

### Not touched

- Sign-in settings, existing policies, existing data, migration history
- `ai-tutor` and every source file
- Frontend publishing and Git sync

### Technical notes

- The two new tables start empty. The function reads `challenge_test_cases` for grading, so challenges have no server-side test cases until rows are added; this plan does not seed any.
- The function also accepts `PISTON_API_URL` / `PISTON_API_KEY` as an alternative to `COMPILE_API_KEY`; neither is set, and this plan only requests `COMPILE_API_KEY` as you asked.
- The migration tool records the file as a new migration entry alongside the existing history; it does not rewrite or reset earlier entries.
