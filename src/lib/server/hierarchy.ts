/**
 * Hierarchy Chain Resolution (Server-side)
 *
 * Single source of truth for walking the organizational reporting chain.
 * The hierarchy is the graph managed at /admin/hierarchy, stored in the
 * `reporting_relationships` Firestore collection as subordinateId -> managerId
 * mappings (type 'direct' | 'dotted'), with the legacy `users/{uid}.managerId`
 * field as fallback. The collection has no client Firestore rules
 * (default-deny), so all reads here go through the Admin SDK.
 *
 * Nothing in this module derives seniority from role rank. Roles are only
 * used by callers for permission gates, never for chain resolution.
 */

import { getDb } from '@/lib/server/firebase-admin';
import { hasServerPermissionForUser } from '@/lib/server/permissions';
import { resolveTaskReviewerUids } from '@/lib/server/task-reviewer';
import { getUserDocViaSeam, listDocsViaSeam } from '@/lib/supa/seam-tasks-lists';

/**
 * Read-bleed hardening (validation-queue outage, 2026-10-29): the chain
 * walk below is on the review-queue read path. Its raw Firestore reads
 * (reporting_relationships query + users doc gets per hop) all throw
 * under RESOURCE_EXHAUSTED, which cut every walk to a partial-empty
 * chain and silently emptied the queue even though the queue's task
 * list itself is served by the Supabase seam. Both read shapes are
 * therefore seam-first via the tasks lists seam (the same fail-soft
 * helpers the review-queue route already uses: a seam hit means zero
 * Firestore reads; null — flag OFF / adapter absent / adapter error —
 * runs the Firestore read exactly as before, including its throw into
 * the walk's existing partial-result handling).
 */
async function readRelationshipsViaSeamFirst(
  db: ReturnType<typeof getDbOrThrow>,
  subordinateId: string,
): Promise<Array<Record<string, any>>> {
  const seam = await listDocsViaSeam('reporting_relationships', {
    where: [['subordinateId', '==', subordinateId]],
  });
  if (seam) return seam.docs.map((d: any) => d.data() || {});
  const snap = await db
    .collection('reporting_relationships')
    .where('subordinateId', '==', subordinateId)
    .get();
  return snap.docs.map((d) => d.data() || {});
}

async function readUserViaSeamFirst(
  db: ReturnType<typeof getDbOrThrow>,
  uid: string,
): Promise<{ exists: boolean; managerId?: unknown }> {
  const seam = await getUserDocViaSeam(uid);
  if (seam) {
    const data = seam.exists ? seam.data() : undefined;
    return { exists: seam.exists, managerId: data?.managerId };
  }
  const snap = await db.collection('users').doc(uid).get();
  return {
    exists: snap.exists,
    managerId: snap.exists ? snap.data()?.managerId : undefined,
  };
}

export interface ChainLink {
  uid: string;
  depth: number;
  type: 'direct' | 'dotted' | 'legacy';
  userExists: boolean;
}

export interface ValidatorChainResult {
  submitterUid: string;
  chain: ChainLink[];
  /**
   * True when a Firestore read failed mid-walk. `chain` holds only the
   * links resolved before the failure; a missing uid in a partial chain
   * means "not resolved", never "not above". Callers that must decide
   * allow/deny on a complete chain must treat partial as unresolved.
   */
  partial?: boolean;
  /** Message of the read failure that cut the walk short, when partial. */
  walkError?: string;
}

/**
 * Typed error for a chain walk cut short by a Firestore read failure.
 * Carries the links resolved before the failure so the caller can still
 * honor a match in the resolved portion (a resolved link is sound proof
 * the caller is above the submitter) while distinguishing an unresolved
 * validation from a clean deny. `code` is the stable discriminator.
 */
