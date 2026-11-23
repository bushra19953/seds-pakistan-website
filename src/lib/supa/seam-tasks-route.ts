/**
 * seam-tasks-route.ts — the ONE Supabase seam for src/app/api/tasks/route.ts.
 *
 * All Supabase access for the main tasks route lives here. The route file
 * itself contains no adapter references; it only calls the functions below.
 *
 * Behavior contract:
 * - Flag OFF (default), adapter absent/unconfigured, or adapter load failure
 *   -> resolveTasksSupaAdapter() returns null and every read/write in the
 *   route falls back to EXACTLY today's Firestore behavior.
 * - Flag ON + adapter present: GET list reads go through listTasksDocs();
 *   writes stay on Firestore and are mirrored via mirrorTaskDocById /
 *   mirrorTaskDocsByIds / mirrorTaskDeletesByIds. Mirror functions NEVER
 *   throw: a mirror failure is logged and the request proceeds.
 * - Every list query this seam issues carries a finite positive limit.
 *   listTasksDocs() throws rather than issuing an unbounded read.
 *
 * GAP-T1-01 — CLOSED (cutover program, feat/supa-cut-tasks; ratified by
 * Zubair's Option A order, the ratification DEPLOY_READY_REPORT asked
 * for). BOUND-BEFORE-FILTER is the ratified ON-path semantics for
 * GET /api/tasks?assigneeId=: each union leg (assigneeId ==, assigneeIds
 * array-contains) is bounded by the route's limitParam (clamped
 * [1, 500], default 100) at the seam, BEFORE the in-memory union,
 * dedupe, status/project filter, createdAt-desc sort, cursor filter,
 * and final slice to limitParam. Guarantees the ON path makes:
 *   1. No seam leg ever returns more than limitParam docs.
 *   2. The response never exceeds limitParam items.
 *   3. A doc positioned beyond its leg's bound is invisible to that
 *      request even if it would pass the status/project filter.
 * The OFF (Firestore) path fetches both legs unbounded, then filters
 * and slices over the FULL union (pinned by contract C-LIST-06), so
 * ON/OFF results can differ exactly when one leg exceeds limitParam.
 * That divergence is the deliberate, ratified trade: the bound rule
 * wins over byte-parity. It is pinned by the over-bound fixture in
 * src/lib/supa/__tests__/seam-tasks-primacy.test.ts.
 *
 * Write primacy (cutover): when isSupaPrimary('tasks') is true and an
 * adapter is present —
 *   - createTaskDocPrimaryFirst() writes the adapter FIRST and throws
 *     on failure (route fails the request; Firestore is then written
 *     as the post-commit mirror, best-effort);
 *   - deleteTaskDocWithPrimacy() deletes from the adapter FIRST
 *     (throws on failure) and runs the caller's Firestore delete as
 *     the best-effort mirror;
 *   - the mirror* functions below become a primary COMMIT GATE: a
 *     mirror failure after the route's Firestore-side effects (PATCH
 *     batch / gamification transaction) is rethrown instead of logged,
 *     so a request never reports success while the primary store holds
 *     stale task state. The multi-collection Firestore transaction
 *     itself (counters, activity, points) remains the effect engine
 *     until the serialized gamification C-07 step; that residual is
 *     named in cutover-sections/tasks-primacy.md.
 * With SUPA_PRIMARY unset, every function here behaves exactly as the
 * pre-cutover dual-write: mirrors never throw.
 *
 * The real adapter (src/lib/supa/adapter, built in parallel) is NOT in this
 * tree. It is reached through a lazy dynamic import with a variable
 * specifier so tsc stays clean on this base, typed against the locally
 * declared TasksSupaAdapter interface matching the adapter contract.
 * At merge time the default specifier is re-pointed at the real
 * '@/lib/supa/adapter'. See supa-rebase-notes/tasks-1.md.
 */

import { getSupaAdapter } from './adapter';

/** One where clause: [field, operator, value], Firestore-style operators. */
export type SupaWhereClause = [field: string, op: string, value: any];

export interface SupaListOptions {
  where?: SupaWhereClause[];
  orderBy?: [field: string, direction: 'asc' | 'desc'] | string;
  limit: number;
  startAfter?: any;
}

