import { NextRequest, NextResponse, after } from 'next/server';
import { z } from 'zod';
import { admin, getDb } from '@/lib/server/firebase-admin';
import { sendEmailNotification, type EmailTemplate } from '@/lib/mailer';
import { validateUserStatus, resolveUserDisplayName, type UserStatusCache } from '@/lib/server/user-status';
import { HOUSE_POINTS_DEFAULTS } from '@/lib/task-form-rules';
import { executeGamificationTransaction } from '@/lib/server/gamification-transaction';
import { isManagerAbove } from '@/lib/server/hierarchy-utils';
import { canValidateTask, getValidatorChainUids, resolveDisplayName } from '@/lib/server/hierarchy';
import { resolveTaskReviewerUids } from '@/lib/server/task-reviewer';
import { notifyValidatorsOnSubmission, notifyOnDecision, notifyAcceptanceRequest, notifyChainOnDecline, resolveValidatorSubmissionAlerts } from '@/lib/server/validation-notifications';
import { logValidationDecision, logDeniedValidationAttempt } from '@/lib/server/validation-audit';
import { hasServerPermission, hasServerPermissionForUser, assertChapterAccess } from '@/lib/server/permissions';
import { supaGetDoc } from '@/lib/server/supa-roles-seam';
import {
  FIRESTORE_DOC_DEADLINE_MS,
  FIRESTORE_LIST_DEADLINE_MS,
  TASKS_LIST_LADDER_BUDGET_MS,
  createReadBudget,
  withReadDeadline,
} from '@/lib/server/read-deadline';
import { type PermissionKey } from '@/config/permissions.config';
import {
  resolveTasksSupaAdapter,
  isTasksSupaFlagOn,
  getTaskDocViaSeam,
  listTasksDocs,
  createTaskDocPrimaryFirst,
  deleteTaskDocWithPrimacy,
  mirrorTaskDocById,
  mirrorTaskDocsByIds,
  mirrorTaskDocFromData,
  mirrorTaskDocsFromData,
  mirrorTaskDeletesByIds,
  resolveForPrimaryWrite,
  tasksPrimaryActive,
  isSimpleSeamOnlyEdit,
  buildSeamOnlyEditImage,
  type SupaWhereClause,
  type SeamSnapshotDoc,
} from '@/lib/supa/seam-tasks-route';
import {
  mirrorWorkflowLinkedTaskDocsByIds,
  mirrorWorkflowLinkedTaskDocsFromData,
  mirrorWorkflowTaskDeletesByIds,
} from '@/lib/server/workflow-write-mirror';
import {
  mirrorNotificationCreate,
  userNotificationsPath,
} from '@/lib/server/notifications-supa-seam';

/**
 * Caller-role read for the write handlers (census 05, leg L1):
 * roles/{uid} is a Supabase-PRIMARY doc, so the read goes through
 * supaGetDoc first — the same seam the GET handler's Leg A and the
 * identity bundle use. supaGetDoc returning null (flag OFF /
 * unavailable / adapter error) runs the legacy Firestore get; a
 * failure of THAT get no longer aborts the write with a 500 — the
 * role is evidence for callerRole labels and the canManage decision,
 * which hasServerPermissionForUser still makes from its own
 * (seam-first, cached) bundle right after. Returns '' when no role
 * could be read from either store.
 */
/**
 * Classify a FieldValue sentinel. The installed @google-cloud/firestore
 * represents Admin SDK sentinels as transform class instances
 * (ServerTimestampTransform, DeleteTransform, ...) that carry NO
 * `_methodName` property and no own enumerable keys — the legacy
 * `_methodName` check never matches them. That miss is the root cause
 * of the 2026-11-23 mirror poisoning: a serverTimestamp sentinel was
 * copied into a locally built mirror doc and sanitizeForMirror turned
 * it into {}, so the assignee's task page crashed on the empty
 * acceptedAt. Web-SDK/fake sentinels carrying `_methodName` are still
 * honoured for compatibility.
 */
function fieldValueKind(value: any): 'serverTimestamp' | 'delete' | 'other' | null {
  if (!value || typeof value !== 'object') return null;
  const method = (value as any)._methodName;
  if (typeof method === 'string') {
    if (method.includes('serverTimestamp')) return 'serverTimestamp';
    if (method.includes('delete')) return 'delete';
    return 'other';
  }
  const ctor = (value as any).constructor?.name;
  if (ctor === 'ServerTimestampTransform') return 'serverTimestamp';
  if (ctor === 'DeleteTransform') return 'delete';
  if (typeof ctor === 'string' && ctor.endsWith('Transform')) return 'other';
  return null;
}

/**
 * Merge a Firestore update payload into a doc image IN MEMORY, for
 * the payload mirrors: the result must equal what a post-commit
 * re-read would return. FieldValue.delete() sentinels remove the
 * key (a copied sentinel would be dropped by sanitizeForMirror and
 * the mirror would keep the stale value); every other value —
 * including Timestamps — copies verbatim, matching the re-read
 * image after sanitizeForMirror's conversions.
 */
function mergeHeldDoc(before: Record<string, any> | null | undefined, updates: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...(before || {}) };
  for (const [key, value] of Object.entries(updates || {})) {
    if (fieldValueKind(value) === 'delete') {
      delete out[key];
    } else {
      out[key] = value;
    }
  }
  return out;
}

async function readCallerRole(db: FirebaseFirestore.Firestore, uid: string): Promise<string> {
  try {
    const supaRole = await supaGetDoc('roles', uid);
    if (supaRole !== null) {
      return supaRole.exists ? String(supaRole.data?.role || '') : '';
    }
    // Fail-fast deadline (perf program, 2026-10-30): a hung get now
    // lands in this function's catch ('' role, decision still made by
    // hasServerPermissionForUser) in 8s instead of riding the GAPIC
    // retry budget on a write path.
    const roleSnap = await withReadDeadline('tasks:caller-role', FIRESTORE_DOC_DEADLINE_MS, () =>
      db.collection('roles').doc(uid).get(),
    );
    return roleSnap.exists ? String(roleSnap.data()?.role || '') : '';
  } catch (err) {
    console.error('[tasks:route] Caller role read failed on both stores; continuing without a role label', err);
    return '';
  }
}

/**
 * Firebase Admin Initialization (Production-Ready)
 * ------------------------------------------------
 * Correct pattern for Next.js App Router API routes:
 * - Initialize the Admin SDK ONCE at module scope (top-level) so it runs a single time
 *   when the server process spins up. This prevents per-request reinitialization and
 *   eliminates race conditions that can lead to "Firestore not initialized" crashes.
 * - Prefer explicit credentials via env vars when available; otherwise fall back to
 *   Application Default Credentials (ADC). Both paths are supported below.
 * - After initialization, obtain the Firestore instance defensively and surface errors
 *   explicitly to callers instead of throwing opaque exceptions.
 *
 * Env vars supported:
 * - FIREBASE_PROJECT_ID or NEXT_PUBLIC_FIREBASE_PROJECT_ID
 * - FIREBASE_CLIENT_EMAIL
 * - FIREBASE_PRIVATE_KEY (ensure \n are real newlines)
 */

// Admin initialization should occur lazily within request handlers

// Force dynamic to avoid static optimization and ensure fresh server-side execution
export const dynamic = 'force-dynamic';
// Ensure Node.js runtime for Admin SDK compatibility (avoid Edge runtime)
export const runtime = 'nodejs';

import { extractBearerToken as extractBearerHeader, verifyIdTokenString, SessionError } from '@/lib/auth/verifySession';
import { suspensionBlock } from '@/lib/server/discipline/suspension';
import { resolveUserEmail } from '@/lib/server/user-contact';
import {
  flushPendingUsersPrimaryOps,
  identityPrimaryFlagOn,
  primaryIdentitySet,
  type PendingUsersPrimaryOp,
} from '@/lib/server/supa-identity-primary';


/**
 * Extract a bearer token from the request with security hardening.
 * Supports only Authorization header and secure __session cookie.
 * Query parameter token support REMOVED for security hardening.
 */

function extractBearerToken(request: NextRequest): string | undefined {
  // Prefer the Authorization header; fall back to the __session cookie for SSR flows.
  // SECURITY HARDENING: query parameter token support remains removed to reduce attack surface.
  return extractBearerHeader(request) ?? request.cookies.get('__session')?.value ?? undefined;
}

/**
 * Verify the ID token and enforce issuer/audience consistency to the configured project.
 */
async function authenticateRequest(request: NextRequest): Promise<{ decoded: admin.auth.DecodedIdToken } | { error: NextResponse }> {
  const token = extractBearerToken(request);
  if (!token) {
    console.warn('[tasks:auth] Missing token');
    return { error: NextResponse.json({ error: 'Unauthorized: missing Bearer token', error_code: 'missing_token' }, { status: 401 }) };
  }
  let decoded: admin.auth.DecodedIdToken;
  try {
    // Shared session verification backed by the Firebase Admin SDK.
    decoded = await verifyIdTokenString(token);
  } catch (e: any) {
    if (e instanceof SessionError && e.statusCode === 500) {
      return { error: NextResponse.json({ error: e.message }, { status: 500 }) };
    }
    console.warn('[tasks:auth] Token verification failed', { message: e?.message, code: e?.code });
    return { error: NextResponse.json({ error: 'Unauthorized: invalid token', error_code: 'token_invalid' }, { status: 401 }) };
  }
  console.debug('[tasks:auth] Token verified', { uid: decoded.uid });
  // Additional hardening: ensure token belongs to our project
  const projectId = process.env.FIREBASE_PROJECT_ID || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  if (projectId) {
    const expectedIss = `https://securetoken.google.com/${projectId}`;
    if (decoded.iss !== expectedIss || decoded.aud !== projectId) {
      console.warn('[tasks:auth] Issuer/audience mismatch', { iss: decoded.iss, aud: decoded.aud });
      return { error: NextResponse.json({ error: 'Unauthorized: token issued for different project', error_code: 'issuer_mismatch' }, { status: 401 }) };
    }
  }
  return { decoded };
}

/**
 * Activity Log Types
 */
type ActivityType = 'create' | 'status' | 'progress' | 'hours' | 'approval' | 'rejection' | 'comment' | 'assignee' | 'deadline';

/**
 * Log a task activity to the tasks/{taskId}/activity subcollection.
 * Called within batched writes for atomicity.
 */