export class ChainWalkError extends Error {
  code = 'CHAIN_WALK_FAILED';
  partialChain: ChainLink[];
  submitterUid: string;
  constructor(submitterUid: string, partialChain: ChainLink[], cause: unknown) {
    super(
      `[hierarchy] chain walk failed for ${submitterUid}: ` +
        (cause instanceof Error ? cause.message : String(cause))
    );
    this.name = 'ChainWalkError';
    this.submitterUid = submitterUid;
    this.partialChain = partialChain;
  }
}

export interface TaskLike {
  assignerId?: string;
  assigneeId?: string;
  assigneeIds?: string[];
  submittedBy?: string;
  status?: string;
  /** Canonical named-reviewer field: the lead reviewer (creation/update stamp). */
  reviewerId?: string;
  /** Every designated reviewer, lead included (creation/update stamp). */
  reviewerIds?: string[];
  description?: string;
}

export type ValidationVia = 'chain' | 'assigner' | 'role' | 'reviewer';

export interface ValidationCheck {
  allowed: boolean;
  reason: string;
  via?: ValidationVia;
  depth?: number | null;
  /**
   * The validator-chain UIDs above the recorded submitter, captured
   * from the arm-2 walk this check already performed (present only
   * when the task carries a submittedBy and that walk ran). Callers
   * that need the submitter's chain after a decision (alert
   * resolution) reuse this instead of walking the chain a second
   * time in the same request.
   */
  submitterChainUids?: string[];
}

const DEFAULT_MAX_DEPTH = 20;

function getDbOrThrow(): FirebaseFirestore.Firestore {
  const db = getDb();
  if (!db) throw new Error('[hierarchy] Firestore not initialized');
  return db;
}

/**
 * Resolve the ordered chain of managers above a user, nearest first.
 * Walks up via reporting_relationships docs, then the legacy user-doc
 * managerId field only when no collection docs exist at that hop.
 * Throws on invalid input or DB init failure; an empty chain unambiguously
 * means "no one above this user".
 *
 * A single Firestore read failure mid-walk does NOT throw: the walk stops
 * and returns the links resolved so far with `partial: true` and the
 * failure in `walkError`, so callers can honor a match in the resolved
 * portion and treat a non-match as unresolved instead of a clean deny.
 */
export async function getValidatorChain(
  submitterUid: string,
  options?: { maxDepth?: number }
): Promise<ValidatorChainResult> {
  if (!submitterUid || typeof submitterUid !== 'string') {
    throw new TypeError('[hierarchy] submitterUid must be a non-empty string');
  }
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 100) {
    throw new RangeError('[hierarchy] maxDepth must be an integer between 1 and 100');
  }

  const db = getDbOrThrow();
  const chain: ChainLink[] = [];
  const visited = new Set<string>([submitterUid]);
  let walkError: string | undefined;

  // BFS level by level so depth is exact and nearer managers come first.
  let frontier: string[] = [submitterUid];
  let depth = 0;

  while (frontier.length > 0 && depth < maxDepth && !walkError) {
    depth++;
    const nextFrontier: string[] = [];

    for (const currentId of frontier) {
      try {
        // 1. Collection relationships first (direct before dotted).
        // Seam-first (see readRelationshipsViaSeamFirst above).
        const relDocs = await readRelationshipsViaSeamFirst(db, currentId);

        const managers: { uid: string; type: 'direct' | 'dotted' }[] = [];
        for (const rel of relDocs) {
          const managerId = typeof rel.managerId === 'string' ? rel.managerId : '';
          if (!managerId || visited.has(managerId)) continue;
          managers.push({
            uid: managerId,
            type: rel.type === 'dotted' ? 'dotted' : 'direct',
          });
        }
        managers.sort((a, b) =>
          a.type === b.type ? 0 : a.type === 'direct' ? -1 : 1
        );

        for (const m of managers) {
          visited.add(m.uid);
          const userDoc = await readUserViaSeamFirst(db, m.uid);
          chain.push({ uid: m.uid, depth, type: m.type, userExists: userDoc.exists });
          nextFrontier.push(m.uid);
        }

        // 2. Legacy fallback only when the collection had nothing at this hop.
        if (managers.length === 0) {
          const userDoc = await readUserViaSeamFirst(db, currentId);
          const legacyManagerId = userDoc.exists
            ? userDoc.managerId
            : undefined;
          if (typeof legacyManagerId === 'string' && legacyManagerId && !visited.has(legacyManagerId)) {
            visited.add(legacyManagerId);
            const mgrDoc = await readUserViaSeamFirst(db, legacyManagerId);
            chain.push({ uid: legacyManagerId, depth, type: 'legacy', userExists: mgrDoc.exists });
            nextFrontier.push(legacyManagerId);
          }
        }
      } catch (e) {
        // One failed read stops the walk but keeps what was resolved.
        // The caller sees partial: true and decides; nothing here throws
        // away the resolved links or masks the failure as an empty chain.
        walkError = e instanceof Error ? e.message : String(e);
        break;
      }
    }

    frontier = nextFrontier;
  }

  if (walkError) {
    return { submitterUid, chain, partial: true, walkError };
  }
  return { submitterUid, chain };
}