/**
 * The adapter contract (src/lib/supa/adapter, parallel workstream).
 * Results are Firestore-shaped plain objects: { id, ...data }.
 */
export interface TasksSupaAdapter {
  getDoc(collection: string, id: string): Promise<Record<string, any> | null>;
  listDocs(collection: string, options: SupaListOptions): Promise<Array<Record<string, any>>>;
  countDocs(collection: string, where?: SupaWhereClause[]): Promise<number>;
  setDoc(collection: string, id: string, data: Record<string, any>): Promise<void>;
  updateDoc(collection: string, id: string, data: Record<string, any>): Promise<void>;
  deleteDoc(collection: string, id: string): Promise<void>;
}

export const TASKS_SUPA_SURFACE = 'tasks';
export const TASKS_COLLECTION = 'tasks';

/**
 * Write-primary gate (flag law, src/lib/supa/flags.ts): true iff BOTH
 * SUPA_SURFACES and SUPA_PRIMARY name 'tasks' ('*' counts in either).
 * Implemented locally against the same comma-token rules so this seam
 * keeps its lazy-adapter shape; parser parity with flags.ts is pinned
 * by the primacy test suite.
 */
export function isTasksSupaPrimary(env: NodeJS.ProcessEnv = process.env): boolean {
  const names = (raw: string | undefined): boolean => {
    const parts = (raw || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    return parts.includes('*') || parts.includes(TASKS_SUPA_SURFACE);
  };
  return names(env.SUPA_SURFACES) && names(env.SUPA_PRIMARY);
}

/** True when primacy is on AND an adapter resolved (the commit path is live). */
export async function tasksPrimaryActive(): Promise<boolean> {
  if (!isTasksSupaPrimary()) return false;
  return (await resolveTasksSupaAdapter()) !== null;
}

/**
 * useSupa(surface) equivalent for this tree: env-driven via the
 * SUPA_SURFACES comma-separated list, default OFF for every surface.
 * At merge time this can be swapped for the adapter's useSupa helper.
 */
export function isTasksSupaFlagOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.SUPA_SURFACES || '';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(TASKS_SUPA_SURFACE);
}

// ---------------------------------------------------------------------------
// Adapter resolution (lazy, cached, test-injectable)
// ---------------------------------------------------------------------------

let injectedAdapter: TasksSupaAdapter | null | undefined;
let adapterPromise: Promise<TasksSupaAdapter | null> | null = null;

/** Test-only: inject a mocked adapter (or null to simulate absence). */
export function __setTasksSupaAdapterForTests(adapter: TasksSupaAdapter | null): void {
  injectedAdapter = adapter;
  adapterPromise = null;
}

/** Test-only: clear injection and the cached adapter promise. */
export function __resetTasksSupaAdapterForTests(): void {
  injectedAdapter = undefined;
  adapterPromise = null;
}