async function logTaskActivity(
  batch: FirebaseFirestore.WriteBatch,
  db: FirebaseFirestore.Firestore,
  taskId: string,
  type: ActivityType,
  userId: string,
  data: Record<string, any> = {}
) {
  try {
    const activityRef = db.collection('tasks').doc(taskId).collection('activity').doc();
    batch.set(activityRef, {
      type,
      userId,
      data,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`[tasks:activity] Logged ${type} for task ${taskId} by ${userId}`);
  } catch (e) {
    console.error('[tasks:activity] Failed to log activity:', e);
  }
}

/**
 * Notification types for in-app notifications
 */
type NotificationType = 'task_assigned' | 'task_status_change' | 'submission_feedback' | 'task_due_soon' | 'mention';

/**
 * Create an in-app notification for a user AND optionally send email.
 * Writes to users/{userId}/notifications subcollection.
 * Email sent via Brevo SMTP (free tier: 300/day).
 * Push sent via FCM (free unlimited).
 */
async function createNotification(
  db: FirebaseFirestore.Firestore,
  userId: string,
  notification: {
    type: NotificationType;
    title: string;
    body: string;
    link?: string;
    taskId?: string;
  },
  emailOptions?: {
    recipientEmail: string;
    recipientName: string;
    actorName?: string;
    taskTitle: string;
    dueDate?: string;
    emailTemplate: EmailTemplate;
  }
) {
  try {
    // 1. Create in-app notification (always)
    const notifRef = db.collection('users').doc(userId).collection('notifications').doc();
    const notifData = {
      ...notification,
      isRead: false,
      timestamp: admin.firestore.FieldValue.serverTimestamp(),
    };
    await notifRef.set(notifData);
    // GAP-N1: Supabase mirror (flag-gated, non-throwing; Firestore stays primary).
    await mirrorNotificationCreate(userNotificationsPath(userId), notifRef.id, notifData);
    console.log(`[notifications] Created ${notification.type} for user ${userId}: ${notification.title}`);

    // 2. Send push notification via FCM (if user has tokens)
    try {
      const userDoc = await db.collection('users').doc(userId).get();
      const userData = userDoc.data();
      const fcmTokens: string[] = userData?.fcmTokens || [];
      const pushEnabled = userData?.pushEnabled !== false;

      if (pushEnabled && fcmTokens.length > 0) {
        const message: admin.messaging.MulticastMessage = {
          tokens: fcmTokens,
          notification: { title: notification.title, body: notification.body },
          webpush: {
            fcmOptions: { link: notification.link || '/' },
            notification: {
              icon: '/icons/icon-192x192.png',
              vibrate: [100, 50, 100],
              tag: notification.type
            }
          }
        };
        const response = await admin.messaging().sendEachForMulticast(message);
        console.log(`[notifications] Push sent to ${response.successCount}/${fcmTokens.length} devices`);
      }
    } catch (pushErr) {
      console.warn('[notifications] Push send failed (non-blocking):', pushErr);
    }

    // 3. Send email notification (if email provided and SMTP configured)
    if (emailOptions?.recipientEmail) {
      sendEmailNotification(
        emailOptions.recipientEmail,
        emailOptions.emailTemplate,
        {
          recipientName: emailOptions.recipientName,
          taskTitle: emailOptions.taskTitle,
          taskLink: notification.link || '',
          actorName: emailOptions.actorName,
          dueDate: emailOptions.dueDate,
        }
      ).catch(err => {
        console.warn('[notifications] Email send failed (non-blocking):', err);
      });
    }
  } catch (e) {
    // Don't fail the main operation if notification fails
    console.error('[notifications] Failed to create notification:', e);
  }
}


/**
 * Common update handler used by both PUT and PATCH.
 *
 * Payload: { taskId: string, updates: Record<string, any> }
 *
 * Responsibilities:
 * - Authenticate the request using a Firebase ID token.
 * - Load the task BEFORE and AFTER the update to detect status transitions.
 * - Normalize incoming values (e.g., `deadline` ISO string -> Date).
 * - Always stamp `updatedAt` server-side to avoid trusting client clocks.
 * - On first transition to `completed`:
 *   - Stamp `completedAt` server-side for auditability.
 *   - Calculate on-time completion by comparing server time with `deadline`.
 *   - Atomically increment user counters:
 *       · `tasksCompletedCount` (always)
 *       · `tasksCompletedOnTimeCount` (on-time only)
 *       · `points` (if task awards points)
 *   - Optionally award `completionBadgeId` to assignees using `arrayUnion`.
 *
 * Notes on atomicity:
 * - We use `admin.firestore.FieldValue.increment(1)` to avoid race conditions and to ensure consistency under concurrent updates.
 */
async function handleUpdate(request: NextRequest): Promise<NextResponse> {
  try {
    const db = getDb();
    if (!db) {
      console.error('[tasks:route] Update handler blocked: Firestore not available');
      return NextResponse.json({ error: 'Internal Server Error: Firestore not initialized' }, { status: 500 });
    }
    // Authenticate the caller using Firebase Admin by verifying the ID token.
    let decoded: any;
    {
      const authResult = await authenticateRequest(request);
      if ('error' in authResult) return authResult.error;
      decoded = authResult.decoded;
    }

    // Determine if caller has task management privileges (admin-only operations)
    const claims: any = decoded || {};
    let canManage = !!(
      (claims.permissions && claims.permissions.manageTasks === true) ||
      claims.manageTasks === true ||
      claims.canManageTasks === true
    );

    // Caller role for permission checks and validation audit entries.
    // Roles-first resolution: roles/{uid} is the declared source of truth.
    let callerRole = typeof claims.role === 'string' ? claims.role : '';
    if (!canManage) {
      const role = await readCallerRole(db, claims.uid);
      if (role) callerRole = role;
      canManage = await hasServerPermissionForUser(db, decoded.uid, 'canManageTasks');
    }

    const body = await request.json();
    console.debug('[tasks:route] UPDATE body received', { body });

    // Discipline (spec E.4.8): a member under a Strike 2 suspension may
    // not perform task actions (submit / approve / status changes).
    // Login, reads, defences, and Founder-review requests are unaffected.
    if (body?.updates?.status) {
      const block = await suspensionBlock(db, claims.uid, new Date());
      if (block) {
        return NextResponse.json(block, { status: 403 });
      }
    }
    const TaskStatusEnum = z.enum(['pending', 'in-progress', 'submitted-for-review', 'changes-requested', 'approved', 'completed', 'overdue']);
    const TaskUpdateSchema = z.object({
      taskId: z.string().min(1),
      lastUpdatedAt: z.string().optional(), // 🛡️ OPTIMISTIC CONCURRENCY CONTROL
      updates: z.object({        status: TaskStatusEnum.optional(),
        title: z.string().optional(),
        description: z.string().optional(),
        deadline: z.union([z.string(), z.number(), z.date()]).optional(),
        individualDeadline: z.union([z.string(), z.number(), z.date()]).optional(),
        hoursWorked: z.number().optional(),
        report: z.string().optional(),
        feedback_text: z.string().optional(),
        resourceLinks: z.string().optional(),
        deliverableFiles: z.array(z.object({
          fileName: z.string().optional(),
          driveFileId: z.string().optional(),
          downloadUrl: z.string(),
          sizeBytes: z.number().optional(),
          contentType: z.string().optional(),
        })).optional(),
        assigneeId: z.string().optional(),
        assigneeIds: z.array(z.string()).optional(),
        completionBadgeId: z.string().nullish(),
        projectId: z.string().nullish(),
        chapterId: z.string().nullish(),
        points: z.number().optional(),
        penaltyPoints: z.number().optional(),
        workflowBonusPoints: z.number().optional(),
        guidance: z.object({
          description: z.string().optional(),
          steps: z.array(z.string()).optional(),
          estimatedTime: z.number().optional(),
        }).optional(),
        finalWorkflowCompletionBadgeId: z.string().nullish(),
        reviewerId: z.string().nullish(),
        reviewerIds: z.array(z.string()).optional(),
        resources: z.array(z.object({
          type: z.enum(['link', 'drive', 'github', 'doc', 'video', 'other']),
          url: z.string(),
          title: z.string()
        })).optional(),
        // Workflow step edits ride along with the task update. Each step is
        // written to the tasks collection (one task doc per step), the same
        // store the create flow uses. Steps with an id are updated in place;
        // steps without an id are created as new step docs on this workflow.
        steps: z.array(z.object({
          id: z.string().min(1).optional(),
          title: z.string().min(1),
          description: z.string().optional(),
          role: z.string().optional(),
          assigneeId: z.string().min(1),
          assigneeIds: z.array(z.string()).optional(),
          individualDeadline: z.union([z.string(), z.number()]).nullish(),
          stepSpecificBadgeId: z.string().nullish(),
          points: z.number().optional(),
          resources: z.array(z.object({
            type: z.enum(['link', 'drive', 'github', 'doc', 'video', 'other']),
            url: z.string(),
            title: z.string()
          })).optional(),
        })).optional(),
        // Ids of workflow step docs the admin removed in the edit dialog.
        // Each is deleted from the tasks collection after a workflow
        // membership check, so a removal can never touch another workflow's
        // step docs. Declared here because the schema is .strict().
        removedStepIds: z.array(z.string().min(1)).optional(),
        // Admin resolution note recorded with an approval/completion
        // decision. Declared here because the schema is .strict().
        resolutionNote: z.string().trim().max(2000).optional(),
        // Reviewer-set NEW deadline that must accompany every return
        // from review (deadline fairness, founder rule 2026-10-26).
        // Consumed by the changes-requested mandate below and written
        // into the task's effective deadline field; never stored under
        // this name. Declared here because the schema is .strict().
        reviewDeadline: z.union([z.string(), z.number(), z.date()]).optional(),
      }).strict(),
    });
    const parsed = TaskUpdateSchema.safeParse(body || {});
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid request', details: parsed.error.flatten() }, { status: 400 });
    }
    const { taskId, updates } = parsed.data;

    const taskRef = db.collection('tasks').doc(taskId);
    // Task read, seam-first (MSG22 fix #2, same ladder as the acceptance
    // handler): tasks are a Supabase-PRIMARY surface, so when the seam
    // serves, its answer is authoritative. A doc held ONLY in the seam
    // used to 404 here even though the list and the editor can see it;
    // it is now loaded from the seam and flagged seamOnlyTask, and the
    // save for it is routed below. Flag OFF keeps the legacy Firestore
    // read exactly as before.
    let taskBefore: Record<string, any>;
    let seamOnlyTask = false;
    {
      let seamDoc: { exists: boolean; data: Record<string, any> | null } | null = null;
      let seamServedTask = false;
      if (isTasksSupaFlagOn()) {
        try {
          seamDoc = await getTaskDocViaSeam(taskId);
          if (seamDoc) seamServedTask = true;
        } catch (seamErr) {
          console.error('[tasks:route] Update task read via the seam failed; falling back to Firestore:', seamErr);
        }
      }
      if (seamServedTask && seamDoc) {
        if (!seamDoc.exists) {
          return NextResponse.json({ error: 'Task not found' }, { status: 404 });
        }
        const beforeSnap = await taskRef.get();
        if (beforeSnap.exists) {
          taskBefore = beforeSnap.data() || {};
        } else {
          seamOnlyTask = true;
          taskBefore = seamDoc.data || {};
        }
      } else {
        const beforeSnap = await taskRef.get();
        if (!beforeSnap.exists) {
          return NextResponse.json({ error: 'Task not found' }, { status: 404 });
        }
        taskBefore = beforeSnap.data() || {};
      }
    }
    const beforeStatus: string | undefined = taskBefore.status;

    // HIERARCHY-AWARE REVIEW: If caller is not yet authorized via role/claims,
    // check if they are above ANY assignee in the org hierarchy (doer or oversight).
    // This allows any manager above the task assignees to review/approve/reject.
    if (!canManage) {
      const beforeIds: string[] = Array.isArray((taskBefore as any).assigneeIds) && (taskBefore as any).assigneeIds.length
        ? (taskBefore as any).assigneeIds.map(String)
        : ((taskBefore as any).assigneeId ? [String((taskBefore as any).assigneeId)] : []);
      try {
        for (const aid of beforeIds) {
          const callerIsAbove = await isManagerAbove(decoded.uid, aid);
          if (callerIsAbove) {
            canManage = true;
            console.log(`[tasks:route] Hierarchy-based review granted: ${decoded.uid} is above ${aid}`);
            break;
          }
        }
      } catch (e) {
        console.warn('[tasks:route] Hierarchy check failed (non-blocking):', e);
      }
    }
    // Also allow the original assigner to always manage their own tasks
    if (!canManage && (taskBefore as any).assignerId === decoded.uid) {
      canManage = true;
    }

    // 🛡️ OPTIMISTIC CONCURRENCY CONTROL (STAGE 9 PERFECTION)
    if (parsed.data.lastUpdatedAt) {
      const serverUpdatedAt: admin.firestore.Timestamp | undefined = taskBefore.updatedAt;
      if (serverUpdatedAt) {
        const serverIso = serverUpdatedAt.toDate().toISOString();
        if (serverIso !== parsed.data.lastUpdatedAt) {
          return NextResponse.json({ 
            error: 'Conflict: The task has been updated by another user.',
            details: 'Please refresh and try again to ensure you are working with the latest data.',
            serverVersion: serverIso,
            clientVersion: parsed.data.lastUpdatedAt
          }, { status: 409 });
        }
      }
    }
    
    // SEAM-ONLY SAVE (MSG22 fix #2): the doc exists only in the primary
    // store, so the Firestore batch below can never write it (its update
    // would fail on a missing doc). A simple field edit (deadline,
    // title, assignees, ...) from a task manager is committed directly
    // through the adapter as the primary write, then mirrored into
    // Firestore best-effort with a merge-set (which materializes the
    // mirror copy). Anything beyond a simple edit is refused LOUDLY:
    // status transitions and workflow step writes carry validation,
    // gamification, and counter semantics that live on the full path,
    // and silently dropping them would be worse than an explicit error.
    // MSG22 fix #3: one steps shape is also simple — a deadline-only
    // change to this task's OWN workflow step (a step task's dialog
    // save always carries its plan steps; see isDeadlineOnlyOwnStepEdit
    // in seam-tasks-route.ts). Its deadline fields fold into this doc's
    // image in buildSeamOnlyEditImage; every other steps payload keeps
    // the loud refusal.
    if (seamOnlyTask) {
      if (!canManage) {
        return NextResponse.json(
          { error: 'Forbidden: only task managers may edit this task', error_code: 'task_seam_only_forbidden' },
          { status: 403 }
        );
      }
      if (!(await tasksPrimaryActive())) {
        return NextResponse.json(
          {
            error: 'This task exists only in the primary store, but primary writes are not active, so it cannot be saved safely. No changes were made.',
            error_code: 'task_seam_only_primacy_inactive',
          },
          { status: 409 }
        );
      }
      if (!isSimpleSeamOnlyEdit(taskBefore, updates as Record<string, any>, taskId)) {
        return NextResponse.json(
          {
            error: 'This task exists only in the primary store. Status changes and workflow step edits cannot be saved for it yet; only field edits (deadline, title, assignees) and a deadline-only change to this task\'s own workflow step can. No changes were made.',
            error_code: 'task_seam_only_complex_edit',
          },
          { status: 409 }
        );
      }
      const adapter = await resolveTasksSupaAdapter();
      if (!adapter) {
        return NextResponse.json(
          { error: 'Primary store unavailable. No changes were made.', error_code: 'task_seam_only_unavailable' },
          { status: 503 }
        );
      }
      const seamImage = buildSeamOnlyEditImage(taskBefore, updates as Record<string, any>);
      await adapter.setDoc('tasks', taskId, seamImage);
      // Post-commit Firestore mirror, best-effort (the same direction
      // as every other primary write in this route): a merge-set
      // materializes the mirror copy with real Timestamps. A mirror
      // failure never fails the committed primary write.
      try {
        const fsImage: Record<string, any> = { ...seamImage };
        for (const field of ['createdAt', 'updatedAt', 'deadline', 'individualDeadline', 'completedAt', 'submittedAt', 'approvedAt', 'rejectedAt', 'acceptedAt', 'startedAt', 'availabilityConfirmedAt']) {
          if (typeof fsImage[field] === 'string') {
            const d = new Date(fsImage[field]);
            if (!Number.isNaN(d.getTime())) fsImage[field] = admin.firestore.Timestamp.fromDate(d);
          }
        }
        await taskRef.set(fsImage, { merge: true });
      } catch (mirrorErr) {
        console.warn('[tasks:route] Seam-only save: Firestore mirror set failed (primary write already committed):', mirrorErr);
      }
      return NextResponse.json({
        ok: true,
        taskId,
        badgeAwarded: false,
        pointsAwardedTotal: 0,
        completedOnTime: false,
        transitionedToCompleted: false,
        seamOnly: true,
        taskBefore,
        taskAfter: seamImage,
        uid: decoded.uid,
      });
    }

    // Normalize fields where helpful (e.g., deadline may come as ISO string)
    const updatesToApply: Record<string, any> = { ...updates };
    // Normalize multi-assignee edits: persist the full array and keep the
    // singular assigneeId as the primary (first) for backward-compatible readers.
    if (Array.isArray(updatesToApply.assigneeIds)) {
      const ids = Array.from(new Set(updatesToApply.assigneeIds.map((v: any) => String(v)).filter(Boolean)));
      if (ids.length > 0) {
        updatesToApply.assigneeIds = ids;
        updatesToApply.assigneeId = ids[0];
      } else {
        delete updatesToApply.assigneeIds;
      }
    }
    // Keep the workflow participant allowlist in sync with roster edits: anyone
    // newly added via assigneeIds joins workflowParticipantIds, which the
    // "Invalid assignee for workflow" guard below validates the primary
    // assignee against. Without this the allowlist is write-once and every
    // removal that promotes a later-added assignee to primary 400s.
    if (Array.isArray(updatesToApply.assigneeIds) && Array.isArray((taskBefore as any).workflowParticipantIds)) {
      const merged = new Set([
        ...((taskBefore as any).workflowParticipantIds as any[]).map((v: any) => String(v)),
        ...updatesToApply.assigneeIds.map((v: any) => String(v)),
      ]);
      updatesToApply.workflowParticipantIds = Array.from(merged);
    }
    // Treat explicit null as "leave the field untouched" for optional relations.
    for (const k of ['projectId', 'completionBadgeId', 'finalWorkflowCompletionBadgeId'] as const) {
      if (updatesToApply[k] === null) delete updatesToApply[k];
    }
    // reviewerIds is the array form of the named reviewer; reviewerId
    // is its first element, and the normalization below keeps the two
    // stamps from ever disagreeing. Precedence:
    //  - reviewerIds provided non-empty: it wins verbatim (dedupe,
    //    blanks trimmed) and reviewerId is set to its first element.
    //  - reviewerIds provided as []: an explicit clear of both fields.
    //  - reviewerIds absent: reviewerId drives — naming a reviewer
    //    stamps [reviewerId], and clearing it (explicit null) deletes
    //    both fields.
    const reviewerIdsProvided = Array.isArray(updatesToApply.reviewerIds);
    let reviewerCleared = false;
    if (reviewerIdsProvided) {
      const ids = Array.from(new Set(
        (updatesToApply.reviewerIds as any[]).map((v: any) => String(v).trim()).filter(Boolean),
      ));
      if (ids.length > 0) {
        updatesToApply.reviewerIds = ids;
        updatesToApply.reviewerId = ids[0];
      } else {
        reviewerCleared = true;
      }
    } else if (typeof updatesToApply.reviewerId === 'string' && updatesToApply.reviewerId) {
      updatesToApply.reviewerIds = [updatesToApply.reviewerId];
    }
    if (!reviewerIdsProvided && updatesToApply.reviewerId === null) {
      reviewerCleared = true;
    }
    // An explicit null for chapterId/reviewerId means the admin cleared the
    // field in the edit dialog: delete it from the stored doc so the clear
    // persists instead of silently leaving the old value.
    for (const k of ['chapterId', 'reviewerId'] as const) {
      if (updatesToApply[k] === null) updatesToApply[k] = admin.firestore.FieldValue.delete();
    }
    if (reviewerCleared) {
      updatesToApply.reviewerId = admin.firestore.FieldValue.delete();
      updatesToApply.reviewerIds = admin.firestore.FieldValue.delete();
    }
    if (updatesToApply.deadline) {
      if (typeof updatesToApply.deadline === 'string') {
        const d = new Date(updatesToApply.deadline as string);
        if (!isNaN(d.getTime())) updatesToApply.deadline = d;
      } else if (typeof updatesToApply.deadline === 'number') {
        const d = new Date(updatesToApply.deadline as number);
        if (!isNaN(d.getTime())) updatesToApply.deadline = d;
      }
    }
    
    if (updatesToApply.individualDeadline) {
      if (typeof updatesToApply.individualDeadline === 'string') {
        const d = new Date(updatesToApply.individualDeadline as string);
        if (!isNaN(d.getTime())) updatesToApply.individualDeadline = d;
      } else if (typeof updatesToApply.individualDeadline === 'number') {
        const d = new Date(updatesToApply.individualDeadline as number);
        if (!isNaN(d.getTime())) updatesToApply.individualDeadline = d;
      }
    }

    // Validate status if provided and enforce hierarchical validation on decisions.
    // decisionAuth carries the validation grant for stamping/audit below.
    let decisionAuth: { allowed: boolean; reason: string; via?: 'chain' | 'assigner' | 'role' | 'reviewer'; depth?: number | null } | null = null;
    let rejectionReason: string | undefined;
    if (typeof updatesToApply.status === 'string') {
      updatesToApply.status = String(updatesToApply.status).toLowerCase().trim();

      // CANONICAL TERMINAL SPELLING: 'approved' stays in the request
      // schema for legacy clients, but it is never stored. Every
      // approval lands on 'completed'; readers still honor stored
      // legacy 'approved' docs until the data is unified.
      if (updatesToApply.status === 'approved') {
        updatesToApply.status = 'completed';
      }

      // SECURITY: Prevent 'overdue' from being saved as a status.
      // 'overdue' is a calculated display status and should never be persisted.
      if (updatesToApply.status === 'overdue') {
        delete updatesToApply.status;
      } else {
        const submittedBy = typeof (taskBefore as any).submittedBy === 'string' ? String((taskBefore as any).submittedBy) : '';

        // RETURN-FROM-REVIEW NORMALIZATION (deadline fairness, founder
        // rule 2026-10-26): a validator sending a submitted task back
        // to 'in-progress' IS a revisions return (the old task-list
        // path), whatever the client calls it. Canonicalize it to
        // 'changes-requested' here so every return from review carries
        // the feedback mandate, the new-deadline mandate, the decision
        // stamps, and the rejection notification below. A caller who
        // cannot validate may only be the submitter recalling their
        // own submission (or a co-assignee withdrawing it): that stays
        // a plain status update with no decision semantics. Anyone
        // else is denied, exactly like any other validation attempt.
        if (beforeStatus === 'submitted-for-review' && updatesToApply.status === 'in-progress') {
          let returnAuth: { allowed: boolean; reason: string; via?: 'chain' | 'assigner' | 'role' | 'reviewer'; depth?: number | null } | null = null;
          try {
            returnAuth = await canValidateTask(decoded.uid, callerRole, taskBefore as any);
          } catch (chainErr: any) {
            console.error('[tasks:route] Hierarchical validation lookup failed for task', taskId, chainErr);
            return NextResponse.json(
              { error: 'Validation lookup failed', details: chainErr?.message ?? String(chainErr) },
              { status: 500 }
            );
          }
          if (returnAuth.allowed) {
            decisionAuth = returnAuth;
            updatesToApply.status = 'changes-requested';
          } else {
            const beforeAssigneeIds: string[] = Array.isArray((taskBefore as any).assigneeIds)
              ? (taskBefore as any).assigneeIds.map(String)
              : ((taskBefore as any).assigneeId ? [String((taskBefore as any).assigneeId)] : []);
            if (submittedBy !== decoded.uid && !beforeAssigneeIds.includes(String(decoded.uid))) {
              await logDeniedValidationAttempt({ taskId, callerUid: decoded.uid, callerRole, reason: returnAuth.reason });
              return NextResponse.json({ error: 'Forbidden: only someone above the submitter, the assigner, or a task manager can validate' }, { status: 403 });
            }
          }
        }

        // HIERARCHICAL VALIDATION GATE: approve/reject decisions require the
        // caller to pass canValidateTask (above the submitter in the reporting
        // chain, the original assigner, or a canManageTasks role holder).
        // Self-approval is always denied. The legacy canManage escape hatch
        // was removed: the deny-first hierarchy gate is the sole authority.
        const isDecision = updatesToApply.status === 'completed' || updatesToApply.status === 'approved' || updatesToApply.status === 'changes-requested';
        if (isDecision) {
          if (submittedBy && submittedBy === decoded.uid) {
            await logDeniedValidationAttempt({ taskId, callerUid: decoded.uid, callerRole, reason: 'self-approval attempt' });
            return NextResponse.json({ error: 'Forbidden: you cannot validate your own submission' }, { status: 403 });
          }
          if (!decisionAuth) {
            try {
              decisionAuth = await canValidateTask(decoded.uid, callerRole, taskBefore as any);
            } catch (chainErr: any) {
              // The chain walk failed (e.g. a Firestore read error), so the
              // validation could not be resolved. Surface the real cause as
              // a 500 instead of letting the outer catch report a generic
              // "Internal Server Error" or a 403 mask it as a permission.
              console.error('[tasks:route] Hierarchical validation lookup failed for task', taskId, chainErr);
              return NextResponse.json(
                { error: 'Validation lookup failed', details: chainErr?.message ?? String(chainErr) },
                { status: 500 }
              );
            }
          }
          if (!decisionAuth.allowed) {
            await logDeniedValidationAttempt({ taskId, callerUid: decoded.uid, callerRole, reason: decisionAuth.reason });
            return NextResponse.json({ error: 'Forbidden: only someone above the submitter, the assigner, or a task manager can validate' }, { status: 403 });
          }
        }
      }

      // STATE MACHINE: CHANGES REQUESTED MANDATE
      if (updatesToApply.status === 'changes-requested') {
        if (!updatesToApply.feedback_text || updatesToApply.feedback_text.trim() === '') {
          return NextResponse.json({ error: 'Feedback text is mandatory for requesting changes' }, { status: 400 });
        }
        // DEADLINE FAIRNESS (founder rule, 2026-10-26): a return from
        // review must carry a NEW deadline set by the reviewer. The
        // reviewer held the clock while the submission waited, so
        // rejecting back into an already-passed deadline strands the
        // assignee. The new date is written into the task's effective
        // deadline field (individualDeadline for workflow steps,
        // deadline for plain tasks, the same convention the edit
        // dialog uses) and recorded on the feedback history entry,
        // together with the submission instant that was returned.
        const reviewDeadlineRaw = (updatesToApply as any).reviewDeadline;
        const reviewDeadlineDate = reviewDeadlineRaw != null ? new Date(reviewDeadlineRaw as any) : null;
        if (!reviewDeadlineDate || isNaN(reviewDeadlineDate.getTime())) {
          return NextResponse.json({ error: 'A new deadline is mandatory for requesting changes' }, { status: 400 });
        }
        if (reviewDeadlineDate.getTime() <= Date.now()) {
          return NextResponse.json({ error: 'The new deadline for requested changes must be in the future' }, { status: 400 });
        }
        if ((taskBefore as any).individualDeadline != null) {
          updatesToApply.individualDeadline = reviewDeadlineDate;
        } else {
          updatesToApply.deadline = reviewDeadlineDate;
        }
        delete (updatesToApply as any).reviewDeadline;
        rejectionReason = updatesToApply.feedback_text;
        updatesToApply.feedback_history = admin.firestore.FieldValue.arrayUnion({
          admin_id: decoded.uid,
          timestamp: admin.firestore.Timestamp.now(),
          text: updatesToApply.feedback_text,
          previous_status: beforeStatus || 'unknown',
          submitted_at: (taskBefore as any).submittedAt ?? null,
          new_deadline: reviewDeadlineDate.toISOString()
        });
        delete updatesToApply.feedback_text; // Eradicate flat string
      }
    }

    // Validate against the MERGED allowlist: the normalization above
    // admits anyone the request itself rosters via assigneeIds into
    // updatesToApply.workflowParticipantIds, precisely so a newly added
    // person can be assigned. Reading only the STORED list here
    // rejected exactly those first-time assignees (400, whole update
    // lost) whenever the new primary was not already a participant.
    const participantSource = Array.isArray(updatesToApply.workflowParticipantIds)
      ? updatesToApply.workflowParticipantIds
      : (taskBefore as any).workflowParticipantIds;
    if (typeof updatesToApply.assigneeId === 'string' && Array.isArray(participantSource)) {
      const set = new Set((participantSource as any[]).map((v: any) => String(v)));
      if (!set.has(String(updatesToApply.assigneeId))) {
        return NextResponse.json({ error: 'Invalid assignee for workflow: not in participant list' }, { status: 400 });
      }
    }

    // FIELD-LEVEL AUTHORIZATION: non-managers may only touch their own work product.
    // Managers (role/claims/hierarchy/assigner) may edit anything.
    if (!canManage) {
      const assigneeIds: string[] = Array.isArray((taskBefore as any).assigneeIds)
        ? (taskBefore as any).assigneeIds.map(String)
        : (taskBefore as any).assigneeId ? [String((taskBefore as any).assigneeId)] : [];
      const isAssignee = assigneeIds.includes(String(decoded.uid));
      if (!isAssignee) {
        // NAMED-REVIEWER DECISION PASS-THROUGH (founder Option B,
        // 2026-10-28: a named reviewer is a real review permission
        // door). The decision gate above has already authorized THIS
        // decision through the reviewer arm of canValidateTask; the
        // field gate must not then re-deny it as if the reviewer were
        // a stranger. The pass-through is deliberately narrow — every
        // condition must hold:
        //  - the task is currently submitted-for-review;
        //  - the validation gate granted via the reviewer arm
        //    (decisionAuth is only set when canValidateTask allowed,
        //    so the decision gate is composed, never bypassed);
        //  - the caller is a reviewer of record on THIS task, read
        //    from the structured reviewerId/reviewerIds stamps only
        //    (description text grants nothing);
        //  - the payload, after the server-side decision mutations
        //    above, carries only decision fields.
        // Any other non-assignee caller, and any wider payload, keeps
        // the denial below, byte-identical to before.
        const reviewerDecisionPassThrough = (() => {
          if (beforeStatus !== 'submitted-for-review') return false;
          if (!decisionAuth || !decisionAuth.allowed || decisionAuth.via !== 'reviewer') return false;
          if (!resolveTaskReviewerUids(taskBefore as any).includes(String(decoded.uid))) return false;
          const decisionFields = new Set<string>(['status']);
          if (updatesToApply.status === 'completed') {
            decisionFields.add('resolutionNote');
          } else if (updatesToApply.status === 'changes-requested') {
            decisionFields.add('feedback_history');
            decisionFields.add((taskBefore as any).individualDeadline != null ? 'individualDeadline' : 'deadline');
          } else {
            return false;
          }
          return Object.keys(updatesToApply).every((k) => decisionFields.has(k));
        })();
        if (!reviewerDecisionPassThrough) {
          return NextResponse.json({ error: 'Forbidden: you are not assigned to this task' }, { status: 403 });
        }
      } else {
        // Assignees may only update their own work-product fields.
        const ASSIGNEE_SAFE_FIELDS = new Set(['status', 'hoursWorked', 'report', 'resourceLinks', 'feedback_text', 'deliverableFiles']);
        const blocked = Object.keys(updatesToApply).filter(k => !ASSIGNEE_SAFE_FIELDS.has(k));
        if (blocked.length > 0) {
          return NextResponse.json(
            { error: 'Forbidden: only task managers may edit these fields', fields: blocked },
            { status: 403 }
          );
        }
      }
    }

    // HIERARCHICAL VALIDATION: stamp the submitter server-side on every
    // transition into submitted-for-review. The validator chain is resolved
    // from this field, never from client claims. Placed after field auth so
    // the server-added field never trips the assignee safe-field check.
    const transitionedToSubmitted = beforeStatus !== 'submitted-for-review' && updatesToApply.status === 'submitted-for-review';
    // SUBMISSION CONTENT: a submission is only accepted with a non-empty
    // report. Clients may omit empty fields, so fall back to the stored
    // report; this also keeps resubmission after changes-requested working.
    if (transitionedToSubmitted) {
      const effectiveReport = typeof updatesToApply.report === 'string' ? updatesToApply.report : (taskBefore as any).report;
      if (typeof effectiveReport !== 'string' || effectiveReport.trim().length === 0) {
        return NextResponse.json({ error: 'A report is required before transmitting. Please write your report before submitting for review.' }, { status: 400 });
      }
    }
    if (transitionedToSubmitted) {
      updatesToApply.submittedBy = decoded.uid;
      updatesToApply.submittedAt = admin.firestore.Timestamp.now();
      // SUBMISSION RECORD (deadline fairness): the FIRST time the work
      // was handed over is stamped once and never overwritten, so a
      // task returned from review keeps its original submission-time
      // record next to the refreshed submittedAt.
      if (!(taskBefore as any).firstSubmittedAt) {
        updatesToApply.firstSubmittedAt = updatesToApply.submittedAt;
      }
      // A resubmission clears the previous decision stamps.
      updatesToApply.approvedBy = admin.firestore.FieldValue.delete();
      updatesToApply.approvedAt = admin.firestore.FieldValue.delete();
      updatesToApply.rejectedBy = admin.firestore.FieldValue.delete();
      updatesToApply.rejectedAt = admin.firestore.FieldValue.delete();
    }

    // Stamp validator identity on decisions (persisted via the tx payload or batch).
    if (decisionAuth && (updatesToApply.status === 'completed' || updatesToApply.status === 'approved')) {
      updatesToApply.approvedBy = decoded.uid;
      updatesToApply.approvedAt = admin.firestore.Timestamp.now();
      updatesToApply.approvedByRole = callerRole || '';
      updatesToApply.validatorDepth = decisionAuth.depth ?? null;
      updatesToApply.validatedVia = decisionAuth.via || 'role';
      // Persist the admin resolution note alongside the approval stamps.
      // The schema already trims it; an empty note clears a previous one.
      if (typeof updatesToApply.resolutionNote === 'string') {
        updatesToApply.resolutionNote = updatesToApply.resolutionNote.length > 0
          ? updatesToApply.resolutionNote
          : admin.firestore.FieldValue.delete();
      }
    }
    if (decisionAuth && updatesToApply.status === 'changes-requested') {
      updatesToApply.rejectedBy = decoded.uid;
      updatesToApply.rejectedAt = admin.firestore.Timestamp.now();
      updatesToApply.rejectedByRole = callerRole || '';
      updatesToApply.validatorDepth = decisionAuth.depth ?? null;
      updatesToApply.validatedVia = decisionAuth.via || 'role';
    }

    // Always set updatedAt using server-side time
    updatesToApply.updatedAt = admin.firestore.Timestamp.now();

    // Firestore rejects undefined values in update(): strip any that survived
    // parsing so a stray undefined key can never throw the whole batch write.
    for (const k of Object.keys(updatesToApply)) {
      if (updatesToApply[k] === undefined) delete updatesToApply[k];
    }

    // WORKFLOW STEPS WRITE PATH: extract the steps array before the master
    // update so it never lands on the master task document itself. Each step
    // is validated against the schema above, then written to the tasks
    // collection (one task doc per step), the same store the create flow uses.
    // Extraction happens after field-level authorization, so non-managers are
    // still blocked from touching steps via the safe-field allowlist.
    const stepWrites: Array<any> | undefined = Array.isArray(updatesToApply.steps)
      ? (updatesToApply.steps as Array<any>)
      : undefined;
    delete updatesToApply.steps;
    // Ids of brand-new step docs created by the step write path below,
    // captured so the Supabase mirror can re-read them after the commit.
    const createdStepIds: string[] = [];
    // Per-request validateUserStatus dedup (census 05, leg L3): the
    // step loop and the assignee-swap check below validate the same
    // uids repeatedly; one shared cache caps that at one read per uid
    // per request.
    const userStatusCache: UserStatusCache = new Map();
    // Post-write step docs held in memory for the payload mirrors
    // (census 23 A2/A3): step id -> the exact doc image this handler
    // commits (existing steps: pre-image merged with stepDoc; new
    // steps: the full create payload). Filled by the step write path.
    const heldStepDocs = new Map<string, Record<string, any>>();
    // The edited task can itself be one of the workflow step docs (taskRef
    // === step doc). In that case the batch writes the step's resources
    // FIRST (queued above in the step-doc write path) and the master task
    // update LAST; whichever copy is stale would clobber the fresh one
    // because Firestore applies same-doc writes in batch order. The two
    // copies are two editors for the SAME field on the same doc: the
    // top-level "Resources & Logistics" section and the step's "Step
    // Resources" section in the Workflow Plan. Either copy may be the
    // fresh one, so the stale one cannot be identified by position alone
    // (019ee1a0 assumed the top-level copy was always stale, which drops
    // a top-level-only edit silently). The copy that differs from the
    // stored doc is the one the admin actually edited, so it wins:
    // - step copy changed, top-level unchanged: the step copy wins. Write
    //   it into the master payload too, so the master update (queued
    //   last), the response snapshot, and the mirror image all agree with
    //   the step write instead of carrying the stale top-level value.
    // - top-level copy changed, step copy unchanged: keep the top-level
    //   copy; the master write is queued last, so it overwrites the stale
    //   step write with the fresh value.
    // - both changed: ambiguous; the step copy wins, as before.
    // - neither changed: drop the redundant key; nothing is lost.
    if (stepWrites && stepWrites.length > 0) {
      const editedStep = stepWrites.find(
        (s: any) => s && s.id && String(s.id) === String(taskId)
      );
      if (
        editedStep &&
        Array.isArray(editedStep.resources) &&
        Array.isArray(updatesToApply.resources)
      ) {
        const resourceKey = (list: any[]) =>
          JSON.stringify(
            (Array.isArray(list) ? list : []).map((r: any) => [
              r?.type ?? '',
              r?.url ?? '',
              r?.title ?? '',
            ]),
          );
        const storedResources = Array.isArray((taskBefore as any).resources)
          ? (taskBefore as any).resources
          : [];
        const stepChanged = resourceKey(editedStep.resources) !== resourceKey(storedResources);
        const topChanged = resourceKey(updatesToApply.resources) !== resourceKey(storedResources);
        if (stepChanged) {
          updatesToApply.resources = editedStep.resources;
        } else if (!topChanged) {
          delete updatesToApply.resources;
        }
      }
    }
    // Ids of step docs the admin removed in the edit dialog. Extracted here
    // so they never land on the master task document.
    const removedStepIds: string[] = Array.isArray(updatesToApply.removedStepIds)
      ? (updatesToApply.removedStepIds as Array<any>).map((v) => String(v)).filter((v) => v.length > 0)
      : [];
    delete updatesToApply.removedStepIds;

    // Use a single write batch to minimize round trips
    const batch = db.batch();
    // WRITE PRIMACY (identity full build, G-USER-5, U-37..U-39): the
    // PATCH handler's users counter ops are collected here as they
    // are composed and flushed to the adapter (RMW) before either
    // batch.commit() point; the batch's native increments then
    // commit as the reverse mirror.
    const pendingUsersPrimary: PendingUsersPrimaryOp[] = [];

    if (stepWrites && stepWrites.length > 0) {
      const workflowId = (taskBefore as any).workflowId ? String((taskBefore as any).workflowId) : '';
      if (!workflowId) {
        return NextResponse.json({ error: 'Cannot save workflow steps: the edited task has no workflowId' }, { status: 400 });
      }
      // Validate every step assignee like the create flow does.
      // Perf (speed pass 2026-12-01): the checks are independent and
      // the per-request cache stores promises, so run them in
      // parallel; the first invalid step IN STEP ORDER still produces
      // the error, exactly as the sequential loop did.
      const stepStatusChecks = await Promise.all(
        stepWrites.map((s) => validateUserStatus(String(s.assigneeId), userStatusCache))
      );
      for (let i = 0; i < stepWrites.length; i++) {
        const statusCheck = stepStatusChecks[i];
        if (!statusCheck.isValid) {
          const s = stepWrites[i];
          const userName = (await resolveUserDisplayName(String(s.assigneeId))) || s.assigneeId;
          return NextResponse.json({
            error: 'Cannot assign workflow steps to invalid users',
            message: statusCheck.error || `User ${userName} is not valid for assignment.`
          }, { status: 403 });
        }
      }
      // Next sequenceIndex for steps that are brand new (no id).
      // Bounded (census 05, unbounded list #1): one workflow's steps
      // only — the largest known workflow has ~23 steps; 500 is a
      // hard ceiling, never a realistic truncation.
      let nextSeq = 0;
      const existingStepsSnap = await db.collection('tasks').where('workflowId', '==', workflowId).limit(500).get();
      // Perf (speed pass 2026-12-01): the per-step existence/workflow
      // guard below reads from THIS snapshot instead of a separate
      // stepRef.get() per step — the snapshot already holds every
      // step doc of the workflow, so the guard outcome is identical
      // and a save no longer pays one read per step.
      const existingStepDataById = new Map<string, Record<string, any>>();
      for (const d of existingStepsSnap.docs) {
        const seq = Number((d.data() as any).sequenceIndex);
        if (!Number.isNaN(seq) && seq >= nextSeq) nextSeq = seq + 1;
        existingStepDataById.set(d.id, (d.data() as any) || {});
      }
      const workflowTitle = (taskBefore as any).workflowTitle || (taskBefore as any).title || '';
      const participantIds = Array.isArray((taskBefore as any).workflowParticipantIds)
        ? (taskBefore as any).workflowParticipantIds.map((v: any) => String(v))
        : [];
      for (const s of stepWrites) {
        const stepDoc: Record<string, any> = {
          title: String(s.title),
          description: typeof s.description === 'string' ? s.description : '',
          assigneeId: String(s.assigneeId),
          assigneeIds: Array.isArray(s.assigneeIds) && s.assigneeIds.length
            ? s.assigneeIds.map((v: any) => String(v))
            : [String(s.assigneeId)],
          stepSpecificBadgeId: s.stepSpecificBadgeId || null,
          resources: Array.isArray(s.resources) ? s.resources : [],
          updatedAt: admin.firestore.Timestamp.now(),
        };
        if (s.individualDeadline) {
          const dl = new Date(s.individualDeadline as string);
          if (!isNaN(dl.getTime())) stepDoc.individualDeadline = dl;
        }
        if (s.id) {
          // Guard: only touch step docs that belong to this workflow.
          // Reads the snapshot taken above (existingStepDataById); a
          // step id absent from the snapshot falls back to the direct
          // doc read the old code always did, so the guard outcome is
          // identical in every case (missing doc, foreign workflow,
          // or a step beyond the snapshot's bound).
          const stepRef = db.collection('tasks').doc(String(s.id));
          let existingStepData = existingStepDataById.get(String(s.id));
          if (!existingStepData) {
            const stepSnap = await stepRef.get();
            if (stepSnap.exists) existingStepData = (stepSnap.data() as any) || {};
          }
          if (!existingStepData || String(existingStepData.workflowId || '') !== workflowId) {
            return NextResponse.json({ error: `Invalid request: step ${s.id} does not belong to this workflow` }, { status: 400 });
          }
          batch.update(stepRef, stepDoc);
          heldStepDocs.set(String(s.id), { ...existingStepData, ...stepDoc });
          const oldAssignee = existingStepData.assigneeId ? String(existingStepData.assigneeId) : '';
          if (oldAssignee && oldAssignee !== stepDoc.assigneeId) {
            const stepOutPayload = {
              tasksAssignedCount: admin.firestore.FieldValue.increment(-1)
            };
            batch.set(db.collection('users').doc(oldAssignee), stepOutPayload, { merge: true });
            pendingUsersPrimary.push({ uid: oldAssignee, payload: stepOutPayload });
            const stepInPayload = {
              tasksAssignedCount: admin.firestore.FieldValue.increment(1),
              lastTaskAssignedAt: admin.firestore.FieldValue.serverTimestamp()
            };
            batch.set(db.collection('users').doc(stepDoc.assigneeId), stepInPayload, { merge: true });
            pendingUsersPrimary.push({ uid: String(stepDoc.assigneeId), payload: stepInPayload });
          }
        } else {
          const stepRef = db.collection('tasks').doc();
          createdStepIds.push(stepRef.id);
          const newStepDoc: Record<string, any> = {
            ...stepDoc,
            individualDeadline: stepDoc.individualDeadline ?? null,
            assignerId: decoded.uid,
            workflowId,
            workflowTitle,
            workflowParticipantIds: participantIds,
            sequenceIndex: nextSeq++,
            role: null,
            releasedAt: null,
            deadline: (taskBefore as any).deadline || null,
            isCurrentStep: false,
            status: 'pending',
            points: typeof (taskBefore as any).points === 'number' ? (taskBefore as any).points : 0,
            penaltyPoints: typeof (taskBefore as any).penaltyPoints === 'number' ? (taskBefore as any).penaltyPoints : HOUSE_POINTS_DEFAULTS.penalty,
            workflowBonusPoints: typeof (taskBefore as any).workflowBonusPoints === 'number' ? (taskBefore as any).workflowBonusPoints : HOUSE_POINTS_DEFAULTS.bonus,
            chapterId: (taskBefore as any).chapterId || null,
            projectId: (taskBefore as any).projectId || null,
            createdAt: admin.firestore.Timestamp.now(),
          };
          batch.set(stepRef, newStepDoc);
          heldStepDocs.set(stepRef.id, newStepDoc);
          const newStepCounterPayload = {
            tasksAssignedCount: admin.firestore.FieldValue.increment(1),
            lastTaskAssignedAt: admin.firestore.FieldValue.serverTimestamp()
          };
          batch.set(db.collection('users').doc(stepDoc.assigneeId), newStepCounterPayload, { merge: true });
          pendingUsersPrimary.push({ uid: String(stepDoc.assigneeId), payload: newStepCounterPayload });
        }
      }
    }

    // Delete steps the admin removed in the edit dialog. Runs even when no
    // steps remain (the admin deleted every step). Only step docs that belong
    // to this workflow are touched: a missing doc is a no-op (delete is
    // idempotent) and a foreign doc is rejected, mirroring the membership
    // guard on the update path above. Non-managers are already blocked from
    // sending this field by the ASSIGNEE_SAFE_FIELDS check earlier in this
    // handler.
    if (removedStepIds.length > 0) {
      const workflowId = (taskBefore as any).workflowId ? String((taskBefore as any).workflowId) : '';
      if (!workflowId) {
        return NextResponse.json({ error: 'Cannot delete workflow steps: the edited task has no workflowId' }, { status: 400 });
      }
      // Perf (speed pass 2026-12-01): fetch all removed-step docs in
      // parallel first. The old loop interleaved one awaited get per
      // step with batch writes, but an early 400 return abandoned the
      // uncommitted batch anyway, so validating everything up front
      // and only then queueing deletes is externally identical.
      const removedStepSnaps = await Promise.all(
        removedStepIds.map((stepId) => db.collection('tasks').doc(stepId).get())
      );
      for (let ri = 0; ri < removedStepIds.length; ri++) {
        const stepId = removedStepIds[ri];
        const stepRef = db.collection('tasks').doc(stepId);
        const stepSnap = removedStepSnaps[ri];
        if (!stepSnap.exists) continue;
        if (String((stepSnap.data() as any).workflowId || '') !== workflowId) {
          return NextResponse.json({ error: `Invalid request: step ${stepId} does not belong to this workflow` }, { status: 400 });
        }
        const stepData = stepSnap.data() as any;
        const stepAssignee = stepData.assigneeId ? String(stepData.assigneeId) : '';
        batch.delete(stepRef);
        // CRM Sync: mirror the single-task delete handler so user counters
        // stay truthful after a step is removed.
        if (stepAssignee) {
          const counterUpdates: any = {
            tasksAssignedCount: admin.firestore.FieldValue.increment(-1),
          };
          if (stepData.status === 'completed') {
            counterUpdates.tasksCompletedCount = admin.firestore.FieldValue.increment(-1);
          }
          batch.set(db.collection('users').doc(stepAssignee), counterUpdates, { merge: true });
          pendingUsersPrimary.push({ uid: stepAssignee, payload: counterUpdates });
        }
      }
    }

    // CRM Sync: Handle Assignee Swap
    if (updatesToApply.assigneeId && updatesToApply.assigneeId !== (taskBefore as any).assigneeId) {
      const oldUid = (taskBefore as any).assigneeId;
      const newUid = updatesToApply.assigneeId;

      // CHAPTER SCOPING: cannot reassign outside your chapter.
      const reassignChapterCheck = await assertChapterAccess(db, decoded.uid, newUid);
      if (!reassignChapterCheck.allowed) {
        return NextResponse.json({ error: 'Forbidden: cannot reassign tasks outside your chapter' }, { status: 403 });
      }

      // VALIDATION: Prevent reassigning to banned, vacationing, or invalid users
      const statusCheck = await validateUserStatus(newUid, userStatusCache);
      if (!statusCheck.isValid) {
        const userName = (await resolveUserDisplayName(newUid)) || newUid;

        if (statusCheck.isBanned) {
          return NextResponse.json({
            error: 'Cannot assign tasks to banned users',
            message: `The user ${userName} is banned and cannot receive new task assignments.`
          }, { status: 403 });
        }

        if (statusCheck.isOnVacation) {
          let coveringName = 'none assigned';
          if (statusCheck.coveringOfficerId) {
            coveringName = (await resolveUserDisplayName(statusCheck.coveringOfficerId)) || statusCheck.coveringOfficerId;
          }
          return NextResponse.json({
            error: 'Cannot reassign tasks to users on vacation',
            message: `The user ${userName} is on vacation. Their covering officer is ${coveringName}. Please reassign to the covering officer instead.`
          }, { status: 403 });
        }

        return NextResponse.json({
          error: 'Cannot reassign tasks to invalid users',
          message: statusCheck.error || `User ${userName} is not valid for reassignment.`
        }, { status: 403 });
      }

      // Decrement old assignee
      if (oldUid) {
        const swapOutPayload = {
          tasksAssignedCount: admin.firestore.FieldValue.increment(-1)
        };
        batch.set(db!.collection('users').doc(oldUid), swapOutPayload, { merge: true });
        pendingUsersPrimary.push({ uid: oldUid, payload: swapOutPayload });
      }

      // Increment new assignee
      if (newUid) {
        const swapInPayload = {
          tasksAssignedCount: admin.firestore.FieldValue.increment(1),
          lastTaskAssignedAt: admin.firestore.FieldValue.serverTimestamp()
        };
        batch.set(db!.collection('users').doc(newUid), swapInPayload, { merge: true });
        pendingUsersPrimary.push({ uid: newUid, payload: swapInPayload });
      }
    }

    // Determine status transitions before queueing the master task write:
    // the gamification transaction owns that write on the completion path,
    // so the batch must skip it there (see below).
    const afterStatus: string | undefined = (updatesToApply.status ?? beforeStatus) as any;
    const transitionedToCompleted = beforeStatus !== 'completed' && beforeStatus !== 'approved' &&
      (afterStatus === 'completed' || afterStatus === 'approved');
    const transitionedToInProgress = beforeStatus !== 'in-progress' && afterStatus === 'in-progress';

    // The gamification transaction writes the master task doc itself
    // (its payload is {...updatesToApply, completedAt, ...}) and rejects
    // when the task already reads completed/approved. Queueing the master
    // update into this batch as well would mark the task completed before
    // the transaction reads it (transaction throws) or clobber the
    // transaction write afterwards. On the completion path the batch
    // therefore carries only the step edits, step deletes, and counters;
    // the transaction owns the master task write.
    const completionOwnsMasterWrite = transitionedToCompleted && !!decisionAuth?.allowed;
    if (!completionOwnsMasterWrite) {
      batch.update(taskRef, updatesToApply);
    }

    // Auto time tracking: Set startedAt when first transitioning to in-progress
    let heldStartedAt: admin.firestore.Timestamp | null = null;
    if (transitionedToInProgress && !(taskBefore as any).startedAt) {
      heldStartedAt = admin.firestore.Timestamp.now();
      batch.update(taskRef, {
        startedAt: heldStartedAt
      });
      console.log(`[tasks:route] Set startedAt for task ${taskId}`);
    }

    // The transition to completed/approved could only happen through the
    // hierarchical validation gate above, so decisionAuth is the sole authority
    // here; the legacy canManage fallback was removed.
    if (transitionedToCompleted && decisionAuth && decisionAuth.allowed) {
      // Commit the queued batch FIRST: the early return below never reaches
      // the normal batch.commit(), so without this the Workflow Plan step
      // edits, removed-step deletes, and assignee-swap counters queued
      // above would be silently dropped on every completion save. The
      // batch holds no master task write on this path (the transaction
      // owns it), and it commits before the transaction so the transaction
      // still reads the task Pending. A batch failure here returns before
      // the transaction runs, so no points are awarded without the edits.
      try {
        await flushPendingUsersPrimaryOps(pendingUsersPrimary);
        await batch.commit();
      } catch (batchErr: any) {
        console.error('[tasks:route] Queued workflow edits failed to save before completion for task', taskId, batchErr);
        return NextResponse.json(
          { error: 'Failed to save workflow step edits before completion', details: batchErr?.message ?? String(batchErr) },
          { status: 500 }
        );
      }
      try {
        const txResult = await executeGamificationTransaction(
          taskId, updatesToApply, taskBefore, decoded.uid
        );
        // The approval is COMMITTED at this point. Everything below —
        // decision audit, decision notifications, validator-alert
        // resolution, and the Supabase mirrors — is post-decision
        // bookkeeping that does not affect the response payload, so it
        // runs AFTER the response via after(): on multi-assignee
        // workflow steps this tail (a chain walk plus ~25 sequential
        // seam calls) is what pushed approvals past the function
        // timeout and left reviewers staring at a spinner for a
        // decision that had already landed. The work itself is
        // unchanged: same audit entry, same notifications, same
        // mirrors, same order.
        // Supabase seam: mirror-on-write from HELD payloads (census
        // 23 A2/A3 + census 05 L7): the post-transaction master image
        // is taskBefore + updatesToApply + the completion stamp the
        // transaction wrote, and the step images are the exact docs
        // this handler composed and committed above. Zero Firestore
        // re-reads after the commit, so a mirror re-read can never
        // turn a committed completion into a 500.
        const heldMirrorDocs = new Map<string, Record<string, any>>(heldStepDocs);
        heldMirrorDocs.set(taskId, {
          ...mergeHeldDoc(taskBefore, updatesToApply),
          ...(heldStartedAt ? { startedAt: heldStartedAt } : {}),
          completedAt: (taskBefore as any).completedAt ?? admin.firestore.Timestamp.now(),
        });
        const deferredPostCommit = async () => {
          // HIERARCHICAL VALIDATION: audit the decision and notify the submitter.
          // Non-blocking: audit/notify failures never fail the approval itself.
          try {
            const submitterUid = typeof (taskBefore as any).submittedBy === 'string' && (taskBefore as any).submittedBy
              ? String((taskBefore as any).submittedBy)
              : String((taskBefore as any).assigneeId || '');
            const roleLabel = (callerRole || 'manager').replace(/_/g, ' ');
            await logValidationDecision({
              taskId,
              validatorUid: decoded.uid,
              validatorRole: callerRole || '',
              validatorDepth: decisionAuth && decisionAuth.depth != null ? decisionAuth.depth : null,
              via: (decisionAuth && decisionAuth.via) || 'role',
              submitterUid,
              decision: 'approved',
            });
            if (submitterUid) {
              await notifyOnDecision({
                taskId,
                taskTitle: String((taskBefore as any).title || 'Task'),
                submitterUid,
                assignerId: (taskBefore as any).assignerId ? String((taskBefore as any).assignerId) : undefined,
                decision: 'approved',
                validatorUid: decoded.uid,
                validatorRoleLabel: roleLabel,
              });
              // The submission is decided: drain the "awaiting
              // validation" alerts the submission fan-out sent to the
              // rest of the validator chain and the named reviewer.
              // The chain UIDs come from the prelude's canValidateTask
              // walk when it captured them — no second walk.
              await resolveValidatorSubmissionAlerts({
                taskId,
                submitterUid,
                assignerId: (taskBefore as any).assignerId ? String((taskBefore as any).assignerId) : undefined,
                validatorUids: decisionAuth?.submitterChainUids ?? await getValidatorChainUids(submitterUid),
                reviewerUids: resolveTaskReviewerUids(taskBefore as any),
              });
            }
          } catch (auditErr) {
            console.warn('[tasks:route] Validation audit/notify failed (non-blocking):', auditErr);
          }
          await mirrorTaskDocsFromData(heldMirrorDocs);
          await mirrorTaskDeletesByIds(removedStepIds);
          // UNION GATE (workflows surface): workflow-linked docs also
          // mirror under the readers' 'workflows' gate, so step state
          // stays fresh there while the 'tasks' surface is OFF. The
          // payload form checks workflowId on the held data — a plain
          // task pays no read at all here. Never throws.
          await mirrorWorkflowLinkedTaskDocsFromData(heldMirrorDocs);
          await mirrorWorkflowTaskDeletesByIds(removedStepIds);
        };
        try {
          after(deferredPostCommit);
        } catch {
          // No request scope (e.g. a unit test invoking the handler
          // directly): run the same work inline rather than drop it.
          await deferredPostCommit();
        }
        return NextResponse.json({
          ok: true,
          taskId,
          badgeAwarded: false,
          transitionedToCompleted: true,
          taskBefore,
          taskAfter: { ...taskBefore, ...updatesToApply, ...txResult },
          uid: decoded.uid
        });
      } catch (txError: any) {
        console.error('[GAMIFICATION TRANSACTION CRASH]', txError);
        // DLQ write must never mask the original error. The payload can
        // carry nested FieldValue.delete() sentinels (cleared chapterId /
        // reviewerId), which set() rejects without merge, so this uses a
        // merge-safe write; and a DLQ failure is logged, not thrown, so
        // the response below still reports the real transaction error.
        try {
          const dlqRef = db.collection('dlq_points_retry').doc();
          await dlqRef.set({
            action: 'gamification_tx_failed',
            taskId,
            error: txError.message,
            payload: { updatesToApply },
            timestamp: admin.firestore.FieldValue.serverTimestamp(),
            status: 'PENDING_RETRY'
          }, { merge: true });
        } catch (dlqErr) {
          console.error('[tasks:route] DLQ write failed for task', taskId, 'original error preserved:', dlqErr);
        }
        return NextResponse.json({ error: 'Transaction failed via Strict Lock. DLQ Queued.', details: txError.message }, { status: 500 });
      }
    }

    // LEGACY ROLLUP DELETED. ALL COMPLETION LOGIC MOVED TO GAMIFICATION TRANSACTION MODULE.

    // =========================================
    // ACTIVITY LOGGING - Track all mutations
    // =========================================
    const actorId = decoded.uid;

    // Log status change
    if (updatesToApply.status && updatesToApply.status !== beforeStatus) {
      logTaskActivity(batch, db, taskId, 'status', actorId, {
        from: beforeStatus || 'unknown',
        to: updatesToApply.status,
      });

      // Create status change notifications (100% free - Firestore only)
      const taskTitle = (taskBefore as any).title || 'Task';
      const assigneeId = (taskBefore as any).assigneeId;
      const assignerId = (taskBefore as any).assignerId || (taskBefore as any).createdBy;

      // Submitted for review → notify the assigner/manager with EMAIL
      if (updatesToApply.status === 'submitted-for-review' && assignerId && assignerId !== actorId) {
        try {
          // Fetch manager details for email
          const managerDoc = await db.collection('users').doc(assignerId).get();
          const managerData = managerDoc.data();
          
          if (managerData) {
            const managerEmail = (await resolveUserEmail(db, assignerId)) || '';
            const managerName = managerData.displayName || 'Manager';

            // Fetch submitter name
            const submitterDoc = await db.collection('users').doc(actorId).get();
            const submitterName = submitterDoc.data()?.displayName || 'Team Member';

            await createNotification(db, assignerId, {
              type: 'task_status_change',
              title: 'Task Submitted for Review',
              body: `"${taskTitle}" has been submitted for your review`,
              link: `/admin/tasks?taskId=${taskId}`,
              taskId,
            }, managerEmail ? {
              recipientEmail: managerEmail,
              recipientName: managerName,
              actorName: submitterName,
              taskTitle,
              emailTemplate: 'task_submitted_for_review',
            } : undefined);
          }
        } catch (notifErr) {
          console.warn('[tasks:route] Review notification failed:', notifErr);
        }
      }

      // HIERARCHICAL VALIDATION: fan out to everyone above the submitter so
      // any eligible validator can act, not just the assigner. In-app only;
      // the assigner keeps the existing email path above.
      if (updatesToApply.status === 'submitted-for-review') {
        try {
          const validatorUids = await getValidatorChainUids(decoded.uid);
          const submitterName = await resolveDisplayName(decoded.uid);
          // NAMED REVIEWER: the task's designated reviewer joins the
          // fan-out (in-app + push) and additionally gets the
          // review-request email, mirroring the assigner path. A
          // reviewer who is also the assigner was already emailed by
          // the assigner block above and is not emailed twice.
          // Resolution is a pure read of the stamped uid fields.
          const reviewerUids = resolveTaskReviewerUids(taskBefore as any);
          await notifyValidatorsOnSubmission({
            taskId,
            taskTitle,
            submitterUid: decoded.uid,
            submitterName,
            validatorUids,
            reviewerUids,
            assignerId,
          });
          for (const reviewerUid of reviewerUids) {
            if (!reviewerUid || reviewerUid === decoded.uid || reviewerUid === assignerId) continue;
            try {
              const reviewerDoc = await db.collection('users').doc(reviewerUid).get();
              const reviewerData = reviewerDoc.data();
              const reviewerEmail = reviewerData?.email || '';
              if (reviewerEmail) {
                await sendEmailNotification(reviewerEmail, 'task_submitted_for_review', {
                  recipientName: reviewerData?.displayName || reviewerEmail,
                  taskTitle,
                  taskLink: `/admin/tasks?taskId=${taskId}`,
                  actorName: submitterName,
                });
              }
            } catch (reviewerMailErr) {
              console.warn('[tasks:route] Reviewer submission email failed (non-blocking):', reviewerMailErr);
            }
          }
        } catch (fanErr) {
          console.warn('[tasks:route] Validator fan-out failed (non-blocking):', fanErr);
        }
      }

      // Completed/approved notifications are now handled purely within the gamification transaction module.
    }

    // Log hours update
    const beforeHours = (taskBefore as any).hoursWorked;
    const afterHours = updatesToApply.hoursWorked;
    if (afterHours !== undefined && afterHours !== beforeHours) {
      logTaskActivity(batch, db, taskId, 'hours', actorId, {
        from: beforeHours || 0,
        to: afterHours,
      });
    }

    // Log progress report submission
    const beforeReport = (taskBefore as any).report;
    const afterReport = updatesToApply.report;
    if (afterReport && afterReport !== beforeReport) {
      logTaskActivity(batch, db, taskId, 'progress', actorId, {
        summary: afterReport.substring(0, 200) + (afterReport.length > 200 ? '...' : ''),
      });
    }

    try {
      await flushPendingUsersPrimaryOps(pendingUsersPrimary);
      await batch.commit();
    } catch (commitError: any) {
      console.error('[tasks:route] Batch transaction failed, sending to DLQ:', commitError);

      // Same DLQ guard as the completion path: merge-safe write so nested
      // FieldValue.delete() sentinels in the payload cannot throw, and a
      // DLQ failure is logged, not thrown, so the response below still
      // reports the real batch error instead of a generic 500.
      try {
        const dlqRef = db!.collection('dlq_points_retry').doc();
        await dlqRef.set({
          action: 'task_approval_failed',
          taskId,
          error: commitError.message,
          payload: { updatesToApply },
          timestamp: admin.firestore.FieldValue.serverTimestamp(),
          status: 'PENDING_RETRY'
        }, { merge: true });
      } catch (dlqErr) {
        console.error('[tasks:route] DLQ write failed for task', taskId, 'original error preserved:', dlqErr);
      }

      return NextResponse.json(
        { error: 'Transaction failed. Reverted to PENDING and triggered DLQ retry.' },
        { status: 500 }
      );
    }

    // Supabase seam: mirror-on-write for the master doc, any workflow
    // step writes, and any removed step deletes (no-op when the flag
    // is OFF) — from HELD payloads (census 23 A2/A3 + census 05 L7):
    // the master image is taskBefore + updatesToApply (the exact
    // state the batch just committed) and the step images are the
    // docs this handler composed above. Zero Firestore re-reads
    // after the commit, so under tasks primacy a failed re-read can
    // no longer 500 a committed update.
    const heldMirrorDocs = new Map<string, Record<string, any>>(heldStepDocs);
    heldMirrorDocs.set(taskId, {
      ...mergeHeldDoc(taskBefore, updatesToApply),
      ...(heldStartedAt ? { startedAt: heldStartedAt } : {}),
    });
    await mirrorTaskDocsFromData(heldMirrorDocs);
    await mirrorTaskDeletesByIds(removedStepIds);
    // UNION GATE (workflows surface): same reasoning as the seam
    // block above — workflow-linked docs mirror under 'workflows'
    // too. The payload form checks workflowId on the held data, so
    // non-workflow docs are skipped without any read.
    await mirrorWorkflowLinkedTaskDocsFromData(heldMirrorDocs);
    await mirrorWorkflowTaskDeletesByIds(removedStepIds);

    // HIERARCHICAL VALIDATION: audit the rejection and notify the submitter.
    if (updatesToApply.status === 'changes-requested' && decisionAuth) {
      try {
        const submitterUid = typeof (taskBefore as any).submittedBy === 'string' && (taskBefore as any).submittedBy
          ? String((taskBefore as any).submittedBy)
          : String((taskBefore as any).assigneeId || '');
        const roleLabel = (callerRole || 'manager').replace(/_/g, ' ');
        await logValidationDecision({
          taskId,
          validatorUid: decoded.uid,
          validatorRole: callerRole || '',
          validatorDepth: decisionAuth.depth != null ? decisionAuth.depth : null,
          via: decisionAuth.via || 'role',
          submitterUid,
          decision: 'rejected',
          reason: rejectionReason,
        });
        if (submitterUid) {
          await notifyOnDecision({
            taskId,
            taskTitle: String((taskBefore as any).title || 'Task'),
            submitterUid,
            assignerId: (taskBefore as any).assignerId ? String((taskBefore as any).assignerId) : undefined,
            decision: 'rejected',
            validatorUid: decoded.uid,
            validatorRoleLabel: roleLabel,
            reason: rejectionReason,
          });
          // Changes were requested, so the submission is decided for
          // this round: drain the chain's "awaiting validation" alerts
          // and the named reviewer's (a resubmission fans out a fresh set).
          await resolveValidatorSubmissionAlerts({
            taskId,
            submitterUid,
            assignerId: (taskBefore as any).assignerId ? String((taskBefore as any).assignerId) : undefined,
            validatorUids: decisionAuth?.submitterChainUids ?? await getValidatorChainUids(submitterUid),
            reviewerUids: resolveTaskReviewerUids(taskBefore as any),
          });
        }
      } catch (auditErr) {
        console.warn('[tasks:route] Rejection audit/notify failed (non-blocking):', auditErr);
      }
    }

    const taskAfter = { ...taskBefore, ...updatesToApply };

    // Respond with updated task snapshot and any awarding result
    return NextResponse.json({
      ok: true,
      taskId,
      badgeAwarded: false,
      pointsAwardedTotal: 0,
      completedOnTime: false,
      transitionedToCompleted: false,
      taskBefore,
      taskAfter,
      uid: decoded.uid,
    });
  } catch (error: any) {
    console.error('API_CRASH_DETAILS: [tasks:route] Update handler error', error);
    return NextResponse.json(
      { error: 'Internal Server Error', details: error?.message ?? String(error) },
      { status: 500 }
    );
  }
}