/**
 * Thin wrapper returning just the ordered uid list, nearest first.
 * On a partial walk this returns only the resolved uids; every caller
 * treats a missing uid as "not resolved" (fail-closed), never as proof
 * the user is not above the submitter.
 */
export async function getValidatorChainUids(submitterUid: string): Promise<string[]> {
  const result = await getValidatorChain(submitterUid);
  return result.chain.map((link) => link.uid);
}

/**
 * DAG cycle detection for the reporting graph.
 * DFS upward from the proposed manager through both the collection and the
 * legacy field. Hoisted here from the hierarchy relationships route so the
 * write path and read path share one implementation.
 */
export async function wouldCreateCycle(
  subordinateId: string,
  managerId: string
): Promise<{ hasCycle: boolean; path?: string[] }> {
  if (!subordinateId || !managerId) {
    throw new TypeError('[hierarchy] subordinateId and managerId are required');
  }
  if (subordinateId === managerId) {
    return { hasCycle: true, path: [subordinateId, managerId] };
  }

  const db = getDbOrThrow();
  const visited = new Set<string>();
  const stack: { id: string; path: string[] }[] = [{ id: managerId, path: [managerId] }];

  while (stack.length > 0) {
    const current = stack.pop()!;

    if (current.id === subordinateId) {
      return { hasCycle: true, path: [...current.path, subordinateId] };
    }
    if (visited.has(current.id)) continue;
    visited.add(current.id);

    const managersSnapshot = await db
      .collection('reporting_relationships')
      .where('subordinateId', '==', current.id)
      .get();
    for (const doc of managersSnapshot.docs) {
      const relManagerId = doc.data()?.managerId;
      if (typeof relManagerId === 'string' && relManagerId && !visited.has(relManagerId)) {
        stack.push({ id: relManagerId, path: [...current.path, relManagerId] });
      }
    }

    const userDoc = await db.collection('users').doc(current.id).get();
    const legacyManagerId = userDoc.exists ? userDoc.data()?.managerId : undefined;
    if (typeof legacyManagerId === 'string' && legacyManagerId && !visited.has(legacyManagerId)) {
      stack.push({ id: legacyManagerId, path: [...current.path, legacyManagerId] });
    }
  }

  return { hasCycle: false };
}

export interface DirectRelationshipSyncResult {
  upserted: boolean;
  removedStale: number;
}

/**
 * Mirror a legacy `users/{uid}.managerId` write into the canonical
 * `reporting_relationships` collection so the two stores cannot drift.
 *
 * - If `newManagerId` is set, upserts a deterministic
 *   `${subordinateId}_${managerId}` doc (`type: 'direct'`) for the pair.
 *   An existing edge for the same pair (e.g. created from the canvas) is
 *   reused instead of duplicated.
 * - Deletes stale edges for the subordinate whose manager no longer matches,
 *   so a move leaves no ghost edges. `dotted` edges are untouched because the
 *   legacy field only represents the direct manager.
 * - If `newManagerId` is null, every direct edge for the subordinate is removed.
 */
