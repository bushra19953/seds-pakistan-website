/**
 * Concept 1 (next-step card) — pure decision logic.
 *
 * Given the steps of a workflow (the same step shape GET
 * /api/workflows?workflowId= returns: id, title, status, sequenceIndex,
 * assigneeId / assigneeIds, individualDeadline, deadline), work out the
 * ONE next action for the person viewing a task:
 *
 *  - the earliest incomplete step that belongs to the viewer, or
 *  - if the viewer has nothing left, the step the mission is waiting on.
 *
 * No fetching, no rendering — the card component consumes this, and the
 * unit tests pin it.
 */

export interface NextStepPick {
    /** The viewer's own next step, when they still owe one. */
    step: any | null;
    /** True when `step` is the task currently open in the dialog. */
    isOwnTask: boolean;
    /** When the viewer owes nothing: the incomplete step blocking the mission. */
    waitingOn: any | null;
    /** 1-based position in the sequence of `step` (or of `waitingOn`). */
    stepNumber: number;
    total: number;
    completedCount: number;
    /** completedCount / total as a whole percentage. */
    percent: number;
    allComplete: boolean;
}

const COMPLETE_STATUSES = new Set(['completed', 'approved']);

export function isStepComplete(step: any): boolean {
    return !!step && COMPLETE_STATUSES.has(String(step.status || '').toLowerCase());
}

function stepAssigneeIds(step: any): string[] {
    if (Array.isArray(step?.assigneeIds) && step.assigneeIds.length) {
        return step.assigneeIds.map(String);
    }
    return step?.assigneeId ? [String(step.assigneeId)] : [];
}

export function sortSteps(steps: any[]): any[] {
    return [...steps].sort((a, b) => {
        const ai = typeof a?.sequenceIndex === 'number' ? a.sequenceIndex : Number.MAX_SAFE_INTEGER;
        const bi = typeof b?.sequenceIndex === 'number' ? b.sequenceIndex : Number.MAX_SAFE_INTEGER;
        return ai - bi;
    });
}

export function pickNextStep(steps: any[], viewerUid: string, currentTaskId: string): NextStepPick {
    const sorted = sortSteps(Array.isArray(steps) ? steps : []);
    const total = sorted.length;
    const completedCount = sorted.filter(isStepComplete).length;
    const percent = total > 0 ? Math.round((completedCount / total) * 100) : 0;
    const incomplete = sorted.filter((s) => !isStepComplete(s));

    if (total === 0 || incomplete.length === 0) {
        return {
            step: null,
            isOwnTask: false,
            waitingOn: null,
            stepNumber: 0,
            total,
            completedCount,
            percent,
            allComplete: total > 0,
        };
    }

    const mine = viewerUid
        ? incomplete.filter((s) => stepAssigneeIds(s).includes(String(viewerUid)))
        : [];

    if (mine.length > 0) {
        const step = mine[0];
        return {
            step,
            isOwnTask: !!currentTaskId && String(step.id) === String(currentTaskId),
            waitingOn: null,
            stepNumber: sorted.indexOf(step) + 1,
            total,
            completedCount,
            percent,
            allComplete: false,
        };
    }

    const waitingOn = incomplete.find((s) => s?.isCurrentStep) || incomplete[0];
    return {
        step: null,
        isOwnTask: false,
        waitingOn,
        stepNumber: sorted.indexOf(waitingOn) + 1,
        total,
        completedCount,
        percent,
        allComplete: false,
    };
}

/** Tolerant date parse: ISO strings, Dates, epoch ms, Firestore shapes. */
export function parseStepDate(value: any): Date | null {
    if (!value) return null;
    try {
        if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
        if (typeof value === 'string' || typeof value === 'number') {
            const parsed = new Date(value);
            return isNaN(parsed.getTime()) ? null : parsed;
        }
        if (typeof value.toDate === 'function') {
            const parsed = value.toDate();
            return parsed instanceof Date && !isNaN(parsed.getTime()) ? parsed : null;
        }
        if (typeof value === 'object') {
            if (typeof value.seconds === 'number') return new Date(value.seconds * 1000);
            if (typeof value._seconds === 'number') return new Date(value._seconds * 1000);
        }
        const parsed = new Date(value);
        return isNaN(parsed.getTime()) ? null : parsed;
    } catch {
        return null;
    }
}

export interface TimeLeft {
    /** "2h 15m left" / "overdue by 2h 15m" / "3d 4h left" */
    text: string;
    overdue: boolean;
    /** Under an hour remains and the step is not yet overdue. */
    dueSoon: boolean;
}

function durationCore(absMinutes: number): string {
    if (absMinutes < 60) return `${absMinutes}m`;
    if (absMinutes < 60 * 24) {
        const h = Math.floor(absMinutes / 60);
        const m = absMinutes % 60;
        return m > 0 ? `${h}h ${m}m` : `${h}h`;
    }
    const d = Math.floor(absMinutes / (60 * 24));
    const h = Math.floor((absMinutes % (60 * 24)) / 60);
    return h > 0 ? `${d}d ${h}h` : `${d}d`;
}

/** Humanise the time between `now` and `deadline`. Null when no deadline. */
export function humanizeTimeLeft(deadline: Date | null, now: Date): TimeLeft | null {
    if (!deadline || isNaN(deadline.getTime())) return null;
    const diffMs = deadline.getTime() - now.getTime();
    const overdue = diffMs < 0;
    const absMinutes = Math.floor(Math.abs(diffMs) / 60000);
    const core = durationCore(absMinutes);
    return {
        text: overdue ? `overdue by ${core}` : `${core} left`,
        overdue,
        dueSoon: !overdue && absMinutes < 60,
    };
}
