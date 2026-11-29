/**
 * Concept 1 — next-step decision logic.
 *
 * Pins the two pure pieces the card depends on: which step is the
 * viewer's next action, and how the time left to its deadline reads.
 */
import { pickNextStep, humanizeTimeLeft, parseStepDate } from '../next-step';

const NOW = new Date('2026-11-29T13:00:00.000Z'); // 18:00 PKT

function step(partial: Record<string, any>) {
    return {
        id: partial.id,
        title: partial.title || `Step ${partial.id}`,
        status: 'pending',
        sequenceIndex: 0,
        assigneeId: 'someone',
        ...partial,
    };
}

describe('pickNextStep', () => {
    it('picks the viewer\'s earliest incomplete step, in sequence order', () => {
        const steps = [
            step({ id: 's3', sequenceIndex: 2, assigneeId: 'me', status: 'pending' }),
            step({ id: 's1', sequenceIndex: 0, assigneeId: 'other', status: 'completed' }),
            step({ id: 's2', sequenceIndex: 1, assigneeId: 'me', status: 'in-progress' }),
        ];
        const pick = pickNextStep(steps, 'me', 's2');
        expect(pick.step?.id).toBe('s2');
        expect(pick.isOwnTask).toBe(true);
        expect(pick.stepNumber).toBe(2);
        expect(pick.total).toBe(3);
        expect(pick.completedCount).toBe(1);
        expect(pick.percent).toBe(33);
        expect(pick.allComplete).toBe(false);
    });

    it('points at a sibling step when the viewer\'s next step is not the open task', () => {
        const steps = [
            step({ id: 's1', sequenceIndex: 0, assigneeId: 'me', status: 'pending' }),
            step({ id: 's2', sequenceIndex: 1, assigneeId: 'me', status: 'pending' }),
        ];
        const pick = pickNextStep(steps, 'me', 's2');
        expect(pick.step?.id).toBe('s1');
        expect(pick.isOwnTask).toBe(false);
        expect(pick.stepNumber).toBe(1);
    });

    it('matches the viewer through a co-assignee list', () => {
        const steps = [
            step({ id: 's1', sequenceIndex: 0, assigneeId: 'lead', assigneeIds: ['lead', 'me'] }),
        ];
        const pick = pickNextStep(steps, 'me', 's1');
        expect(pick.step?.id).toBe('s1');
    });

    it('skips completed and approved steps', () => {
        const steps = [
            step({ id: 's1', sequenceIndex: 0, assigneeId: 'me', status: 'approved' }),
            step({ id: 's2', sequenceIndex: 1, assigneeId: 'me', status: 'changes-requested' }),
        ];
        const pick = pickNextStep(steps, 'me', 's2');
        expect(pick.step?.id).toBe('s2');
        expect(pick.completedCount).toBe(1);
    });

    it('reports the step the mission is waiting on when the viewer owes nothing', () => {
        const steps = [
            step({ id: 's1', sequenceIndex: 0, assigneeId: 'me', status: 'completed' }),
            step({ id: 's2', sequenceIndex: 1, assigneeId: 'other', status: 'in-progress', isCurrentStep: true }),
            step({ id: 's3', sequenceIndex: 2, assigneeId: 'other', status: 'pending' }),
        ];
        const pick = pickNextStep(steps, 'me', 's1');
        expect(pick.step).toBeNull();
        expect(pick.waitingOn?.id).toBe('s2');
        expect(pick.stepNumber).toBe(2);
        expect(pick.percent).toBe(33);
    });

    it('reports all-complete when every step is done', () => {
        const steps = [
            step({ id: 's1', sequenceIndex: 0, status: 'completed' }),
            step({ id: 's2', sequenceIndex: 1, status: 'approved' }),
        ];
        const pick = pickNextStep(steps, 'me', 's1');
        expect(pick.allComplete).toBe(true);
        expect(pick.percent).toBe(100);
        expect(pick.step).toBeNull();
    });

    it('handles an empty step list', () => {
        const pick = pickNextStep([], 'me', 'x');
        expect(pick.total).toBe(0);
        expect(pick.allComplete).toBe(false);
        expect(pick.step).toBeNull();
    });
});

describe('humanizeTimeLeft', () => {
    it('reads hours and minutes', () => {
        const deadline = new Date(NOW.getTime() + (2 * 60 + 15) * 60000);
        expect(humanizeTimeLeft(deadline, NOW)).toEqual({
            text: '2h 15m left',
            overdue: false,
            dueSoon: false,
        });
    });

    it('reads whole hours without a trailing 0m', () => {
        const deadline = new Date(NOW.getTime() + 3 * 3600000);
        expect(humanizeTimeLeft(deadline, NOW)?.text).toBe('3h left');
    });

    it('reads minutes under an hour and flags due soon', () => {
        const deadline = new Date(NOW.getTime() + 42 * 60000);
        const left = humanizeTimeLeft(deadline, NOW);
        expect(left?.text).toBe('42m left');
        expect(left?.dueSoon).toBe(true);
    });

    it('reads days for long horizons', () => {
        const deadline = new Date(NOW.getTime() + (3 * 24 * 60 + 4 * 60) * 60000);
        expect(humanizeTimeLeft(deadline, NOW)?.text).toBe('3d 4h left');
    });

    it('reads overdue in the past tense', () => {
        const deadline = new Date(NOW.getTime() - (1 * 60 + 5) * 60000);
        const left = humanizeTimeLeft(deadline, NOW);
        expect(left?.text).toBe('overdue by 1h 5m');
        expect(left?.overdue).toBe(true);
        expect(left?.dueSoon).toBe(false);
    });

    it('returns null without a deadline', () => {
        expect(humanizeTimeLeft(null, NOW)).toBeNull();
    });
});

describe('parseStepDate', () => {
    it('parses ISO strings and Firestore second shapes', () => {
        expect(parseStepDate('2026-11-29T18:00:00+05:00')?.toISOString()).toBe('2026-11-29T13:00:00.000Z');
        expect(parseStepDate({ seconds: 1795950000 })?.getTime()).toBe(1795950000000);
        expect(parseStepDate({ _seconds: 1795950000 })?.getTime()).toBe(1795950000000);
    });

    it('returns null for junk', () => {
        expect(parseStepDate(null)).toBeNull();
        expect(parseStepDate('not a date')).toBeNull();
        expect(parseStepDate({})).toBeNull();
    });
});