export async function syncDirectRelationship(
  subordinateId: string,
  newManagerId: string | null,
  createdBy: string
): Promise<DirectRelationshipSyncResult> {
  if (!subordinateId) {
    throw new TypeError('[hierarchy] subordinateId is required');
  }

  const db = getDbOrThrow();
  const relationships = db.collection('reporting_relationships');
  const existing = await relationships.where('subordinateId', '==', subordinateId).get();

  const batch = db.batch();
  let removedStale = 0;
  let edgeExists = false;

  for (const doc of existing.docs) {
    const data = doc.data();
    const docManagerId = data?.managerId;
    const docType = data?.type;

    // Dotted edges are independent of the legacy managerId field; keep them.
    if (docType === 'dotted') continue;

    if (newManagerId && docManagerId === newManagerId) {
      edgeExists = true;
      continue;
    }
    batch.delete(doc.ref);
    removedStale++;
  }

  let upserted = false;
  if (newManagerId && !edgeExists) {
    const relRef = relationships.doc(`${subordinateId}_${newManagerId}`);
    batch.set(
      relRef,
      {
        subordinateId,
        managerId: newManagerId,
        type: 'direct',
        createdAt: new Date(),
        createdBy,
      },
      { merge: true }
    );
    upserted = true;
  }

  await batch.commit();
  return { upserted, removedStale };
}

/**
 * Decide whether a caller may validate (approve/reject) a task.
 * Deny-first order:
 *  1. Self-approval is always denied when the submitter is known.
 *  2. Anyone above the submitter in the reporting chain may validate.
 *  3. The task's named reviewer may validate (the reviewerId /
 *     reviewerIds uid fields stamped at creation; description text
 *     names grant nothing).
 *  4. The original assigner may validate (backwards compat).
 *  5. Holders of canManageTasks may validate (backwards compat).
 * For legacy tasks without submittedBy, the chain is checked against every
 * assignee, matching the previous isManagerAbove behavior.
 */