/**
 * Values copied out of a seam-read task doc carry SeamTimestamp plain
 * objects (toMillis/toDate functions) where a Firestore-read doc carries
 * admin Timestamps. A Firestore update must never receive a
 * SeamTimestamp, so copy-back values are normalized to a real admin
 * Timestamp at the same instant. Admin Timestamps pass through the same
 * conversion value-identical; anything else passes through untouched.
 */
function asFirestoreTimestamp(value: any): any {
  if (value && typeof value.toMillis === 'function') {
    try {
      return admin.firestore.Timestamp.fromMillis(value.toMillis());
    } catch {
      return value;
    }
  }
  return value;
}

/**
 * Merge a Firestore dot-path update into a task doc in memory, for the
 * mirror-on-write fetchers: the mirror must describe the post-update
 * state without re-reading Firestore. serverTimestamp sentinels resolve
 * to the write instant (what Firestore stores); Timestamp-like values
 * pass through untouched (sanitizeForMirror converts them to ISO
 * strings downstream).
 */
function buildPostAcceptanceTaskDoc(
  task: Record<string, any>,
  updateData: Record<string, any>
): Record<string, any> {
  const now = admin.firestore.Timestamp.now();
  const out: Record<string, any> = {
    ...task,
    acceptanceBy: { ...((task as any).acceptanceBy || {}) },
  };
  for (const [key, raw] of Object.entries(updateData)) {
    const kind = fieldValueKind(raw);
    if (kind === 'delete') {
      if (!key.startsWith('acceptanceBy.')) delete out[key];
      continue;
    }
    // serverTimestamp sentinels resolve to the write instant; any other
    // FieldValue transform has no local-doc form, so the pre-update
    // value stands (sanitizeForMirror drops transforms rather than
    // emitting them).
    if (kind === 'other') continue;
    const value = kind === 'serverTimestamp' ? now : raw;
    if (key.startsWith('acceptanceBy.')) {
      const rest = key.slice('acceptanceBy.'.length);
      const dot = rest.lastIndexOf('.');
      const uid = rest.slice(0, dot);
      const field = rest.slice(dot + 1);
      out.acceptanceBy[uid] = { ...(out.acceptanceBy[uid] || {}), [field]: value };
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * ACCEPTANCE HANDSHAKE: handle PATCH actions { taskId, action: 'accept' | 'decline' }.
 *
 * Gate: only the assignee (assigneeId or one of assigneeIds) OR someone above
 * the assignee in the reporting chain (via getValidatorChainUids) may
 * accept/decline on the assignee's behalf. Anything else is a 403.
 *
 * - accept: stamps the caller's per-assignee entry 'accepted' with server
 *   time and actor uid.
 * - decline: stamps the caller's per-assignee entry 'declined' and escalates
 *   to the validator/manager chain above the assignee(s) via
 *   notifyChainOnDecline.
 *
 * Per-assignee tracking (Bug 3, part D): a single shared doc can carry
 * several assignees, so acceptance lives in an `acceptanceBy` map keyed by
 * assignee uid: { status, acceptedAt, acceptedBy }. The caller stamps their
 * own entry; a manager above the chain stamps the entry of the assignee they
 * are above. Entries are lazily seeded for docs written before the map
 * existed. The legacy singular fields acceptanceStatus/acceptedAt/acceptedBy
 * mirror the PRIMARY (first) assignee so the cron reminder query and the
 * task UI keep reading a consistent aggregate.
 */
async function handleAcceptanceAction(request: NextRequest): Promise<NextResponse> {
  try {
    const db = getDb();
    if (!db) {
      console.error('[tasks:route] Acceptance handler blocked: Firestore not available');
      return NextResponse.json({ error: 'Internal Server Error: Firestore not initialized' }, { status: 500 });
    }
    const authResult = await authenticateRequest(request);
    if ('error' in authResult) return authResult.error;
    const decoded = authResult.decoded;
    const callerUid: string = decoded.uid;

    // Discipline (spec E.4.8): task acceptance is a privilege; a member
    // under a Strike 2 suspension may not accept or decline tasks.
    // The shared reader (lib/server/discipline/suspension.ts, census
    // leg L4) is seam-first only for opted-in call sites; acceptance
    // opts in because its raw Firestore read threw RESOURCE_EXHAUSTED
    // uncaught and 500'd every accept/decline during a read outage.
    {
      const block = await suspensionBlock(db, callerUid, new Date(), { seamFirst: true });
      if (block) {
        return NextResponse.json(block, { status: 403 });
      }
    }

    const body = await request.json().catch(() => null);
    const action = body?.action === 'decline' ? 'decline' : body?.action === 'accept' ? 'accept' : '';
    const taskId = typeof body?.taskId === 'string' && body.taskId ? body.taskId : '';
    if (!taskId || !action) {
      return NextResponse.json({ error: 'Invalid request: taskId and action (accept|decline) are required' }, { status: 400 });
    }

    const taskRef = db.collection('tasks').doc(taskId);
    // Task read, seam-first. Tasks are a Supabase-PRIMARY surface: the
    // seam copy is the store of record, so a seam hit (doc or genuine
    // miss) is authoritative and the Firestore doc — a mirror of it —
    // is never read. Only when the seam is unavailable or errors does
    // the legacy Firestore read run; if that read then fails transiently
    // (Firestore read quota exhausted while the seam is degraded too)
    // the task state is unavailable from both stores, so answer 503
    // instead of the crash 500 this ladder replaces. Flag OFF keeps the
    // legacy read exactly as before.
    const tasksSeamOn = isTasksSupaFlagOn();
    let task: any = null;
    let taskExists = false;
    let seamServedTask = false;
    if (tasksSeamOn) {
      try {
        const seamDoc = await getTaskDocViaSeam(taskId);
        if (seamDoc) {
          seamServedTask = true;
          taskExists = seamDoc.exists;
          task = seamDoc.data;
        }
      } catch (seamErr) {
        console.error('[tasks:route] Acceptance task read via the seam failed; falling back to Firestore:', seamErr);
      }
    }
    if (!seamServedTask) {
      if (!tasksSeamOn) {
        const snap = await taskRef.get();
        taskExists = snap.exists;
        task = snap.exists ? snap.data() : null;
      } else {
        try {
          const snap = await taskRef.get();
          taskExists = snap.exists;
          task = snap.exists ? snap.data() : null;
        } catch (fsErr) {
          if (isTransientAuthzError(fsErr)) {
            console.error('[tasks:route] Acceptance task read failed on both stores (transient Firestore failure):', fsErr);
            return NextResponse.json(
              { error: 'Task state is temporarily unavailable. Please retry shortly.', error_code: 'task_read_unavailable' },
              { status: 503 }
            );
          }
          throw fsErr;
        }
      }
    }
    if (!taskExists) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    const assigneeIds: string[] = Array.isArray(task.assigneeIds) && task.assigneeIds.length
      ? task.assigneeIds.map((v: any) => String(v)).filter(Boolean)
      : task.assigneeId
        ? [String(task.assigneeId)]
        : [];
    if (assigneeIds.length === 0) {
      return NextResponse.json({ error: 'Task has no assignee; the acceptance handshake does not apply' }, { status: 400 });
    }

    const isAssignee = assigneeIds.includes(callerUid);
    // The caller stamps their own entry when they are an assignee; a manager
    // above the reporting chain stamps the entry of the assignee they are above.
    let onBehalfForUid: string | null = null;
    if (!isAssignee) {
      try {
        for (const aid of assigneeIds) {
          if (aid === callerUid) continue;
          const chain = await getValidatorChainUids(aid);
          if (chain.includes(callerUid)) {
            onBehalfForUid = aid;
            console.log(`[tasks:route] Acceptance on behalf granted: ${callerUid} is above ${aid}`);
            break;
          }
        }
      } catch (e) {
        console.warn('[tasks:route] Acceptance chain check failed (non-blocking):', e);
      }
    }
    if (!isAssignee && !onBehalfForUid) {
      return NextResponse.json(
        { error: 'Forbidden: only the assignee or someone above them in the reporting chain can accept or decline' },
        { status: 403 }
      );
    }
    const targetUid: string = isAssignee ? callerUid : (onBehalfForUid as string);

    const targetStatus = action === 'accept' ? 'accepted' : 'declined';

    // Build the effective per-assignee acceptance map, lazily seeding entries
    // for docs written before the map existed. Legacy singular state is
    // carried onto the assignee who was recorded as acting; docs where the
    // legacy state was set by a non-assignee (an on-behalf manager) are
    // attributed to the primary assignee so the aggregate stays consistent.
    const storedMap = task.acceptanceBy && typeof task.acceptanceBy === 'object' ? task.acceptanceBy : {};
    const legacyActor: string | null = task.acceptedBy ? String(task.acceptedBy) : null;
    const legacyActed = task.acceptanceStatus === 'accepted' || task.acceptanceStatus === 'declined';
    const acceptanceBy: Record<string, any> = {};
    const newlySeeded: string[] = [];
    for (const aid of assigneeIds) {
      const stored = storedMap[aid];
      if (stored && typeof stored === 'object' && stored.status) {
        acceptanceBy[aid] = stored;
        continue;
      }
      const actorIsThisAssignee = legacyActed && legacyActor === aid;
      const actorIsOutsider = legacyActed && !!legacyActor && !assigneeIds.includes(legacyActor);
      if (actorIsThisAssignee || (actorIsOutsider && aid === assigneeIds[0])) {
        acceptanceBy[aid] = {
          status: task.acceptanceStatus,
          acceptedAt: task.acceptedAt ?? null,
          acceptedBy: legacyActor,
        };
      } else {
        acceptanceBy[aid] = { status: 'pending-acceptance', acceptedAt: null, acceptedBy: null };
      }
      newlySeeded.push(aid);
    }

    if (acceptanceBy[targetUid].status === targetStatus) {
      return NextResponse.json({
        ok: true,
        taskId,
        action,
        acceptanceStatus: acceptanceBy[assigneeIds[0]].status,
        already: true,
      });
    }

    // The singular fields mirror the PRIMARY assignee (backward compatible
    // with the cron reminder query and the task UI, which read
    // acceptanceStatus). Dot paths create the map on legacy docs.
    const targetIsPrimary = targetUid === assigneeIds[0];
    const primaryEntry = acceptanceBy[assigneeIds[0]];
    const updateData: Record<string, any> = {
      [`acceptanceBy.${targetUid}.status`]: targetStatus,
      [`acceptanceBy.${targetUid}.acceptedAt`]: admin.firestore.FieldValue.serverTimestamp(),
      [`acceptanceBy.${targetUid}.acceptedBy`]: callerUid,
      acceptanceStatus: targetIsPrimary ? targetStatus : primaryEntry.status,
      acceptedAt: targetIsPrimary
        ? admin.firestore.FieldValue.serverTimestamp()
        : asFirestoreTimestamp(primaryEntry.acceptedAt ?? null),
      acceptedBy: targetIsPrimary ? callerUid : (primaryEntry.acceptedBy ?? null),
      updatedAt: admin.firestore.Timestamp.now(),
    };
    // Backfill the seeded entries for the other assignees so legacy docs get
    // a complete map on their first write.
    for (const aid of newlySeeded) {
      if (aid === targetUid) continue;
      updateData[`acceptanceBy.${aid}.status`] = acceptanceBy[aid].status;
      updateData[`acceptanceBy.${aid}.acceptedAt`] = asFirestoreTimestamp(acceptanceBy[aid].acceptedAt);
      updateData[`acceptanceBy.${aid}.acceptedBy`] = acceptanceBy[aid].acceptedBy;
    }
    await taskRef.update(updateData);
    // Post-update doc built LOCALLY from the pre-update state plus the
    // update just written. The mirrors below previously re-read the
    // task from Firestore to fetch this state; under tasks primacy a
    // failed re-read RETHROWS out of mirrorTaskDocById, so a successful
    // accept still answered 500 whenever Firestore reads were
    // unavailable (e.g. read-quota exhaustion) — the failure this fix
    // removes. The mirrors now consume the local doc: zero Firestore
    // reads after the write.
    const postUpdateTask = buildPostAcceptanceTaskDoc(task, updateData);
    // Supabase seam: mirror-on-write (no-op when the flag is OFF).
    await mirrorTaskDocById(taskId, async () => postUpdateTask);
    // UNION GATE (workflows surface): an acceptance change on a
    // workflow step mirrors under 'workflows' too.
    await mirrorWorkflowLinkedTaskDocsByIds([taskId], async () => postUpdateTask);
    try {
      await taskRef.collection('activity').add({
        type: 'assignee',
        userId: callerUid,
        data: { action, acceptanceStatus: targetStatus, onBehalf: !isAssignee, targetAssignee: targetUid },
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    } catch (actErr) {
      console.warn('[tasks:route] Acceptance activity log failed (non-blocking):', actErr);
    }

    // DECLINE ESCALATION: notify the validator/manager chain above the
    // assignee(s) that the task was declined and needs reassignment.
    if (action === 'decline') {
      try {
        const chainUids = new Set<string>();
        for (const aid of assigneeIds) {
          const chain = await getValidatorChainUids(aid);
          for (const u of chain) chainUids.add(u);
        }
        const declinedByName = await resolveDisplayName(callerUid);
        const assigneeName = await resolveDisplayName(assigneeIds[0]);
        await notifyChainOnDecline({
          taskId,
          taskTitle: String(task.title || 'Task'),
          declinedByUid: callerUid,
          declinedByName,
          assigneeName,
          chainUids: Array.from(chainUids),
          assignerId: task.assignerId ? String(task.assignerId) : undefined,
        });
      } catch (escErr) {
        console.warn('[tasks:route] Decline escalation notify failed (non-blocking):', escErr);
      }
    }

    return NextResponse.json({
      ok: true,
      taskId,
      action,
      // Legacy readers see the primary assignee's aggregate state; the
      // per-assignee map carries the full truth.
      acceptanceStatus: targetIsPrimary ? targetStatus : primaryEntry.status,
      acceptedBy: callerUid,
      targetAssignee: targetUid,
    });
  } catch (error: any) {
    console.error('API_CRASH_DETAILS: [tasks:route] Acceptance handler error', error);
    return NextResponse.json(
      { error: 'Internal Server Error', details: error?.message ?? String(error) },
      { status: 500 }
    );
  }
}

/**
 * PATCH handler for partial task updates.
 * See `handleUpdate` for:
 * - Authentication
 * - Status transition detection
 * - On-time calculation and atomic counters
 * - Optional badge awarding
 */
export async function PATCH(request: NextRequest) {
  // ACCEPTANCE HANDSHAKE: route { action: 'accept' | 'decline' } to the
  // dedicated handler. The probe runs on a cloned request so the original
  // body stream stays intact for whichever handler consumes it. Everything
  // else flows through the generic update path below.
  const probe = await request.clone().json().catch(() => null);
  if (probe && (probe.action === 'accept' || probe.action === 'decline')) {
    return handleAcceptanceAction(request);
  }
  return handleUpdate(request);
}

/**
 * PUT handler for full task updates (treated the same as PATCH here).
 * See `handleUpdate` for the awarding logic and authentication details.
 */
export async function PUT(request: NextRequest) {
  return handleUpdate(request);
}

/**
 * POST handler for creating tasks.
 *
 * Payload: either `{ task: {...} }` or a raw task object.
 * Supports `assigneeId` (single) or `assigneeIds` (multiple); we create ONE
 * shared task doc carrying the full assignee list (Bug 3: no more one doc
 * per assignee). `assigneeId` mirrors the primary (first, sorted) assignee
 * so legacy singular readers keep working; `assigneeIds` carries the team.
 * A 60s idempotency guard dedupes retried POSTs via a deterministic
 * `dedupeKey` (assignerId + trimmed title + canonical deadline + sorted
 * assignee set) written on every created doc.
 *
 * Responsibilities:
 * - Authenticate using a Firebase ID token.
 * - Enforce task management permissions (custom claims or admin roles).
 * - Normalize `deadline` and set authoritative server timestamps for `createdAt`/`updatedAt`.
 * - Create the task document(s).
 * - Atomically increment user counters on assignment:
 *     · `tasksAssignedCount` (+1 per task)
 *     · `lastTaskAssignedAt` (server timestamp)
 * - Optionally increment project-level counters (`projects/{id}.taskCount`).
 */
export async function POST(request: NextRequest) {
  try {
    const db = getDb();
    if (!db) {
      console.error('[tasks:route] Create handler blocked: Firestore not available');
      return NextResponse.json({ error: 'Internal Server Error: Firestore not initialized' }, { status: 500 });
    }
    const authResult = await authenticateRequest(request);
    if ('error' in authResult) return authResult.error;
    const decoded = authResult.decoded;

    const body = await request.json();
    console.debug('[tasks:route] CREATE body received', { body });
    const raw = body?.task ?? body ?? {};

    // Permission check aligned with security rules: manageTasks, canManageTasks, or admin role
    const claims: any = decoded || {};
    let canManage = !!(
      (claims.permissions && claims.permissions.manageTasks === true) ||
      claims.manageTasks === true ||
      claims.canManageTasks === true
    );

    if (!canManage) {
      // Census 05, leg L1: this block used to also run a raw
      // roles/{uid} get whose result was never used (the permission
      // decision below reads the seam-first identity bundle). The
      // dead read is gone; the decision is unchanged.
      canManage = await hasServerPermissionForUser(db, decoded.uid, 'canManageTasks');
    }

    // HIERARCHY-AWARE TASK CREATION: If not yet authorized via role/claims,
    // check if the user has ANY subordinates in the hierarchy.
    // Any manager with people below them can create tasks for their team.
    if (!canManage) {
      try {
        const { getDirectSubordinates } = await import('@/lib/server/hierarchy-utils');
        const directSubs = await getDirectSubordinates(decoded.uid);
        if (directSubs.length > 0) {
          canManage = true;
          console.log(`[tasks:route] Hierarchy-based task creation granted: ${decoded.uid} has ${directSubs.length} subordinates`);
        }
      } catch (e) {
        console.warn('[tasks:route] Hierarchy check for creation failed:', e);
      }
    }

    if (!canManage) {
      return NextResponse.json({ error: 'Forbidden: insufficient privileges to create tasks' }, { status: 403 });
    }

    const TaskStatusEnum = z.enum(['pending', 'in-progress', 'submitted-for-review', 'completed', 'overdue']);
    const TaskCreateSchema = z.object({
      title: z.string().min(1).max(256),
      description: z.string(),
      points: z.number().min(0),
      deadline: z.union([z.string(), z.number(), z.date()]),
      status: TaskStatusEnum.default('pending'),
      workflowTitle: z.string().optional(),
      individualDeadline: z.union([z.string(), z.number(), z.date()]).optional(),
      isCurrentStep: z.boolean().optional(),
      workflowParticipantIds: z.array(z.string()).optional(),
      projectId: z.string().optional(),
      chapterId: z.string().optional(),
      completionBadgeId: z.string().optional(),
      penaltyPoints: z.number().optional(),
      workflowBonusPoints: z.number().optional(),
      reviewerId: z.string().optional(),
      // FIELD-WORK GUARDRAILS: on-site tasks carry a location requirement and
      // require an availability confirmation before anyone is assigned.
      requiresOnSitePresence: z.boolean().optional(),
      locationRequired: z.string().trim().min(1).max(256).optional(),
      availabilityConfirmed: z.boolean().optional(),
      availabilityNote: z.string().trim().max(1000).optional(),
      guidance: z.object({
        description: z.string().optional(),
        steps: z.array(z.string()).optional(),
        estimatedTime: z.number().optional(),
      }).optional(),
      workflowId: z.string().optional(),
      sequenceIndex: z.number().int().optional(),
      dependsOnTaskId: z.string().optional(),
      role: z.string().optional(),
      releasedAt: z.union([z.string(), z.number(), z.date()]).optional(),
      assigneeId: z.string().optional(),
      assigneeIds: z.array(z.string()).optional(),
      report: z.string().optional(),
      resources: z.array(z.object({
        type: z.enum(['link', 'drive', 'github', 'doc', 'video', 'other']),
        url: z.string().url(),
        title: z.string()
      })).optional(),
    }).refine((data) => {
      const ids = Array.isArray(data.assigneeIds) ? data.assigneeIds : [];
      const single = data.assigneeId ? [data.assigneeId] : [];
      return (ids.length + single.length) > 0;
    }, { message: 'At least one assignee is required' });
    const parsed = TaskCreateSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid request', details: parsed.error.flatten() }, { status: 400 });
    }
    const data = parsed.data as any;

    // FIELD-WORK GUARDRAILS: a task flagged as requiring on-site presence must
    // name the location AND carry an availability confirmation. Without the
    // confirmation the assignment is rejected here, before any task document
    // or counter write, so a volunteer who is out of town can never be
    // silently assigned field work.
    const requiresOnSitePresence: boolean = data.requiresOnSitePresence === true;
    const availabilityConfirmed: boolean = data.availabilityConfirmed === true;
    if (requiresOnSitePresence) {
      if (!data.locationRequired) {
        return NextResponse.json({
          error: 'A location is required when the task requires on-site presence',
          error_code: 'location_required_missing',
        }, { status: 400 });
      }
      if (!availabilityConfirmed) {
        return NextResponse.json({
          error: 'Cannot assign task: it requires on-site presence but no availability confirmation was provided.',
          message: 'Set availabilityConfirmed to true (with an optional availabilityNote) to confirm the assignee is available at the required location.',
          error_code: 'availability_confirmation_missing',
        }, { status: 400 });
      }
    }
    const title: string = data.title;
    const description: string = data.description;
    const points: number = data.points;
    const workflowTitle: string | null = data.workflowTitle ? String(data.workflowTitle) : null;
    let deadline: Date | null = null;
    if (typeof data.deadline === 'string') {
      const d = new Date(data.deadline);
      if (!isNaN(d.getTime())) deadline = d;
    } else if (typeof data.deadline === 'number') {
      const d = new Date(data.deadline);
      if (!isNaN(d.getTime())) deadline = d;
    } else if (data.deadline instanceof Date) {
      deadline = data.deadline as Date;
    }
    if (!deadline) {
      return NextResponse.json({ error: 'Invalid deadline' }, { status: 400 });
    }
    if (deadline.getTime() < Date.now()) {
      return NextResponse.json({ error: 'Deadline must be in the future' }, { status: 400 });
    }
    const status: string = String(data.status).toLowerCase();
    const projectId: string | null = data.projectId ? String(data.projectId) : null;
    const chapterId: string | null = data.chapterId ? String(data.chapterId) : null;
    const completionBadgeId: string | null = data.completionBadgeId ? String(data.completionBadgeId) : null;
    const workflowId: string | null = data.workflowId ? String(data.workflowId) : null;
    const sequenceIndex: number | undefined = typeof data.sequenceIndex === 'number' ? data.sequenceIndex : undefined;
    const dependsOnTaskId: string | null = data.dependsOnTaskId ? String(data.dependsOnTaskId) : null;
    const role: string | null = data.role ? String(data.role) : null;
    let releasedAt: admin.firestore.Timestamp | null = null;
    if (data.releasedAt) {
      if (typeof data.releasedAt === 'string') {
        const dt = new Date(data.releasedAt as string);
        if (!isNaN(dt.getTime())) releasedAt = admin.firestore.Timestamp.fromDate(dt);
      } else if (typeof data.releasedAt === 'number') {
        const dt = new Date(data.releasedAt as number);
        if (!isNaN(dt.getTime())) releasedAt = admin.firestore.Timestamp.fromDate(dt);
      } else if (data.releasedAt instanceof Date) {
        releasedAt = admin.firestore.Timestamp.fromDate(data.releasedAt as Date);
      }
    }
    const assigneeIds: string[] = Array.isArray(data.assigneeIds)
      ? data.assigneeIds.map((v: any) => String(v))
      : (data.assigneeId ? [String(data.assigneeId)] : []);

    const workflowParticipantIds: string[] = Array.isArray(data.workflowParticipantIds)
      ? data.workflowParticipantIds.map((v: any) => String(v))
      : [];

    let individualDeadline: Date | null = null;
    if (typeof data.individualDeadline === 'string') {
      const d = new Date(data.individualDeadline);
      if (!isNaN(d.getTime())) individualDeadline = d;
    } else if (typeof data.individualDeadline === 'number') {
      const d = new Date(data.individualDeadline);
      if (!isNaN(d.getTime())) individualDeadline = d;
    } else if (data.individualDeadline instanceof Date) {
      individualDeadline = data.individualDeadline as Date;
    }
    const isCurrentStep: boolean = typeof data.isCurrentStep === 'boolean' ? data.isCurrentStep : false;

    // Validate assignee status: block banned, vacationing, or invalid users
    const finalAssigneeIds: string[] = [];
    const createStatusCache: UserStatusCache = new Map();

    for (const aid of assigneeIds) {
      const statusCheck = await validateUserStatus(aid, createStatusCache);

      if (!statusCheck.isValid) {
        const userName = (await resolveUserDisplayName(aid)) || aid;

        if (statusCheck.isBanned) {
          return NextResponse.json({
            error: 'Cannot assign tasks to banned users',
            message: `The following user is banned: ${userName}. Please select different assignees.`
          }, { status: 403 });
        }

        if (statusCheck.isOnVacation) {
          let coveringName = 'none assigned';
          if (statusCheck.coveringOfficerId) {
            coveringName = (await resolveUserDisplayName(statusCheck.coveringOfficerId)) || statusCheck.coveringOfficerId;
          }
          return NextResponse.json({
            error: 'Cannot assign tasks to users on vacation',
            message: `The following user is on vacation: ${userName}. Their covering officer is ${coveringName}. Please assign the covering officer or select different assignees.`
          }, { status: 403 });
        }

        return NextResponse.json({
          error: 'Cannot assign tasks to invalid users',
          message: statusCheck.error || `User ${userName} is not valid for assignment.`
        }, { status: 403 });
      }

      // CHAPTER SCOPING: chapter-scoped creators may only assign within their chapter.
      const chapterCheck = await assertChapterAccess(db, decoded.uid, aid);
      if (!chapterCheck.allowed) {
        return NextResponse.json({ error: 'Forbidden: cannot assign tasks outside your chapter' }, { status: 403 });
      }

      finalAssigneeIds.push(aid);
    }

    // SINGLE-DOC CREATION (Bug 3): one shared task doc per assignment, no
    // matter how many assignees. `assigneeId` mirrors the PRIMARY (first)
    // assignee so legacy singular readers keep working; `assigneeIds`
    // carries the full team. Per-assignee fan-out (user counters,
    // notifications, acceptance nudges) still runs per person; aggregates
    // (project counter, workflow members, activity log) run exactly once.
    const sortedIds = Array.from(new Set(finalAssigneeIds.map(String).filter(Boolean))).sort();
    const primaryAssigneeId = sortedIds[0];

    // IDEMPOTENCY GUARD (Bug 3): a retried POST (double-click, reconnect,
    // fan-out retry) must not create a duplicate doc. The doc carries a
    // deterministic dedupeKey (assigner + trimmed title + canonical
    // deadline + sorted assignee set); a single-field equality query on it
    // needs no composite index and always finds the candidate, no matter
    // how many tasks the assigner has. The 60s window is checked in memory.
    const deadlineMs = deadline.getTime();
    const trimmedTitle = title.trim();
    const dedupeKey = JSON.stringify([decoded.uid, trimmedTitle, deadlineMs, sortedIds]);
    const dedupeCutoffMs = Date.now() - 60_000;
    const recentSnap = await db.collection('tasks')
      .where('dedupeKey', '==', dedupeKey)
      .limit(5)
      .get();
    const duplicateDoc = recentSnap.docs.find((d) => {
      const createdAt = (d.data() as any)?.createdAt;
      const createdMs = typeof createdAt?.toMillis === 'function'
        ? createdAt.toMillis()
        : (createdAt instanceof Date ? createdAt.getTime() : 0);
      return createdMs >= dedupeCutoffMs;
    });
    if (duplicateDoc) {
      console.log('[tasks:route] Deduplicated task create', { taskId: duplicateDoc.id, assignerId: decoded.uid });
      return NextResponse.json({
        success: true,
        created: [{ id: duplicateDoc.id, assigneeId: primaryAssigneeId }],
        deduped: true,
      });
    }

    const taskDoc: Record<string, any> = {
      title,
      description,
      assignerId: decoded.uid,
      assigneeId: primaryAssigneeId,
      assigneeIds: sortedIds,
      // Idempotency key for the 60s dedupe guard above: assigner + trimmed
      // title + canonical deadline + sorted assignee set.
      dedupeKey,
      deadline,
      status,
      points,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      reminderSent24h: false,
      // ACCEPTANCE HANDSHAKE: every assigned task starts unacknowledged.
      // The per-assignee map is seeded here so the acceptance handler sees
      // a complete map from day one; the singular fields mirror the primary
      // assignee for legacy readers.
      acceptanceStatus: 'pending-acceptance',
      acceptedAt: null,
      acceptedBy: null,
      acceptanceBy: Object.fromEntries(
        sortedIds.map((uid) => [uid, { status: 'pending-acceptance', acceptedAt: null, acceptedBy: null }])
      ),
    };
    // Conditionally add optional fields to avoid "undefined" Firestore error
    if (workflowId) taskDoc.workflowId = workflowId;
    if (workflowTitle) taskDoc.workflowTitle = workflowTitle;
    // CRITICAL: Always ensure workflowParticipantIds is populated so profile queries work
    // Include the explicit participants, ALL assignees, and the assigner.
    const allParticipants = new Set([
      ...(workflowParticipantIds || []),
      ...sortedIds,
      decoded.uid // Also include the creator/assigner
    ].filter(Boolean));
    taskDoc.workflowParticipantIds = Array.from(allParticipants);
    if (sequenceIndex !== undefined) taskDoc.sequenceIndex = sequenceIndex;
    if (dependsOnTaskId) taskDoc.dependsOnTaskId = dependsOnTaskId;
    if (role) taskDoc.role = role;
    if (releasedAt) taskDoc.releasedAt = releasedAt;
    if (individualDeadline) taskDoc.individualDeadline = individualDeadline;
    if (isCurrentStep) taskDoc.isCurrentStep = isCurrentStep;
    if (raw.report) taskDoc.report = raw.report;
    if (data.resources) taskDoc.resources = data.resources;
    if (projectId) taskDoc.projectId = projectId;
    if (chapterId) taskDoc.chapterId = chapterId;
    if (completionBadgeId) taskDoc.completionBadgeId = completionBadgeId;
    if (typeof data.penaltyPoints === 'number') taskDoc.penaltyPoints = data.penaltyPoints;
    if (typeof data.workflowBonusPoints === 'number') taskDoc.workflowBonusPoints = data.workflowBonusPoints;
    if (data.guidance) taskDoc.guidance = data.guidance;
    if (data.reviewerId) {
      taskDoc.reviewerId = data.reviewerId;
      // reviewerIds is the array form of the same designation; the
      // creation routes always stamp the two together.
      taskDoc.reviewerIds = [data.reviewerId];
    }
    // FIELD-WORK GUARDRAILS: persist the on-site requirement and the
    // availability confirmation on the shared doc so the obligation and
    // the confirmation are visible to the assignees, reviewers, and readers.
    taskDoc.requiresOnSitePresence = requiresOnSitePresence;
    if (requiresOnSitePresence) {
      taskDoc.locationRequired = String(data.locationRequired).trim();
      taskDoc.availabilityConfirmed = true;
      taskDoc.availabilityConfirmedAt = admin.firestore.FieldValue.serverTimestamp();
      if (data.availabilityNote) taskDoc.availabilityNote = String(data.availabilityNote).trim();
    }

    // Supabase write primacy (cutover, SUPA_PRIMARY=tasks): the adapter
    // write commits FIRST under a pre-generated id and throws on failure
    // (the request fails; nothing is created anywhere). The Firestore
    // add below then runs as the post-commit mirror, best-effort. With
    // primacy inactive this is exactly the pre-cutover flow: a plain
    // Firestore .add() and docRef carries the Firestore-generated id.
    let docRef!: FirebaseFirestore.DocumentReference;
    const createdViaPrimary = await (async () => {
      const candidate = db.collection('tasks').doc();
      const primary = await createTaskDocPrimaryFirst(candidate.id, taskDoc);
      if (!primary) return false;
      try {
        await candidate.set(taskDoc);
      } catch (mirrorErr) {
        console.warn(`[tasks:route] Firestore mirror create failed for task ${candidate.id} after primary commit (non-blocking):`, mirrorErr);
      }
      docRef = candidate;
      return true;
    })();
    if (!createdViaPrimary) {
      docRef = await db.collection('tasks').add(taskDoc);
    }

    // Log task creation activity (once per shared doc)
    await db.collection('tasks').doc(docRef.id).collection('activity').add({
      type: 'create',
      userId: decoded.uid,
      data: {
        title,
        assigneeId: primaryAssigneeId,
        assigneeIds: sortedIds,
      },
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`[tasks:activity] Logged create for task ${docRef.id} by ${decoded.uid}`);

    // Supabase seam: mirror-on-write (no-op when the surface flag is OFF
    // or the adapter is absent; a mirror failure never fails the request).
    // Skipped when the doc was created via the primary write above:
    // the primary store already holds it, and a re-sync failure must not
    // report failure for a committed create.
    // Payload mirrors (census 23 A2/A3): the created doc is fully
    // held in `taskDoc`; resolveForPrimaryWrite resolves its
    // serverTimestamp sentinels to the write instant, which is what
    // a post-commit re-read would have returned. Zero Firestore
    // re-reads, and the union gate checks workflowId on the held
    // payload instead of fetching to find out.
    const heldCreatedDoc = resolveForPrimaryWrite(taskDoc);
    if (!createdViaPrimary) {
      await mirrorTaskDocFromData(docRef.id, heldCreatedDoc);
    }
    // UNION GATE (workflows surface): a task created already linked
    // to a workflow mirrors under 'workflows' too. Idempotent upsert:
    // under tasks primacy the row already landed via the primary write;
    // with primacy OFF this is the only path into the mirror for
    // workflow-linked docs. The helper skips non-workflow-linked docs
    // without touching any store.
    await mirrorWorkflowLinkedTaskDocsFromData([[docRef.id, heldCreatedDoc]]);

    // Fetch the assigner name once for all per-assignee notifications below.
    const assignerDoc = await db.collection('users').doc(decoded.uid).get();
    const assignerName = assignerDoc.data()?.displayName || decoded.email || 'Your Manager';

    // PER-ASSIGNEE FAN-OUT: in-app notification + email and user counters
    // for every assignee on the shared doc.
    for (const assigneeId of sortedIds) {
      // Create in-app notification + email for assignee
      if (assigneeId !== decoded.uid) {
        // Fetch assignee details for email notification
        const assigneeDoc = await db.collection('users').doc(assigneeId).get();
        const assigneeData = assigneeDoc.data();
        const assigneeEmail = (await resolveUserEmail(db, assigneeId)) || '';
        const assigneeName = assigneeData?.displayName || 'Team Member';

        const taskLink = `/profile/unified?uid=${assigneeId}&task=${docRef.id}`;
        // Render the deadline in the assignee's timezone so the email shows the
        // same wall clock they see on the site.
        const dueDateStr = deadline ? new Date(deadline).toLocaleDateString('en-US', {
          weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
          hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Karachi',
        }) : undefined;

        await createNotification(db, assigneeId, {
          type: 'task_assigned',
          title: 'New Task Assigned',
          body: `You have been assigned: "${title}"`,
          link: taskLink,
          taskId: docRef.id,
        }, assigneeEmail ? {
          recipientEmail: assigneeEmail,
          recipientName: assigneeName,
          actorName: assignerName,
          taskTitle: title,
          dueDate: dueDateStr,
          emailTemplate: 'task_assigned',
        } : undefined);
      }

      // Update user counters (atomic increments for correctness)
      // WRITE PRIMACY (G-USER-5, U-36): under isSupaPrimary('users')
      // the RMW primary lands first (loud); the Firestore set becomes
      // the best-effort reverse mirror with its native increment.
      const userRef = db.collection('users').doc(assigneeId);
      const assignedCounterPayload = {
        tasksAssignedCount: admin.firestore.FieldValue.increment(1),
        lastTaskAssignedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      if (await identityPrimaryFlagOn('users')) {
        await primaryIdentitySet('users', 'users', assigneeId, assignedCounterPayload, { merge: true });
        try {
          await userRef.set(assignedCounterPayload, { merge: true });
        } catch (mirrorErr) {
          console.error('[tasks] Firestore reverse mirror (assigned counter) failed after Supa primary commit:', mirrorErr);
        }
      } else {
        await userRef.set(assignedCounterPayload, { merge: true });
      }
    }

    // ACCEPTANCE HANDSHAKE: nudge every assignee to accept or decline.
    // In-app + push only; the emails above already carry the assignment.
    try {
      await notifyAcceptanceRequest({
        taskId: docRef.id,
        taskTitle: title,
        assigneeUids: sortedIds,
        assignerName,
        excludeUid: decoded.uid,
      });
    } catch (nudgeErr) {
      console.warn('[tasks:route] Acceptance nudge failed (non-blocking):', nudgeErr);
    }

    // NAMED REVIEWER: one designation email when the task names a
    // reviewer who is neither the creator nor already an assignee
    // (assignees were emailed above; the workflow-level equivalent
    // lives in POST /api/workflows). A blank profile email skips
    // silently and a mail failure never fails creation.
    if (data.reviewerId && data.reviewerId !== decoded.uid && !sortedIds.includes(data.reviewerId)) {
      try {
        const reviewerDoc = await db.collection('users').doc(data.reviewerId).get();
        const reviewerData = reviewerDoc.data();
        const reviewerEmail = reviewerData?.email || '';
        if (reviewerEmail) {
          sendEmailNotification(reviewerEmail, 'task_reviewer_assigned', {
            recipientName: reviewerData?.displayName || reviewerEmail,
            taskTitle: title,
            taskLink: `/profile/unified?uid=${data.reviewerId}&task=${docRef.id}`,
            actorName: assignerName,
            dueDate: deadline ? new Date(deadline as any).toLocaleDateString('en-US', {
              weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
              hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Karachi',
            }) : undefined,
          }).catch((e) => console.warn('[tasks:route] Reviewer designation email failed (non-blocking):', e));
        }
      } catch (reviewerErr) {
        console.warn('[tasks:route] Reviewer designation email failed (non-blocking):', reviewerErr);
      }
    }

    // Update project counters (if linked): exactly once per shared doc.
    if (projectId) {
      const projRef = db.collection('projects').doc(projectId);
      await projRef.set({
        taskCount: admin.firestore.FieldValue.increment(1),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    }

    // Ensure workflow members exist if this is part of a workflow (once per
    // shared doc).
    if (workflowId) {
      const participants = new Set([
        decoded.uid, // assigner
        ...sortedIds,
        ...workflowParticipantIds
      ]);

      const memberBatch = db.batch();
      let hasMemberUpdates = false;

      for (const uid of participants) {
        if (!uid) continue;
        const memberId = `${workflowId}_${uid}`;
        const memberRef = db.collection('workflow_members').doc(memberId);
        // Use set with merge to be idempotent
        memberBatch.set(memberRef, {
          workflowId,
          userId: uid,
          joinedAt: admin.firestore.FieldValue.serverTimestamp(),
          role: uid === decoded.uid ? 'owner' : 'member'
        }, { merge: true });
        hasMemberUpdates = true;
      }

      if (hasMemberUpdates) {
        await memberBatch.commit();
      }
    }

    const created = [{ id: docRef.id, assigneeId: primaryAssigneeId }];
    console.log('[tasks:route] Task created', { count: created.length, created });
    return NextResponse.json({
      success: true,
      created,
    });
  } catch (error: any) {
    console.error('API_CRASH_DETAILS: [tasks:route] Create handler error', error);
    return NextResponse.json(
      { error: 'Internal Server Error', details: error?.message ?? String(error) },
      { status: 500 }
    );
  }
}

/**
 * Transient Firestore failure shape (quota / availability): gRPC codes
 * 4 DEADLINE_EXCEEDED, 8 RESOURCE_EXHAUSTED, 10 ABORTED, 14 UNAVAILABLE,
 * or the same names in the error's code/status/message text. Only this
 * shape may degrade the GET authz legs to non-Firestore evidence; every
 * other error keeps the route's existing 500-via-outer-catch semantics.
 */
function isTransientAuthzError(error: any): boolean {
  if (!error) return false;
  const code = (error as any).code;
  if (typeof code === 'number' && [4, 8, 10, 14].includes(code)) return true;
  const haystack = `${typeof code === 'string' ? code : ''} ${typeof (error as any).status === 'string' ? (error as any).status : ''} ${error?.message ?? ''}`.toUpperCase();
  return (
    haystack.includes('RESOURCE_EXHAUSTED') ||
    haystack.includes('RESOURCE-EXHAUSTED') ||
    haystack.includes('DEADLINE_EXCEEDED') ||
    haystack.includes('DEADLINE-EXCEEDED') ||
    haystack.includes('UNAVAILABLE') ||
    haystack.includes('ABORTED')
  );
}

export async function GET(request: NextRequest) {
  try {
    const db = getDb();
    if (!db) {
      return NextResponse.json({ error: 'Internal Server Error: Firestore not initialized' }, { status: 500 });
    }
    const authResult = await authenticateRequest(request);
    if ('error' in authResult) return authResult.error;
    const decoded = authResult.decoded;

    const claims: any = decoded || {};
    let canManage = !!(
      (claims.permissions && claims.permissions.manageTasks === true) ||
      claims.manageTasks === true ||
      claims.canManageTasks === true
    );

    if (!canManage) {
      // Leg A (read-bleed hardening): the roles/{uid} read goes through
      // supaGetDoc, the SAME Supa-first doc seam the identity bundle
      // uses for its roles half (src/lib/server/permissions.ts
      // loadIdentityBundle). A Supabase hit means no Firestore call at
      // all; supaGetDoc returning null (flag OFF / unavailable /
      // adapter error) means the Firestore fallback below runs exactly
      // as before. A throw from that fallback no longer aborts the
      // request on its own: Leg B may still authorize from its own
      // (cached / Supa-first) evidence.
      let role = '';
      try {
        const supaRole = await supaGetDoc('roles', claims.uid);
        if (supaRole !== null) {
          role = supaRole.exists ? String(supaRole.data?.role || '') : '';
        } else {
          // Fail-fast deadline (perf program, 2026-10-30): 8s
          // app-level deadline; a timeout lands in the Leg A catch
          // below and Leg B still decides, instead of the GET
          // hanging on the GAPIC retry budget.
          const roleSnap = await withReadDeadline(
            'tasks:leg-a-role',
            FIRESTORE_DOC_DEADLINE_MS,
            () => db.collection('roles').doc(claims.uid).get(),
          );
          role = roleSnap.exists ? String(roleSnap.data()?.role || '') : '';
        }
      } catch (legAErr) {
        console.error('[tasks:route] GET roles authz read failed; continuing to the holder permission check', legAErr);
      }
      try {
        canManage = await hasServerPermissionForUser(db, decoded.uid, 'canManageTasks');
      } catch (permErr) {
        // Leg B (read-bleed hardening, tasks-local fallback — chosen
        // over surgery inside permissions.ts, whose identity bundle is
        // shared by other routes): the bundle's users/{uid} leg is
        // always Firestore, so under quota this throws even when the
        // roles half resolved from Supabase. On a transient failure
        // ONLY, retry the decision from the role evidence already in
        // hand: the role string Leg A resolved (Supabase hit, or its
        // successful Firestore fallback), decided
        // by hasServerPermission (dynamic permission docs are
        // Supa-first inside it, and its own Firestore failures fall
        // back to the static permission config). No other caller of
        // the shared bundle is affected.
        if (isTransientAuthzError(permErr) && role) {
          console.error('[tasks:route] GET holder permission check failed transiently; retrying from the Supa roles evidence', permErr);
          try {
            canManage = await hasServerPermission(role, 'canManageTasks');
          } catch {
            // No authorization evidence could be obtained at all:
            // preserve today's semantics via the outer catch (500).
            throw permErr;
          }
        } else {
          // Genuine (non-transient) error, or transient with no role
          // evidence from any source: do not convert the error into
          // an allow or a blanket deny — the outer catch returns 500,
          // exactly as before this hardening.
          throw permErr;
        }
      }
    }

    if (!canManage) {
      return NextResponse.json({ error: 'Forbidden: insufficient privileges' }, { status: 403 });
    }

    const params = request.nextUrl.searchParams;
    const statusParam = params.get('status') || 'all';
    const assigneeIdParam = params.get('assigneeId') || '';
    const limitParam = Math.max(1, Math.min(500, Number(params.get('limit') || 100)));
    const cursorParam = params.get('cursor');

    // Supabase seam: resolve the adapter for the 'tasks' surface. Null
    // (flag OFF, adapter absent/unconfigured) means every read below stays
    // on Firestore, byte-identical to before. supaWhere mirrors the
    // Firestore equality constraints built below for the seam queries.
    const supaAdapter = await resolveTasksSupaAdapter();
    const supaWhere: SupaWhereClause[] = [];
    if (statusParam && statusParam !== 'all') {
      supaWhere.push(['status', '==', String(statusParam).toLowerCase()]);
    }

    let q: FirebaseFirestore.Query<FirebaseFirestore.DocumentData> = db.collection('tasks') as any;
    const constraints: Array<{ apply: (q: any) => any }> = [];
    if (statusParam && statusParam !== 'all') {
      constraints.push({ apply: (qq: any) => qq.where('status', '==', String(statusParam).toLowerCase()) });
    }
    // NOTE (Bug 3): the assigneeId filter is handled by the dedicated
    // union branch below (primary assigneeId OR co-assignee assigneeIds),
    // so it is intentionally not added as a query constraint here.

    constraints.forEach((c) => { q = c.apply(q); });

    // Support filtering by projectId if provided
    const projectIdParam = params.get('projectId');
    if (projectIdParam && projectIdParam !== 'all' && projectIdParam !== 'none') {
      q = q.where('projectId', '==', projectIdParam);
      supaWhere.push(['projectId', '==', projectIdParam]);
    }

    // ASSIGNEE FILTER, Bug 3 (single-doc): match the primary assignee
    // (assigneeId) OR any co-assignee (assigneeIds array). Two single-field
    // queries (automatic indexes, no composite needed) are unioned in
    // memory, with the status/project filters, sort, cursor and limit
    // applied here so pagination keeps working.
    if (assigneeIdParam) {
      // Supabase seam: when the adapter is active, both union queries run
      // through the seam — each one bounded by limitParam, and the
      // Firestore fallback below is bounded by limitParam too. A seam
      // failure falls back to Firestore.
      let primarySnap: any;
      let coSnap: any;
      let seamAssigneeServed = false;
      if (supaAdapter) {
        try {
          const [primaryDocs, coDocs] = await Promise.all([
            listTasksDocs(supaAdapter, { where: [['assigneeId', '==', assigneeIdParam]], limit: limitParam }),
            listTasksDocs(supaAdapter, { where: [['assigneeIds', 'array-contains', assigneeIdParam]], limit: limitParam }),
          ]);
          primarySnap = { docs: primaryDocs };
          coSnap = { docs: coDocs };
          seamAssigneeServed = true;
        } catch (seamErr) {
          console.error('[tasks:route] GET assignee seam read failed; falling back to Firestore', seamErr);
        }
      }
      if (!seamAssigneeServed) {
        // Bounded Firestore fallback (read-bleed hardening): both legs
        // carry limitParam, like every seam leg above. Its failure is
        // caught like the list ladder's tiers 1-2 — not fatal to the
        // request: with no source left for the assignee union, the
        // branch serves an empty page below instead of throwing into
        // the outer catch as an unbounded, uncaught read did before.
        try {
          // Fail-fast budget (perf program, 2026-10-30): the two
          // parallel legs share ONE 10s budget, so a degraded
          // Firestore fails both into the catch below (empty
          // assignee page) in seconds instead of each leg riding
          // the GAPIC retry budget in parallel.
          const assigneeBudget = createReadBudget(FIRESTORE_LIST_DEADLINE_MS);
          [primarySnap, coSnap] = await Promise.all([
            assigneeBudget.withBudget('tasks:assignee-primary', () =>
              db.collection('tasks').where('assigneeId', '==', assigneeIdParam).limit(limitParam).get(),
            ),
            assigneeBudget.withBudget('tasks:assignee-co', () =>
              db.collection('tasks').where('assigneeIds', 'array-contains', assigneeIdParam).limit(limitParam).get(),
            ),
          ]);
        } catch (assigneeFsErr) {
          console.error('[tasks:route] GET assignee Firestore fallback failed; serving an empty assignee page', assigneeFsErr);
          primarySnap = { docs: [] };
          coSnap = { docs: [] };
        }
      }
      const seenIds = new Set<string>();
      let assigneeDocs = [...primarySnap.docs, ...coSnap.docs].filter((d) => {
        if (seenIds.has(d.id)) return false;
        seenIds.add(d.id);
        return true;
      });
      const statusLower = statusParam && statusParam !== 'all' ? String(statusParam).toLowerCase() : '';
      if (statusLower) {
        assigneeDocs = assigneeDocs.filter((d) => String((d.data() as any)?.status || '').toLowerCase() === statusLower);
      }
      if (projectIdParam && projectIdParam !== 'all' && projectIdParam !== 'none') {
        assigneeDocs = assigneeDocs.filter((d) => String((d.data() as any)?.projectId || '') === projectIdParam);
      }
      const createdAtMs = (d: FirebaseFirestore.QueryDocumentSnapshot<FirebaseFirestore.DocumentData>): number => {
        const ts = (d.data() as any)?.createdAt;
        if (ts && typeof ts.toMillis === 'function') return ts.toMillis();
        if (ts && typeof ts.seconds === 'number') return ts.seconds * 1000;
        return 0;
      };
      assigneeDocs.sort((a, b) => createdAtMs(b) - createdAtMs(a));
      const assigneeCursorMs = cursorParam ? Number(cursorParam) : NaN;
      if (Number.isFinite(assigneeCursorMs) && assigneeCursorMs > 0) {
        assigneeDocs = assigneeDocs.filter((d) => createdAtMs(d) < assigneeCursorMs);
      }
      const assigneePage = assigneeDocs.slice(0, limitParam);
      const items = assigneePage.map((d) => {
        const data = d.data() as any;
        // Serialize Timestamp fields to ISO strings for client consumption
        const serializeTs = (ts: any) => {
          if (!ts) return null;
          if (typeof ts.toDate === 'function') return ts.toDate().toISOString();
          if (ts.seconds) return new Date(ts.seconds * 1000).toISOString();
          return ts;
        };
        return {
          id: d.id,
          ...data,
          deadline: serializeTs(data.deadline),
          individualDeadline: serializeTs(data.individualDeadline),
          createdAt: serializeTs(data.createdAt),
          updatedAt: serializeTs(data.updatedAt),
          completedAt: serializeTs(data.completedAt),
          releasedAt: serializeTs(data.releasedAt),
          // Submitted-at is shown in the admin review dialog; serialize it like
          // the other Timestamp fields so the raw Timestamp object is not JSON-mangled.
          submittedAt: serializeTs(data.submittedAt),
        };
      });
      const lastMs = assigneePage.length ? createdAtMs(assigneePage[assigneePage.length - 1]) : 0;
      const nextCursor = lastMs > 0 ? String(lastMs) : null;
      return NextResponse.json({ ok: true, items, nextCursor, count: items.length });
    }

    // The filters-only shape, kept for the bounded degradation ladder
    // below. Firestore queries are immutable, so this reference stays
    // the unordered filtered query after orderBy/limit are applied
    // to `q`.
    const filteredQuery = q;

    q = q.orderBy('createdAt', 'desc');
    if (cursorParam) {
      const cursorMs = Number(cursorParam);
      if (Number.isFinite(cursorMs) && cursorMs > 0) {
        const ts = admin.firestore.Timestamp.fromMillis(cursorMs);
        q = q.startAfter(ts);
      }
    }
    q = q.limit(limitParam);

    // READ-BURN C2: the old fallback answered ANY primary failure
    // (typically a missing composite index for a filter combination)
    // with db.collection('tasks').get() — an unbounded full-collection
    // census whose unfiltered contents were then shipped to the
    // client. That fallback is gone. Degradation is strictly bounded:
    //   tier 2: the same equality filters + limit, no orderBy/cursor.
    //     Equality-only shapes are servable from single-field indexes.
    //     Results are sorted by createdAt desc in memory so the
    //     response order and nextCursor semantics are unchanged.
    //   tier 3: orderBy + limit with no filters. The admin client
    //     already re-applies its status/project filters to whatever
    //     it receives, so the UI stays correct.
    // There is no code path from a failed list query to an unbounded
    // collection read.
    //
    // READ-BLEED TRAIN 2 (census 23 B3 / census 04 T1 — the P1
    // loudness doctrine for a PRIMARY surface): tasks is
    // Supabase-PRIMARY, so when the seam adapter is present but EVERY
    // seam tier fails, the list does NOT re-run on Firestore — on a
    // Supabase outage that ladder alone (default 100 / cap 500 reads
    // per request, on the busiest admin surface) can eat the entire
    // Firestore quota and convert a Supabase incident into a quota
    // incident. Total seam failure answers 503 LOUD instead. The
    // Firestore ladder below now runs ONLY when the seam is absent
    // (flag OFF — Firestore is the store of record there), and its
    // own total failure also answers the same caught 503 instead of
    // the old uncaught tier-3 throw that surfaced as a 500.
    const tasksListUnavailable = () =>
      NextResponse.json(
        { error: 'Task list is temporarily unavailable. Please retry shortly.', error_code: 'tasks_list_unavailable' },
        { status: 503 }
      );
    let snap!: FirebaseFirestore.QuerySnapshot<FirebaseFirestore.DocumentData> | { docs: any[] };
    // Supabase seam: when the adapter is active, the SAME bounded ladder
    // serves from Supabase — tier 1 filtered+ordered+limit (+cursor),
    // tier 2 same filters + limit with in-memory sort, tier 3 orderBy +
    // limit unfiltered. Every seam query carries limitParam.
    let seamServed = false;
    if (supaAdapter) {
      try {
        const seamCreatedAtMs = (d: SeamSnapshotDoc): number => {
          const ts = (d.data() as any)?.createdAt;
          if (ts && typeof ts.toMillis === 'function') return ts.toMillis();
          if (ts && typeof ts.seconds === 'number') return ts.seconds * 1000;
          return 0;
        };
        let seamDocs: SeamSnapshotDoc[];
        try {
          const cursorMs = cursorParam ? Number(cursorParam) : NaN;
          seamDocs = await listTasksDocs(supaAdapter, {
            where: supaWhere,
            orderBy: ['createdAt', 'desc'],
            limit: limitParam,
            startAfter: Number.isFinite(cursorMs) && cursorMs > 0 ? new Date(cursorMs).toISOString() : undefined,
          });
        } catch (seamTier1Error) {
          console.error('[tasks:route] GET seam tier-1 list query failed; retrying bounded filtered query (tier 2)', seamTier1Error);
          try {
            const tier2Docs = await listTasksDocs(supaAdapter, { where: supaWhere, limit: limitParam });
            seamDocs = [...tier2Docs].sort((a, b) => seamCreatedAtMs(b) - seamCreatedAtMs(a));
          } catch (seamTier2Error) {
            console.error('[tasks:route] GET seam tier-2 list query failed; retrying bounded ordered query (tier 3)', seamTier2Error);
            seamDocs = await listTasksDocs(supaAdapter, { orderBy: ['createdAt', 'desc'], limit: limitParam });
          }
        }
        snap = { docs: seamDocs };
        seamServed = true;
      } catch (seamError) {
        console.error('[tasks:route] GET seam list failed on every bounded tier; failing loud (503) — the Firestore ladder does not run for a primary surface', seamError);
        return tasksListUnavailable();
      }
    }
    if (!seamServed) {
      // Fail-fast budget (perf program, 2026-10-30): the ladder was
      // bounded in COUNT (limit on every tier) but not in TIME —
      // each tier's .get() could ride the GAPIC retry budget
      // (60s/RPC, 600s total) in sequence. All three tiers now share
      // ONE 15s budget: a hung tier consumes it, the remaining tiers
      // are refused WITHOUT issuing further reads, and the ladder
      // settles into the same loud 503 below.
      const ladderBudget = createReadBudget(TASKS_LIST_LADDER_BUDGET_MS);
      try {
        snap = await ladderBudget.withBudget('tasks:list-tier1', () => q.get());
      } catch (primaryError) {
        console.error('[tasks:route] GET primary list query failed; retrying bounded filtered query (tier 2)', primaryError);
        try {
          const tier2Snap = await ladderBudget.withBudget('tasks:list-tier2', () =>
            filteredQuery.limit(limitParam).get(),
          );
          const createdAtMs = (d: FirebaseFirestore.QueryDocumentSnapshot<FirebaseFirestore.DocumentData>): number => {
            const ts = (d.data() as any)?.createdAt;
            if (ts && typeof ts.toMillis === 'function') return ts.toMillis();
            if (ts && typeof ts.seconds === 'number') return ts.seconds * 1000;
            return 0;
          };
          const sortedDocs = [...tier2Snap.docs].sort((a, b) => createdAtMs(b) - createdAtMs(a));
          snap = { docs: sortedDocs } as FirebaseFirestore.QuerySnapshot<FirebaseFirestore.DocumentData>;
        } catch (tier2Error) {
          console.error('[tasks:route] GET tier-2 list query failed; retrying bounded ordered query (tier 3)', tier2Error);
          try {
            snap = await ladderBudget.withBudget('tasks:list-tier3', () =>
              (db.collection('tasks') as any).orderBy('createdAt', 'desc').limit(limitParam).get(),
            );
          } catch (tier3Error) {
            console.error('[tasks:route] GET list ladder failed on every bounded tier; failing loud (503)', tier3Error);
            return tasksListUnavailable();
          }
        }
      }
    }
    const items = snap.docs.map((d) => {
      const data = d.data() as any;
      // Serialize Timestamp fields to ISO strings for client consumption
      const serializeTs = (ts: any) => {
        if (!ts) return null;
        if (typeof ts.toDate === 'function') return ts.toDate().toISOString();
        if (ts.seconds) return new Date(ts.seconds * 1000).toISOString();
        return ts;
      };
      return {
        id: d.id,
        ...data,
        deadline: serializeTs(data.deadline),
        individualDeadline: serializeTs(data.individualDeadline),
        createdAt: serializeTs(data.createdAt),
        updatedAt: serializeTs(data.updatedAt),
        completedAt: serializeTs(data.completedAt),
        releasedAt: serializeTs(data.releasedAt),
        // Submitted-at is shown in the admin review dialog; serialize it like
        // the other Timestamp fields so the raw Timestamp object is not JSON-mangled.
        submittedAt: serializeTs(data.submittedAt),
      };
    });
    const last = snap.docs[snap.docs.length - 1];
    const lastCreated = last ? (last.get('createdAt') as FirebaseFirestore.Timestamp | undefined) : undefined;
    const nextCursor = lastCreated && typeof lastCreated.toMillis === 'function' ? String(lastCreated.toMillis()) : null;

    return NextResponse.json({ ok: true, items, nextCursor, count: items.length });
  } catch (error: any) {
    return NextResponse.json({ error: 'Internal Server Error', details: error?.message ?? String(error) }, { status: 500 });
  }
}

/**
 * Optional DELETE handler to support task deletion with authentication.
 * This aligns with the security requirements and mirrors token validation hardening.
 */
export async function DELETE(request: NextRequest) {
  try {
    const db = getDb();
    if (!db) {
      console.error('[tasks:route] Delete handler blocked: Firestore not available');
      return NextResponse.json({ error: 'Internal Server Error: Firestore not initialized' }, { status: 500 });
    }
    const authResult = await authenticateRequest(request);
    if ('error' in authResult) return authResult.error;
    const decoded = authResult.decoded;
    const { taskId } = await request.json();
    console.debug('[tasks:route] DELETE body received', { taskId });
    if (!taskId || typeof taskId !== 'string') {
      return NextResponse.json({ error: 'Invalid request: taskId is required' }, { status: 400 });
    }
    const taskRef = db.collection('tasks').doc(taskId);
    const snap = await taskRef.get();
    if (!snap.exists) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }
    const data = snap.data();

    // SECURITY: Only task managers or the original assigner may delete tasks.
    const deleterUid: string = decoded.uid;
    let canDelete = await hasServerPermissionForUser(db, deleterUid, 'canManageTasks');
    if (!canDelete && (data as any)?.assignerId === deleterUid) {
      canDelete = true; // original assigner may delete their own task
    }
    if (!canDelete) {
      return NextResponse.json({ error: 'Forbidden: you do not have permission to delete this task' }, { status: 403 });
    }

    // CHAPTER SCOPING: chapter-scoped deleters may only delete tasks within their chapter.
    if (data?.assigneeId) {
      const deleteChapterCheck = await assertChapterAccess(db, deleterUid, String(data.assigneeId));
      if (!deleteChapterCheck.allowed) {
        return NextResponse.json({ error: 'Forbidden: cannot delete tasks outside your chapter' }, { status: 403 });
      }
    }

    // Supabase seam: delete with primacy. Primacy OFF: Firestore delete
    // first, then the mirror delete (no-op when the flag is OFF) —
    // exactly the pre-cutover flow. Primacy ON: the adapter delete
    // commits first and throws on failure (Firestore untouched, the
    // request reports the failure); the Firestore delete then runs as
    // the best-effort post-commit mirror inside the seam helper.
    await deleteTaskDocWithPrimacy(taskId, async () => { await taskRef.delete(); });

    // UNION GATE (workflows surface): a deleted workflow step must
    // stop resolving in the mirror the workflow readers consult. The
    // seam helper above owns the tasks-surface mirror delete; this
    // covers the workflows-gated mirror row for workflow-linked docs
    // (idempotent — a no-op when the row is already gone or the gate
    // is OFF).
    if ((data as any)?.workflowId) {
      await mirrorWorkflowTaskDeletesByIds([taskId]);
    }

    // CRM Sync: Decrement user counters
    const assigneeId = data?.assigneeId;
    if (assigneeId) {
      const userRef = db.collection('users').doc(assigneeId);
      const updates: any = {
        tasksAssignedCount: admin.firestore.FieldValue.increment(-1)
      };
      if (data?.status === 'completed') {
        updates.tasksCompletedCount = admin.firestore.FieldValue.increment(-1);
      }
      // Use Set with merge to avoid crashing if user doc doesn't exist (unlikely but safe)
      // WRITE PRIMACY (G-USER-5, U-40): RMW primary first under
      // isSupaPrimary('users'); Firestore set demoted to reverse mirror.
      if (await identityPrimaryFlagOn('users')) {
        await primaryIdentitySet('users', 'users', assigneeId, updates, { merge: true });
        try {
          await userRef.set(updates, { merge: true });
        } catch (mirrorErr) {
          console.error('[tasks] Firestore reverse mirror (delete counter) failed after Supa primary commit:', mirrorErr);
        }
      } else {
        await userRef.set(updates, { merge: true });
      }
    }

    return NextResponse.json({ ok: true, deleted: taskId, uid: decoded.uid });
  } catch (error: any) {
    console.error('API_CRASH_DETAILS: [tasks:route] Delete handler error', error);
    return NextResponse.json(
      { error: 'Internal Server Error', details: error?.message ?? String(error) },
      { status: 500 }
    );
  }
}
