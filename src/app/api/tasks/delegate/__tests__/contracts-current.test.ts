/**
 * @jest-environment node
 *
 * BEHAVIOR CONTRACTS — tasks cluster, group 4 surface:
 * POST+PATCH /api/tasks/delegate, recorded from the CURRENT Firestore
 * implementation at feat/integration-wave3 @ 4d5a1e16, ahead of
 * feat/supa-tasks-4 (seam: src/lib/supa/seam-tasks-delegate.ts,
 * useSupa('tasks'), default OFF, Firestore fallback).
 *
 * FD-01 — FIXED 2026-11-29 (founder order, branch
 * fix/blog-seo-2026-11-28). This file previously pinned the defect
 * loudly; the contracts below are the deliberate re-pin for the fix:
 *   - The route read the caller id as `(auth.user as any).uid`, but
 *     verifyAuthentication returns an AuthContext whose user object
 *     carries `userId` (and a nested decoded token at `user.user.uid`)
 *     — there is NO top-level `uid`, so callerUid was ALWAYS
 *     undefined and every POST 403'd, even for the real assignee.
 *   - The route now reads `auth.user.userId` in POST and PATCH.
 *   - POST: a non-assignee still ends at
 *     403 { error: 'Only the task assignee can delegate' }; the real
 *     assignee passes the gate and reaches the points check.
 *   - PATCH (TS-P01, still pinned): nothing anywhere writes a
 *     `delegation` field on task docs, so every PATCH for a real task
 *     still ends at 400 { error: 'No pending delegation' }. For a
 *     stored pending delegation, the delegatedTo check now compares
 *     against the real caller id: addressed to the caller, accept
 *     succeeds; addressed to anyone else, 403 { error: 'Forbidden' }.
 * If the Supabase seam changes flag-ON behavior for any response
 * below, that is a migration GAP, never a silent improvement.
 *
 * Contract inventory:
 *   C-DLG-01  POST unauthenticated -> 401 { error:'Unauthorized' }.
 *   C-DLG-02  POST without taskId -> 400 { error:'taskId is required' };
 *             without a non-empty workflowSteps array -> 400
 *             { error:'workflowSteps are required for orchestration' }.
 *             Both fire BEFORE any task read.
 *   C-DLG-03  POST unknown task -> 404 { error:'Task not found' }.
 *   C-DLG-04  POST existing task by a NON-assignee -> 403
 *             { error:'Only the task assignee can delegate' }. No
 *             batch is committed; no sub-task is written.
 *   C-DLG-04b Ordering: for a non-assignee the 403 gate fires before
 *             the points check; the real assignee passes the gate, so
 *             a points mismatch -> 400 point-mismatch body.
 *   C-DLG-05  PATCH unauthenticated -> 401; PATCH with a bad action ->
 *             400 { error:'taskId and action (accept/reject)
 *             required' }; PATCH unknown task -> 404.
 *   C-DLG-06  PATCH existing task with action accept AND reject ->
 *             400 { error:'No pending delegation' } — TS-P01. No
 *             update is written.
 *   C-DLG-06c Stored PENDING delegation: addressed to the caller ->
 *             accept succeeds and writes delegation.status; addressed
 *             to another user -> 403 { error: 'Forbidden' }, no write.
 *   C-DLG-07  The ONLY data read either handler performs on its
 *             reachable path is tasks/{taskId} doc get. The seam
 *             contract for feat/supa-tasks-4: exactly that read may be
 *             served by the adapter; identity, ordering and every
 *             response above stay byte-identical under flag ON, flag
 *             OFF, and adapter error (Firestore fallback).
 */

const CALLER = 'caller-1';

let mockAuth: any = null;
let taskData: any = null;
let taskExists = true;
const batchCommits = { n: 0 };
const docUpdates: any[] = [];
const reads: string[] = [];

const mockDb = {
  collection: (name: string) => {
    if (name !== 'tasks') throw new Error(`unexpected collection: ${name}`);
    return {
      doc: (id: string) => ({
        id,
        get: async () => { reads.push(id); return { exists: taskExists, data: () => taskData }; },
        update: async (data: any) => { docUpdates.push(data); },
        collection: () => ({ doc: () => ({}) }),
      }),
    };
  },
  batch: () => ({
    set: () => undefined,
    update: () => undefined,
    commit: async () => { batchCommits.n++; },
  }),
};