export async function canValidateTask(
  callerUid: string,
  /** @deprecated Kept for call-site compatibility; arm 5 now resolves the caller's held roles (including custom grants) from callerUid. */
  callerRole: string,
  task: TaskLike
): Promise<ValidationCheck> {
  if (!callerUid) {
    return { allowed: false, reason: 'missing caller identity' };
  }

  const submittedBy =
    typeof task.submittedBy === 'string' && task.submittedBy ? task.submittedBy : undefined;

  // 1. No one validates their own submission.
  if (submittedBy && callerUid === submittedBy) {
    return { allowed: false, reason: 'cannot validate own submission' };
  }

  const assigneeIds: string[] = Array.isArray(task.assigneeIds) && task.assigneeIds.length
    ? task.assigneeIds.map(String).filter(Boolean)
    : task.assigneeId
      ? [String(task.assigneeId)]
      : [];

  // A partial chain walk means the validation could not be fully resolved.
  // A match in the resolved portion is still sound proof, and the
  // assigner/role fallbacks below are independent of the chain, so only
  // when none of them grants do we throw a typed ChainWalkError instead
  // of returning a deny that would mask an infra failure as a permission.
  let chainWalkPartial = false;
  let chainWalkError = '';
  let partialChain: ChainLink[] = [];
  const notePartial = (result: ValidatorChainResult) => {
    if (result.partial) {
      chainWalkPartial = true;
      chainWalkError = result.walkError || 'unknown chain walk failure';
      partialChain = result.chain;
    }
  };

  // 2. Chain above the submitter (or every assignee for legacy tasks).
  // When a submitter is recorded there is exactly one target, and its
  // chain is captured so the caller can reuse it after the decision
  // instead of paying for a second identical walk.
  let submitterChainUids: string[] | undefined;
  const withSubmitterChain = (result: ValidationCheck): ValidationCheck =>
    submitterChainUids ? { ...result, submitterChainUids } : result;
  const chainTargets = submittedBy ? [submittedBy] : assigneeIds;
  for (const target of chainTargets) {
    if (!target || target === callerUid) continue;
    const chain = await getValidatorChain(target);
    notePartial(chain);
    if (submittedBy && target === submittedBy) {
      submitterChainUids = chain.chain.map((l) => l.uid);
    }
    const link = chain.chain.find((l) => l.uid === callerUid);
    if (link) {
      return withSubmitterChain({
        allowed: true,
        reason: 'caller is above the submitter in the reporting chain',
        via: 'chain',
        depth: link.depth,
      });
    }
  }

  // 3. Named reviewer: the user designated at creation to verify this
  // task, read from the stamped uid fields only (reviewerId /
  // reviewerIds). Resolution is a pure field read: it cannot fail,
  // and description text never grants.
  const reviewerUids = resolveTaskReviewerUids(task);
  if (reviewerUids.includes(callerUid)) {
    // Self-approval stays denied: arm 1 already barred the known
    // submitter. With no recorded submitter every assignee is a
    // potential submitter, so an assignee-reviewer does not gain
    // the door until a submission names someone else.
    if (submittedBy || !assigneeIds.includes(callerUid)) {
      return withSubmitterChain({
        allowed: true,
        reason: 'caller is the named reviewer for this task',
        via: 'reviewer',
        depth: null,
      });
    }
  }

  // 4. Original assigner keeps their existing right.
  if (task.assignerId && callerUid === String(task.assignerId)) {
    // Close the self-approval hole for legacy tasks: an assigner who is also
    // the doer cannot approve when no one else could validate instead.
    const isAlsoAssignee = assigneeIds.includes(callerUid);
    if (!submittedBy && isAlsoAssignee && chainTargets.length > 0) {
      try {
        const chain = await getValidatorChain(chainTargets[0]);
        notePartial(chain);
        // A partial walk proves nothing about who is above: an empty
        // partial chain must NOT read as "no one above in chain".
        if (!chain.partial && chain.chain.length === 0) {
          return withSubmitterChain({ allowed: true, reason: 'assigner with no one above in chain', via: 'assigner', depth: null });
        }
      } catch {
        // Fall through to the deny below on infra failure.
      }
      return withSubmitterChain({ allowed: false, reason: 'assigner cannot validate own work when validators exist above' });
    }
    return withSubmitterChain({ allowed: true, reason: 'caller is the original assigner', via: 'assigner', depth: null });
  }

  // 5. Role-based managers keep their existing right.
  try {
    if (await hasServerPermissionForUser(getDb()!, callerUid, 'canManageTasks')) {
      return withSubmitterChain({ allowed: true, reason: 'caller holds canManageTasks', via: 'role', depth: null });
    }
  } catch (e) {
    console.error('[hierarchy] permission check failed:', e);
  }

  if (chainWalkPartial) {
    throw new ChainWalkError(submittedBy || chainTargets[0] || '', partialChain, chainWalkError);
  }
  return withSubmitterChain({ allowed: false, reason: 'caller is not above the submitter, not the assigner, and lacks canManageTasks' });
}

/**
 * Resolve a user's display name for notifications and audit entries.
 * Never throws; falls back to a short uid label.
 */
export async function resolveDisplayName(uid: string): Promise<string> {
  try {
    const db = getDb();
    if (!db || !uid) return 'Team Member';
    const snap = await db.collection('users').doc(uid).get();
    const data = snap.exists ? snap.data() : undefined;
    return data?.displayName || 'Team Member';
  } catch {
    return 'Team Member';
  }
}
