# Profile Speed Audit — perf/profile-speed (base dfa68997)

Scope: the member profile surface (`OptimizedProfile` and everything it
mounts) plus the API routes/lib those components call on load. Constraint:
no visual changes — same markup, classes, layout, copy; only fetch shape,
caching and parallelism changed. Method: code audit against the disease
classes in the 2026-11-29 admin audit (sequential waterfalls, duplicate
sibling fetches, per-item sequential awaits, unbounded reads, refetch on
every action). No timings were measured in this pass; savings are stated
as round trips removed, at the ~0.65 s per-call floor the admin audit
measured.

## Fixes applied

1. **My Team tab fetched `/api/profile/my-team` twice, and TeamTasks ran
   its two fetches sequentially.**
   - Evidence: `my-team.tsx` loads the reports itself (or receives them
     as `initialData` from the profile route's extended fetch), then
     mounts `team-tasks.tsx`, whose `fetchTasks` awaited
     `/api/tasks/team` and THEN `/api/profile/my-team` again for the same
     reports (team-tasks.tsx fetchTasks, pre-fix ~L206/L229).
   - Fix: `MyTeam` hands its already-loaded reports to `TeamTasks` via a
     new optional `initialTeamMembers` prop; TeamTasks keeps its own
     fetch only when no hand-over was given (standalone use). MyTeam
     renders TeamTasks only after its own load succeeded (loading/error
     branches return early), so the hand-over is outcome-identical.
   - Removes: 1 duplicate round trip AND the sequential second link of
     the waterfall — the tab now pays only `/api/tasks/team`.

2. **Task detail dialog hydration: up to 4 sequential `getDoc` calls.**
   - Evidence: `task-detail-dialog.tsx` "Name & Data Hydration" effect
     awaited assigner user doc → assignee user doc → project doc →
     badge doc, one after another (pre-fix ~L337–L367).
   - Fix: the four independent lookups now run as one `Promise.all`
     batch; each keeps its own guard (`!assigner.name` etc.) and its own
     try/catch and setter.
   - Removes: up to 3 sequential round trips on every dialog open.

3. **AssignedTasks name cache: sequential `getDoc` loop.**
   - Evidence: `assigned-tasks.tsx` userNameCache effect looped
     `for (const uid of uids) await getDoc(users/uid)` (pre-fix ~L945).
     The set is small (the expanded/dialog task's assigner + assignee)
     but each open paid them end to end.
   - Fix: `Promise.all` over the uid set; per-user fallback
     (`{ name: uid }`) unchanged.
   - Removes: N−1 sequential round trips per dialog/expansion.

4. **Workflow chat participant hydration: sequential `getDoc` loop.**
   - Evidence: `enhanced-workflow-chat.tsx` `fetchUserProfiles` looped
     `for (const userId of missingUserIds) await getDoc(users/userId)`
     (pre-fix ~L283) — one round trip per chat participant/sender before
     names and photos resolved.
   - Fix: `Promise.all` over the missing set; the fetched-set cache
     (mark-before-fetch, merge into existing map) is untouched.
   - Removes: N−1 sequential round trips per chat open.

5. **Profile API dependent phase: warnings read and reports-email
   resolution ran sequentially.**
   - Evidence: `src/app/api/profile/[userId]/route.ts` awaited the
     warnings subcollection read, then awaited `resolveUserEmails` for
     the myTeam reports (pre-fix ~L540/L553). Both depend only on the
     permission flags computed before them, not on each other.
   - Fix: both run as concurrent jobs under the same shared dependent
     read budget (the budget is a shared deadline and is already used
     concurrently by the route's parallel phase). Error semantics kept:
     warnings errors still land in `sectionStatuses.warnings`; email
     failures still leave `email: null`.
   - Removes: 1 sequential round trip on every extended profile load
     for owners/admins.

## Checked and left alone (with reason)

- **Profile route parallel phase** (`route.ts` §1–2): profile, role,
  projects, certificates, tasks, chapters and myTeam already start
  together and are awaited with one `Promise.all`; the client already
  splits core vs extended (`optimized-profile.tsx` ~L318/L332) so the
  shell renders before the heavy sections land. No change needed.
- **AssignedTasks board data**: server-fed `initialTasks` are
  authoritative; the two live Firestore queries run only after a manual
  refresh by design (see the consumption-boundary comment in the file).
  Changing that would change data freshness semantics, not just speed.
- **WorkflowStepsInline / workflow context loader**: already has a
  module cache with stale-while-revalidate plus in-flight request
  dedupe shared across cards (`workflow-steps-inline.tsx`,
  `workflow-context.ts`). No change needed.
- **TaskHistory**: loads lazily on expand only; its two task queries
  already run under `Promise.all` and assigner reads are already
  parallel. No change needed.
- **OrdersTab**: single bounded listener (`where userId == uid`,
  `limit(30)`), mounted only inside its tab. Fine.
- **VacationToggle (leave panel)**: one `/api/leave` fetch on mount plus
  a live listener on the user's own doc; the covering-officer `getDoc`
  is a single conditional read. Fine.
- **ValidationQueue**: one `/api/tasks/review-queue` fetch on mount;
  approve/reject already re-reads the queue only on timeout/504 (the
  2026-12-01 approval fix). Fine.
- **WorkflowVisualizer names effect**: already `Promise.all`. Fine.
- **MyTeam refetch when the server returned an empty team**:
  `my-team.tsx` skips its client fetch only when `initialData.length >
  0`, so a genuinely empty team triggers one client refetch of
  `/api/profile/my-team`. Left alone: the prop cannot distinguish
  "extended sections have not landed yet" (core payload also serialises
  `myTeam: []`) from "landed, truly empty", and skipping the fetch on
  `[]` risks a permanently empty panel if the extended merge races the
  mount. The remaining cost is one bounded call, only for team-less
  users opening that tab.
- **User-provider role fan-out** (admin audit finding 10): custom-role
  resolution reads role-definition docs per slug on session start and
  sits on the profile's critical path too. Left alone: it is the shared
  auth path for the whole app, and session-caching resolved permissions
  carries staleness risk for role changes mid-session — a separate,
  founder-visible decision, not a profile-only change.
- **`/api/tasks/team` and `/api/profile/my-team` server internals**:
  my-team's BFS already parallelises per level (`Promise.all` over
  chunks) and races a shared budget; tasks/team was not found to have a
  sequential waterfall in this pass.