jest.mock('next/server', () => {
  class MockNextResponse {
    status: number; private payload: any;
    constructor(payload: any, init?: { status?: number }) { this.payload = payload; this.status = init?.status ?? 200; }
    static json(payload: any, init?: { status?: number }) { return new MockNextResponse(payload, init); }
    async json() { return this.payload; }
  }
  return { NextRequest: class {}, NextResponse: MockNextResponse };
});

jest.mock('@/lib/server/firebase-admin', () => ({
  admin: {
    firestore: {
      FieldValue: {
        serverTimestamp: () => ({ __fv: 'serverTimestamp' }),
        increment: (n: number) => ({ __fv: 'increment', n }),
      },
      FieldPath: { documentId: () => ({ __docid: true }) },
    },
  },
  getDb: () => mockDb,
  ensureAdminInitialized: () => true,
}));

jest.mock('@/lib/auth-middleware', () => ({
  verifyAuthentication: async () => mockAuth,
}));

jest.mock('@/lib/workflow-utils', () => ({
  calculateWorkflowDeadlines: jest.fn(() => []),
}));

jest.mock('@/lib/mailer', () => ({ sendEmailNotification: jest.fn().mockResolvedValue(undefined) }));

import { POST, PATCH } from '../route';

function authedUser() {
  // The REAL AuthContext shape: userId at top level, uid ONLY nested
  // inside user.user (the decoded token). There is deliberately no
  // top-level `uid` here — the route reads `userId` (FD-01 fix).
  return {
    authenticated: true,
    user: { user: { uid: CALLER }, userId: CALLER, email: 'caller@example.com', displayName: 'Caller', emailVerified: true, role: 'member' },
  };
}

function makeRequest(body?: any): any {
  const req: any = {
    url: 'http://localhost/api/tasks/delegate',
    json: async () => body ?? {},
    headers: { get: () => null },
    cookies: { get: () => undefined },
  };
  req.clone = () => req;
  return req;
}

const validSteps = [{ title: 'Step 1', description: 'd', assigneeId: 'sub-1', points: 10 }];

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockAuth = authedUser();
  taskExists = true;
  // The caller IS the assignee by userId.
  taskData = { title: 'Parent task', assigneeId: CALLER, assigneeIds: [CALLER], points: 10, status: 'pending' };
  batchCommits.n = 0;
  docUpdates.length = 0;
  reads.length = 0;
});

afterEach(() => { jest.restoreAllMocks(); });