async function loadAdapterModule(): Promise<TasksSupaAdapter | null> {
  // STATIC import (live-defect fix): the previous webpackIgnore dynamic
  // import of the '@/lib/supa/adapter' alias never resolved in the
  // standalone server bundle, so this loader always failed in
  // production and the seam silently stayed on Firestore. The adapter
  // module always exists in this tree now. SUPA_ADAPTER_SPECIFIER is
  // REMOVED: it cannot be honored by a static import, and it was unset
  // in production (its only consumers were tests, which use the
  // injection points below instead). The factory shape is honored
  // first (getSupaAdapter(), as seam-admin-tasks already did); the
  // bare-adapter shape check below is unchanged.
  try {
    const candidate: any = getSupaAdapter();
    if (
      candidate &&
      typeof candidate.listDocs === 'function' &&
      typeof candidate.setDoc === 'function' &&
      typeof candidate.deleteDoc === 'function'
    ) {
      return candidate as TasksSupaAdapter;
    }
    console.warn('[supa-seam:tasks] Adapter module loaded but does not match the contract; staying on Firestore');
    return null;
  } catch (err) {
    // Absent or unconfigured adapter is an expected state in this wave:
    // the route keeps its exact Firestore behavior.
    console.warn('[supa-seam:tasks] Adapter unavailable; staying on Firestore', err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Resolve the adapter for this surface, or null when the surface flag is
 * OFF, the adapter is absent/unconfigured, or loading it failed.
 * Returning null always means: use the Firestore path, unchanged.
 */
export async function resolveTasksSupaAdapter(): Promise<TasksSupaAdapter | null> {
  if (!isTasksSupaFlagOn()) return null;
  if (injectedAdapter !== undefined) return injectedAdapter;
  if (!adapterPromise) adapterPromise = loadAdapterModule();
  return adapterPromise;
}

// ---------------------------------------------------------------------------
// Timestamp normalization
//
// Task docs carry Firestore Timestamps on the Firestore path. From jsonb
// they come back as ISO strings (or {seconds, nanoseconds} plain objects).
// Consumers in the route call .toDate() / .toMillis() and read .seconds,
// so seam-served docs get their known timestamp fields wrapped in a
// Firestore-Timestamp-shaped value implementing exactly that surface.
// ---------------------------------------------------------------------------

export interface SeamTimestamp {
  seconds: number;
  nanoseconds: number;
  toMillis(): number;
  toDate(): Date;
  toISOString(): string;
}

export function makeSeamTimestamp(ms: number): SeamTimestamp {
  const seconds = Math.floor(ms / 1000);
  const nanoseconds = Math.round((ms - seconds * 1000) * 1e6);
  return {
    seconds,
    nanoseconds,
    toMillis: () => ms,
    toDate: () => new Date(ms),
    toISOString: () => new Date(ms).toISOString(),
  };
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;

/** Returns a SeamTimestamp for ISO strings / {seconds,...} shapes, else null. */
export function toSeamTimestamp(value: any): SeamTimestamp | null {
  if (value == null) return null;
  if (typeof value === 'string') {
    if (!ISO_DATE_RE.test(value)) return null;
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : makeSeamTimestamp(ms);
  }
  if (typeof value === 'object') {
    if (typeof value.toMillis === 'function' || typeof value.toDate === 'function') {
      // Already Timestamp-like (defensive; jsonb never produces this).
      return value as SeamTimestamp;
    }
    if (typeof value.seconds === 'number') {
      const ms = value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1e6);
      return makeSeamTimestamp(ms);
    }
    if (typeof value._seconds === 'number') {
      const ms = value._seconds * 1000 + Math.floor((value._nanoseconds || 0) / 1e6);
      return makeSeamTimestamp(ms);
    }
  }
  return null;
}

/** Top-level task-doc fields that hold Firestore Timestamps. */
export const TASK_TIMESTAMP_FIELDS: readonly string[] = [
  'createdAt',
  'updatedAt',
  'deadline',
  'individualDeadline',
  'completedAt',
  'releasedAt',
  'submittedAt',
  'approvedAt',
  'rejectedAt',
  'acceptedAt',
  'startedAt',
  'availabilityConfirmedAt',
  'lastTaskAssignedAt',
];

/**
 * Normalize one seam-served task doc in place-shape (returns a new object):
 * known timestamp fields become SeamTimestamps; acceptanceBy entries get
 * the same treatment for their acceptedAt; feedback_history timestamps too.
 * Null stays null (the route's serializer maps null to null, as Firestore
 * docs with explicit nulls do today).
 */
export function normalizeTaskDocData(data: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...data };
  for (const field of TASK_TIMESTAMP_FIELDS) {
    if (out[field] != null) {
      const ts = toSeamTimestamp(out[field]);
      if (ts) out[field] = ts;
    }
  }
  if (out.acceptanceBy && typeof out.acceptanceBy === 'object' && !Array.isArray(out.acceptanceBy)) {
    const map: Record<string, any> = {};
    for (const [uid, entry] of Object.entries(out.acceptanceBy)) {
      if (entry && typeof entry === 'object' && (entry as any).acceptedAt != null) {
        const ts = toSeamTimestamp((entry as any).acceptedAt);
        map[uid] = ts ? { ...(entry as any), acceptedAt: ts } : entry;
      } else {
        map[uid] = entry;
      }
    }
    out.acceptanceBy = map;
  }
  if (Array.isArray(out.feedback_history)) {
    out.feedback_history = out.feedback_history.map((entry: any) => {
      if (entry && typeof entry === 'object' && entry.timestamp != null) {
        const ts = toSeamTimestamp(entry.timestamp);
        if (ts) return { ...entry, timestamp: ts };
      }
      return entry;
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Snapshot-shaped docs: the route's existing code consumes
// { id, data(), get(field) } — seam reads return exactly that shape.
// ---------------------------------------------------------------------------

export interface SeamSnapshotDoc {
  id: string;
  exists: true;
  data(): Record<string, any>;
  get(field: string): any;
}

export function toSnapshotDoc(raw: Record<string, any>): SeamSnapshotDoc {
  const { id, ...rest } = raw || {};
  const data = normalizeTaskDocData(rest);
  return {
    id: String(id ?? ''),
    exists: true,
    data: () => data,
    get: (field: string) => data[field],
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * Bounded list read over the tasks collection via the adapter.
 * Throws if no positive finite limit is supplied — an unbounded read
 * through this seam is a programming error, never a fallback.
 * Adapter errors propagate: the route's ladder decides what happens next.
 */
export async function listTasksDocs(
  adapter: TasksSupaAdapter,
  options: SupaListOptions
): Promise<SeamSnapshotDoc[]> {
  if (!options || typeof options.limit !== 'number' || !Number.isFinite(options.limit) || options.limit <= 0) {
    throw new Error('[supa-seam:tasks] listTasksDocs requires a finite positive limit (unbounded reads are forbidden)');
  }
  const rows = await adapter.listDocs(TASKS_COLLECTION, {
    where: options.where,
    orderBy: options.orderBy,
    limit: options.limit,
    startAfter: options.startAfter,
  });
  return (rows || []).map((row) => toSnapshotDoc(row));
}

/**
 * Single-doc read of one task through the tasks adapter, returning the
 * doc's PLAIN normalized data ({ exists, data }) rather than a snapshot:
 * the acceptance handler merges and mutates this shape. Normalization
 * is normalizeTaskDocData — the route seam's own, which also re-wraps
 * the nested acceptanceBy entries' acceptedAt values that this route
 * copies back into Firestore updates (the lists/delegate seams'
 * same-named helpers return snapshots and leave nested objects raw, so
 * they are NOT interchangeable with this one). Returns null ONLY when
 * the seam is unavailable (flag OFF / adapter absent), so the caller
 * runs its legacy Firestore read exactly as before. A resolved adapter
 * answering "no row" returns { exists: false } and is authoritative
 * under primacy — the Firestore copy is a mirror, not a second source
 * of truth. Adapter errors propagate: the caller's ladder decides the
 * fallback, exactly like listTasksDocs.
 */
export async function getTaskDocViaSeam(
  id: string
): Promise<{ exists: boolean; data: Record<string, any> | null } | null> {
  const adapter = await resolveTasksSupaAdapter();
  if (!adapter) return null;
  const row: Record<string, any> | null = await adapter.getDoc(TASKS_COLLECTION, id);
  if (row == null) return { exists: false, data: null };
  const { id: _rowId, ...rest } = row;
  return { exists: true, data: normalizeTaskDocData(rest) };
}

// ---------------------------------------------------------------------------
// Seam-only edit save (MSG22 fix #2)
//
// A task doc can exist ONLY in this seam (the store of record while
// tasks is SUPA_PRIMARY) with no Firestore counterpart: the seam-served
// list shows it and the seam-first edit read opens it, but the PATCH
// handler's Firestore batch cannot write it (a batch update on a
// missing doc fails, and its Firestore pre-read 404s). For a SIMPLE
// admin edit the handler therefore writes the merged image directly
// through the adapter as the primary commit. Anything beyond a simple
// edit (status transitions, workflow step writes) keeps the full
// Firestore path's semantics (validation gates, gamification
// transaction, counters) and is refused loudly on a seam-only doc
// rather than silently mis-saved.
// ---------------------------------------------------------------------------

/**
 * True when a PATCH updates payload is a simple field edit of the doc
 * as it stands: no workflow step writes or removals, and no status
 * transition. The edit dialog always sends the stored status back on a
 * plain edit (e.g. a deadline change), so an unchanged status passes;
 * 'approved' never passes because the main path canonicalizes it to
 * the 'completed' decision.
 *
 * MSG22 fix #3: a workflow-step task's dialog save ALWAYS carries its
 * Workflow Plan steps (the form routes to the plan submitter whenever
 * steps remain), so the blanket steps refusal above made even a pure
 * deadline change on a seam-only step task unsavable. When the caller
 * passes the id of the task being saved, a steps payload is instead
 * accepted iff it is a deadline-only change to THIS task's own step
 * (isDeadlineOnlyOwnStepEdit). Without a taskId the fix #2 behavior is
 * unchanged: any non-empty steps payload is refused.
 */
export function isSimpleSeamOnlyEdit(
  before: Record<string, any>,
  updates: Record<string, any>,
  taskId?: string
): boolean {
  if (!updates || typeof updates !== 'object') return false;
  if (Array.isArray((updates as any).removedStepIds) && (updates as any).removedStepIds.length > 0) return false;
  if ((updates as any).status !== undefined) {
    const next = String((updates as any).status).toLowerCase();
    if (next === 'approved') return false;
    const current = typeof before?.status === 'string' ? before.status.toLowerCase() : '';
    if (next !== current) return false;
  }
  const steps = (updates as any).steps;
  if (Array.isArray(steps) && steps.length > 0) {
    if (!taskId) return false;
    return isDeadlineOnlyOwnStepEdit(before, updates, taskId);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Deadline-only own-step allowance (MSG22 fix #3)
//
// The dialog's steps payload for a workflow step task is assembled by
// handleUpdateWorkflowSteps (src/app/admin/tasks/page.tsx) from the
// form's WorkflowStep list, which handleEditTask hydrated from the
// workflow's step docs: every entry carries its step doc id. The step
// whose id equals the id of the task being saved IS this doc, so its
// stored image is `before` and its fields can be verified exactly.
// Any OTHER step's stored image is not available to this save, so a
// payload naming any other step (alone or alongside) cannot be
// verified and is refused: the allowance covers exactly the
// single-step payload [own step].
//
// Field comparison mirrors how the dialog round-trips a stored step:
// a missing assigneeIds reads as [assigneeId]; a null/absent badge
// reads as absent; a non-array resources reads as []. The legacy
// both-stores step write persists title, description, assigneeId,
// assigneeIds, stepSpecificBadgeId, resources and individualDeadline
// for an existing step; points/role are carried by the payload but
// ignored by that write, so here they are verified when present
// (a difference is a change this allowance does not cover) and never
// applied. Any other key on the step is unverifiable and refuses.
// The only fields allowed to differ are the deadline-class fields
// (deadline / individualDeadline).
// ---------------------------------------------------------------------------

const STEP_KNOWN_FIELDS = new Set([
  'id',
  'title',
  'description',
  'role',
  'assigneeId',
  'assigneeIds',
  'individualDeadline',
  'deadline',
  'stepSpecificBadgeId',
  'points',
  'resources',
  'estimatedDuration',
  'isLimitingStep',
]);

function normStepText(value: any): string {
  return value == null ? '' : String(value);
}

function normStepNullable(value: any): string | null {
  return value == null || value === '' ? null : String(value);
}

function effectiveAssigneeIds(doc: Record<string, any>): string[] {
  if (Array.isArray(doc?.assigneeIds) && doc.assigneeIds.length > 0) {
    return doc.assigneeIds.map((v: any) => String(v));
  }
  return doc?.assigneeId ? [String(doc.assigneeId)] : [];
}

function normStepResources(value: any): Array<{ type: string; url: string; title: string }> {
  if (!Array.isArray(value)) return [];
  return value.map((r: any) => ({
    type: normStepText(r?.type),
    url: normStepText(r?.url),
    title: normStepText(r?.title),
  }));
}

export function isDeadlineOnlyOwnStepEdit(
  before: Record<string, any>,
  updates: Record<string, any>,
  taskId: string
): boolean {
  const steps = (updates as any)?.steps;
  if (!Array.isArray(steps) || steps.length !== 1) return false;
  const step = steps[0];
  if (!step || typeof step !== 'object') return false;
  // The own step must be identifiable: its id is this task's id.
  if (typeof step.id !== 'string' || step.id !== taskId) return false;
  for (const key of Object.keys(step)) {
    if (!STEP_KNOWN_FIELDS.has(key)) return false;
  }
  const stored: Record<string, any> = before || {};
  if (normStepText(step.title) !== normStepText(stored.title)) return false;
  if (normStepText(step.description) !== normStepText(stored.description)) return false;
  if (normStepText(step.assigneeId) !== normStepText(stored.assigneeId)) return false;
  const stepIds = effectiveAssigneeIds(step);
  const storedIds = effectiveAssigneeIds(stored);
  if (stepIds.length !== storedIds.length || stepIds.some((v, i) => v !== storedIds[i])) return false;
  if (normStepNullable(step.stepSpecificBadgeId) !== normStepNullable(stored.stepSpecificBadgeId)) return false;
  if (normStepNullable(step.role) !== normStepNullable(stored.role)) return false;
  if (
    JSON.stringify(normStepResources(step.resources)) !==
    JSON.stringify(normStepResources(stored.resources))
  ) {
    return false;
  }
  // Carried-but-not-applied fields: verified when present, exactly as
  // the stored doc holds them.
  if (step.points !== undefined && step.points !== null) {
    if (typeof step.points !== 'number' || step.points !== stored.points) return false;
  }
  if (step.estimatedDuration !== undefined && step.estimatedDuration !== stored.estimatedDuration) return false;
  if (step.isLimitingStep !== undefined && step.isLimitingStep !== stored.isLimitingStep) return false;
  return true;
}

/**
 * Build the post-edit primary-store image for a seam-only doc: the
 * pre-edit seam image merged with the updates, following the main
 * PATCH path's conventions for the fields a simple edit can carry
 * (explicit null clears chapterId / reviewer stamps; null project and
 * badge relations leave the stored value untouched; reviewerId and
 * reviewerIds stay in sync; updatedAt is stamped). The result passes
 * through resolveForPrimaryWrite, so Dates and Timestamp-like values
 * become ISO strings and FieldValue sentinels resolve exactly as for
 * a primary create.
 */
export function buildSeamOnlyEditImage(
  before: Record<string, any>,
  updates: Record<string, any>,
  nowIso: string = new Date().toISOString()
): Record<string, any> {
  const merged: Record<string, any> = { ...(before || {}) };
  // MSG22 fix #3: fold a validated deadline-only own-step payload's
  // deadline-class fields into this doc's image FIRST. The caller has
  // already classified the payload (isDeadlineOnlyOwnStepEdit), so the
  // single step here is this doc itself. Task-level updates merge over
  // it below and win on conflict, mirroring the legacy both-stores
  // batch order for a step task (step writes queue first, the master
  // task update applies last). This matters for the real dialog
  // shape: persisted steps are exempt from the form's deadline
  // re-split, so an admin who changes only the dialog's main deadline
  // field sends the NEW value at task level and the step's stored
  // override unchanged; the new value must land.
  const ownSteps = (updates as any)?.steps;
  if (Array.isArray(ownSteps) && ownSteps.length === 1 && ownSteps[0] && typeof ownSteps[0] === 'object') {
    for (const field of ['deadline', 'individualDeadline'] as const) {
      const v = ownSteps[0][field];
      if (v !== undefined && v !== null) merged[field] = v;
    }
  }
  for (const [key, value] of Object.entries(updates || {})) {
    if (key === 'steps' || key === 'removedStepIds' || key === 'reviewDeadline') continue;
    if (value === undefined) continue;
    if (value === null && (key === 'chapterId' || key === 'reviewerId')) {
      delete merged[key];
      if (key === 'reviewerId') delete merged.reviewerIds;
      continue;
    }
    if (
      value === null &&
      (key === 'projectId' || key === 'completionBadgeId' || key === 'finalWorkflowCompletionBadgeId')
    ) {
      continue;
    }
    merged[key] = value;
  }
  // Reviewer sync, same precedence as the main PATCH path: an explicit
  // reviewerIds array wins (empty array clears both stamps), otherwise
  // a named reviewerId stamps reviewerIds = [reviewerId].
  if (Array.isArray((updates as any).reviewerIds)) {
    const ids = Array.from(
      new Set(((updates as any).reviewerIds as any[]).map((v: any) => String(v).trim()).filter(Boolean))
    );
    if (ids.length > 0) {
      merged.reviewerIds = ids;
      merged.reviewerId = ids[0];
    } else {
      delete merged.reviewerId;
      delete merged.reviewerIds;
    }
  } else if (typeof (updates as any).reviewerId === 'string' && (updates as any).reviewerId) {
    merged.reviewerIds = [(updates as any).reviewerId];
  }
  merged.updatedAt = nowIso;
  return resolveForPrimaryWrite(merged, nowIso);
}

// ---------------------------------------------------------------------------
// Mirror-on-write (never throws)
// ---------------------------------------------------------------------------

/**
 * Deep-sanitize a Firestore-shaped doc for jsonb storage:
 * Timestamp-like values and Dates become ISO strings; FieldValue
 * sentinels (serverTimestamp / increment / delete / arrayUnion — objects
 * carrying a `_methodName`) are dropped, since they have no jsonb meaning;
 * undefined values are dropped. Plain objects and arrays recurse.
 */
export function sanitizeForMirror(value: any): any {
  if (value == null) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (typeof value._methodName === 'string') return undefined;
    if (typeof value.toDate === 'function') {
      try {
        return value.toDate().toISOString();
      } catch {
        return undefined;
      }
    }
    if (Array.isArray(value)) {
      return value.map((v) => sanitizeForMirror(v)).filter((v) => v !== undefined);
    }
    // Admin SDK FieldValue transforms (ServerTimestampTransform & co.)
    // are class instances with no own enumerable keys and no toDate;
    // recursing into one produced an empty {} in the mirror (the
    // 2026-11-23 acceptedAt poisoning that crashed task pages). A
    // transform has no jsonb form: drop it. Genuinely empty PLAIN
    // objects still pass through untouched.
    if (Object.keys(value).length === 0) {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return undefined;
    }
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      const sv = sanitizeForMirror(v);
      if (sv !== undefined) out[k] = sv;
    }
    return out;
  }
  return value;
}

/**
 * Resolve a Firestore-bound payload for a PRIMARY Supabase write:
 * like sanitizeForMirror, except serverTimestamp sentinels resolve to
 * the current instant as an ISO string (a primary write cannot defer
 * the stamp to a Firestore commit that is now only a mirror). Other
 * FieldValue sentinels (increment / delete / arrayUnion) still drop:
 * they have no jsonb meaning and no task-doc create payload uses them.
 */
export function resolveForPrimaryWrite(value: any, nowIso: string = new Date().toISOString()): any {
  if (value == null) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (typeof value._methodName === 'string') {
      return value._methodName === 'serverTimestamp' ? nowIso : undefined;
    }
    if (typeof value.toDate === 'function') {
      try {
        return value.toDate().toISOString();
      } catch {
        return undefined;
      }
    }
    if (Array.isArray(value)) {
      return value.map((v) => resolveForPrimaryWrite(v, nowIso)).filter((v) => v !== undefined);
    }
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      const sv = resolveForPrimaryWrite(v, nowIso);
      if (sv !== undefined) out[k] = sv;
    }
    return out;
  }
  return value;
}

/**
 * Write-primary create (cutover primacy): writes the adapter FIRST and
 * THROWS on failure, so the route fails the request instead of
 * creating a task the primary store does not hold. The caller then
 * writes Firestore as the post-commit mirror, best-effort. Returns
 * false when primacy is not active (caller runs its normal
 * Firestore-first flow + mirror).
 */
export async function createTaskDocPrimaryFirst(
  id: string,
  data: Record<string, any>
): Promise<boolean> {
  if (!(await tasksPrimaryActive())) return false;
  const adapter = await resolveTasksSupaAdapter();
  if (!adapter) return false;
  await adapter.setDoc(TASKS_COLLECTION, id, resolveForPrimaryWrite(data));
  return true;
}

/**
 * Delete with primacy (cutover): when primacy is active, the adapter
 * delete runs FIRST and throws on failure (Firestore stays untouched,
 * the route reports the failure); the caller's Firestore delete then
 * runs as the post-commit mirror, best-effort. When primacy is not
 * active, behavior is exactly today's: Firestore delete first, then
 * the best-effort mirror delete.
 */
export async function deleteTaskDocWithPrimacy(
  id: string,
  firestoreDelete: () => Promise<void>
): Promise<'primary' | 'firestore'> {
  if (await tasksPrimaryActive()) {
    const adapter = await resolveTasksSupaAdapter();
    if (adapter) {
      await adapter.deleteDoc(TASKS_COLLECTION, id);
      try {
        await firestoreDelete();
      } catch (err) {
        console.warn(`[supa-seam:tasks] Firestore mirror delete failed for task ${id} after primary delete (non-blocking):`, err);
      }
      return 'primary';
    }
  }
  await firestoreDelete();
  await mirrorTaskDeletesByIds([id]);
  return 'firestore';
}

/**
 * Mirror one task doc to Supabase by re-reading its final Firestore state
 * through `fetchData` (invoked ONLY when mirroring is actually active, so
 * flag-OFF requests pay zero extra reads). Never throws — EXCEPT under
 * write primacy (isSupaPrimary('tasks')), where it is the primary commit
 * gate: a failure is rethrown so the request cannot report success
 * while the primary store holds stale task state.
 */
export async function mirrorTaskDocById(
  id: string,
  fetchData: () => Promise<Record<string, any> | undefined>
): Promise<void> {
  try {
    const adapter = await resolveTasksSupaAdapter();
    if (!adapter) return;
    const data = await fetchData();
    if (!data) return;
    await adapter.setDoc(TASKS_COLLECTION, id, sanitizeForMirror(data));
  } catch (err) {
    if (isTasksSupaPrimary()) throw err;
    console.warn(`[supa-seam:tasks] Mirror upsert failed for task ${id} (non-blocking):`, err);
  }
}

/** Mirror several task docs (e.g. workflow step docs written by PATCH). */
export async function mirrorTaskDocsByIds(
  ids: string[],
  fetchDataById: (id: string) => Promise<Record<string, any> | undefined>
): Promise<void> {
  const unique = Array.from(new Set((ids || []).map(String).filter(Boolean)));
  for (const id of unique) {
    await mirrorTaskDocById(id, () => fetchDataById(id));
  }
}

/**
 * Payload variant of mirrorTaskDocById (read-bleed train 2, census
 * 23 A2/A3 + census 05 L7): the caller hands over the post-write doc
 * it already holds in memory, so mirroring costs ZERO Firestore reads
 * and — critically — a mirror re-read can never fail a write that has
 * already committed. Semantics are otherwise identical to
 * mirrorTaskDocById: no-op when the surface is OFF / adapter absent,
 * never throws EXCEPT under write primacy, where an adapter failure
 * is rethrown (the primary commit gate — an ADAPTER failure, never a
 * re-read failure). Held payloads must be the caller's best in-memory
 * image of the committed doc (pre-write state merged with the update
 * just written); FieldValue sentinels inside are dropped by
 * sanitizeForMirror exactly as they are for re-read payloads.
 */
export async function mirrorTaskDocFromData(
  id: string,
  data: Record<string, any>
): Promise<void> {
  try {
    const adapter = await resolveTasksSupaAdapter();
    if (!adapter) return;
    if (!data) return;
    await adapter.setDoc(TASKS_COLLECTION, id, sanitizeForMirror(data));
  } catch (err) {
    if (isTasksSupaPrimary()) throw err;
    console.warn(`[supa-seam:tasks] Mirror upsert failed for task ${id} (non-blocking):`, err);
  }
}

/** Payload variant of mirrorTaskDocsByIds: one entry per doc. */
export async function mirrorTaskDocsFromData(
  entries: Iterable<readonly [string, Record<string, any>]>
): Promise<void> {
  const seen = new Set<string>();
  for (const [rawId, data] of entries) {
    const id = String(rawId || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    await mirrorTaskDocFromData(id, data);
  }
}

/**
 * Mirror deletes (master task or removed workflow step docs). Never
 * throws — EXCEPT under write primacy, where a delete failure is
 * rethrown (primary commit gate, same rule as mirrorTaskDocById).
 */
export async function mirrorTaskDeletesByIds(ids: string[]): Promise<void> {
  try {
    const adapter = await resolveTasksSupaAdapter();
    if (!adapter) return;
    const unique = Array.from(new Set((ids || []).map(String).filter(Boolean)));
    for (const id of unique) {
      try {
        await adapter.deleteDoc(TASKS_COLLECTION, id);
      } catch (err) {
        if (isTasksSupaPrimary()) throw err;
        console.warn(`[supa-seam:tasks] Mirror delete failed for task ${id} (non-blocking):`, err);
      }
    }
  } catch (err) {
    if (isTasksSupaPrimary()) throw err;
    console.warn('[supa-seam:tasks] Mirror delete failed (non-blocking):', err);
  }
}