describe('C-DLG POST /api/tasks/delegate (FD-01 fixed)', () => {
  it('C-DLG-01: unauthenticated -> 401 exact body, no read', async () => {
    mockAuth = { authenticated: false, user: null };
    const res: any = await POST(makeRequest({ taskId: 'task-1', pointsKept: 0, workflowSteps: validSteps }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(reads).toHaveLength(0);
  });

  it('C-DLG-02: validation 400s fire before any task read', async () => {
    const noTask: any = await POST(makeRequest({ workflowSteps: validSteps }));
    expect(noTask.status).toBe(400);
    expect(await noTask.json()).toEqual({ error: 'taskId is required' });

    const noSteps: any = await POST(makeRequest({ taskId: 'task-1' }));
    expect(noSteps.status).toBe(400);
    expect(await noSteps.json()).toEqual({ error: 'workflowSteps are required for orchestration' });

    const emptySteps: any = await POST(makeRequest({ taskId: 'task-1', workflowSteps: [] }));
    expect(emptySteps.status).toBe(400);
    expect(reads).toHaveLength(0);
  });

  it('C-DLG-03: unknown task -> 404 exact body', async () => {
    taskExists = false;
    const res: any = await POST(makeRequest({ taskId: 'ghost', pointsKept: 0, workflowSteps: validSteps }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Task not found' });
    expect(reads).toEqual(['ghost']);
  });

  it('C-DLG-04: existing task, NON-assignee caller -> 403 exact body, writes nothing', async () => {
    taskData = { ...taskData, assigneeId: 'someone-else', assigneeIds: ['someone-else'] };
    const res: any = await POST(makeRequest({ taskId: 'task-1', pointsKept: 0, workflowSteps: validSteps }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Only the task assignee can delegate' });
    expect(reads).toEqual(['task-1']); // the single reachable read (C-DLG-07)
    expect(batchCommits.n).toBe(0);
  });

  it('C-DLG-04b: ordering — non-assignee 403 precedes the points 400; the real assignee reaches the points 400', async () => {
    // Non-assignee + deliberately mismatched points: the gate fires first.
    taskData = { ...taskData, assigneeId: 'someone-else', assigneeIds: ['someone-else'] };
    const denied: any = await POST(makeRequest({ taskId: 'task-1', pointsKept: 999, workflowSteps: validSteps }));
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'Only the task assignee can delegate' });

    // Real assignee + the same mismatched points: the gate passes, so
    // the points check is the one that fires (FD-01 fix evidence).
    taskData = { title: 'Parent task', assigneeId: CALLER, assigneeIds: [CALLER], points: 10, status: 'pending' };
    const passed: any = await POST(makeRequest({ taskId: 'task-1', pointsKept: 999, workflowSteps: validSteps }));
    expect(passed.status).toBe(400);
    expect(await passed.json()).toEqual({
      error: 'Point mismatch. Total: 10, Sum of steps: 10, Kept: 999',
    });
    expect(batchCommits.n).toBe(0);
  });
});

describe('C-DLG PATCH /api/tasks/delegate (TS-P01 pinned)', () => {
  it('C-DLG-05: unauthenticated -> 401; bad action -> 400; unknown task -> 404', async () => {
    mockAuth = { authenticated: false, user: null };
    const unauth: any = await PATCH(makeRequest({ taskId: 'task-1', action: 'accept' }));
    expect(unauth.status).toBe(401);
    expect(await unauth.json()).toEqual({ error: 'Unauthorized' });

    mockAuth = authedUser();
    const badAction: any = await PATCH(makeRequest({ taskId: 'task-1', action: 'maybe' }));
    expect(badAction.status).toBe(400);
    expect(await badAction.json()).toEqual({ error: 'taskId and action (accept/reject) required' });

    taskExists = false;
    const nf: any = await PATCH(makeRequest({ taskId: 'ghost', action: 'accept' }));
    expect(nf.status).toBe(404);
    expect(await nf.json()).toEqual({ error: 'Task not found' });
  });

  it('C-DLG-06 / TS-P01: accept AND reject on an existing task -> 400 No pending delegation, no write', async () => {
    for (const action of ['accept', 'reject']) {
      const res: any = await PATCH(makeRequest({ taskId: 'task-1', action }));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'No pending delegation' });
    }
    expect(docUpdates).toHaveLength(0);
    expect(reads).toEqual(['task-1', 'task-1']);
  });

  it('C-DLG-06c: a PENDING delegation addressed to the caller can now be accepted (FD-01 fixed); addressed to another user it 403s', async () => {
    // No production writer creates this doc shape (TS-P01), but the
    // response path now works for stored records: the delegatedTo
    // comparison runs against the real caller id.
    taskData = { ...taskData, delegation: { status: 'pending', delegatedTo: CALLER } };
    const ok: any = await PATCH(makeRequest({ taskId: 'task-1', action: 'accept' }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ success: true, status: 'accepted' });
    expect(docUpdates).toHaveLength(1);
    expect(docUpdates[0]).toMatchObject({ 'delegation.status': 'accepted' });

    docUpdates.length = 0;
    taskData = { ...taskData, delegation: { status: 'pending', delegatedTo: 'someone-else' } };
    const denied: any = await PATCH(makeRequest({ taskId: 'task-1', action: 'accept' }));
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'Forbidden' });
    expect(docUpdates).toHaveLength(0);
  });

  it('C-DLG-06b / TS-P01: even a task WITH a stored delegation field for the caller still 400s when status is not pending', async () => {
    taskData = { ...taskData, delegation: { status: 'accepted', delegatedTo: CALLER } };
    const res: any = await PATCH(makeRequest({ taskId: 'task-1', action: 'accept' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'No pending delegation' });
  });
});
