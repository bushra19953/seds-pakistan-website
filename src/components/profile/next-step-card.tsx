"use client";

/**
 * Concept 1 — the next-step card (approved concept-redesign programme,
 * 2026-11-29). Pinned at the top of the member task detail, above the
 * Mission Progress bar, matching the approved mock: one card that says
 * where you are, the one next step, how long it has left, and a single
 * button that starts it. Everything else on the page stays as it was.
 *
 * Data comes from props only: the dialog hands in the opened task plus
 * the workflow's steps (loaded through the existing shared
 * loadWorkflowContext entry point). No new API calls live here.
 */

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { CheckCircle2, Clock, Play, ArrowRight } from 'lucide-react';
import { format } from 'date-fns';
import {
    pickNextStep,
    parseStepDate,
    humanizeTimeLeft,
    type NextStepPick,
} from './next-step';

interface NextStepCardProps {
    /** Title of the task currently open (the next step for a standalone task). */
    taskTitle: string;
    /** Opened task's effective deadline: individualDeadline ?? deadline. */
    taskDeadline?: any;
    /** Workflow steps, or null/empty for a standalone task. */
    steps?: any[] | null;
    viewerUid: string;
    currentTaskId: string;
    /** Status-based progress for a standalone task (the dialog's own %). */
    standalonePercent: number;
    /** Start the opened task: jump to its Mission Report (submit) tab. */
    onStart: () => void;
    /** The next step is a sibling task: close so the member can open it. */
    onGoToStep: () => void;
}

function TimeChip({ deadlineValue, now }: { deadlineValue: any; now: Date }) {
    const deadline = parseStepDate(deadlineValue);
    const left = humanizeTimeLeft(deadline, now);
    if (!deadline || !left) return null;
    return (
        <span
            className={`inline-flex items-center gap-1.5 text-xs font-bold ${
                left.overdue ? 'text-red-400' : left.dueSoon ? 'text-amber-400' : 'text-muted-foreground'
            }`}
        >
            <Clock className="h-3.5 w-3.5 shrink-0" />
            {left.text}
            <span className="font-medium text-muted-foreground">
                · due {format(deadline, 'd MMM, h:mm a')}
            </span>
        </span>
    );
}

export function NextStepCard({
    taskTitle,
    taskDeadline,
    steps,
    viewerUid,
    currentTaskId,
    standalonePercent,
    onStart,
    onGoToStep,
}: NextStepCardProps) {
    // Keep the time-left honest while the dialog sits open.
    const [now, setNow] = useState(() => new Date());
    useEffect(() => {
        const t = setInterval(() => setNow(new Date()), 30000);
        return () => clearInterval(t);
    }, []);

    const hasSteps = Array.isArray(steps) && steps.length > 0;
    const pick: NextStepPick | null = hasSteps ? pickNextStep(steps!, viewerUid, currentTaskId) : null;

    // --- Workflow, every step done -------------------------------------
    if (pick?.allComplete) {
        return (
            <div className="mt-5 rounded-2xl border border-emerald-500/40 bg-emerald-500/[0.06] p-4 sm:p-5">
                <p className="text-[10px] font-black uppercase tracking-widest text-emerald-400">
                    Step {pick.total} of {pick.total} · 100% complete
                </p>
                <p className="mt-1.5 flex items-center gap-2 text-base sm:text-lg font-black text-foreground">
                    <CheckCircle2 className="h-5 w-5 text-emerald-400 shrink-0" />
                    All steps complete. Nothing left to start.
                </p>
            </div>
        );
    }

    // --- Workflow, waiting on someone else ------------------------------
    if (pick && !pick.step && pick.waitingOn) {
        const holder = pick.waitingOn.assigneeName || 'a teammate';
        return (
            <div className="mt-5 rounded-2xl border border-slate-700 bg-card/60 p-4 sm:p-5">
                <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
                    Step {pick.stepNumber} of {pick.total} · {pick.percent}% complete
                </p>
                <p className="mt-1.5 text-base sm:text-lg font-black text-foreground leading-snug">
                    Waiting on {holder}: {pick.waitingOn.title}
                </p>
                <div className="mt-2">
                    <TimeChip deadlineValue={pick.waitingOn.individualDeadline ?? pick.waitingOn.deadline} now={now} />
                </div>
                <p className="mt-2 text-xs text-muted-foreground">
                    Your steps in this mission are done. There is nothing for you to start right now.
                </p>
            </div>
        );
    }

    // --- The viewer has a next step (workflow step or the task itself) --
    const isWorkflowStep = !!pick?.step;
    const stepTitle = isWorkflowStep ? pick!.step.title : taskTitle;
    const stepDeadline = isWorkflowStep
        ? (pick!.step.individualDeadline ?? pick!.step.deadline)
        : taskDeadline;
    const stateLine = isWorkflowStep
        ? `Step ${pick!.stepNumber} of ${pick!.total} · ${pick!.percent}% complete`
        : `${standalonePercent}% complete`;
    const startsHere = !isWorkflowStep || pick!.isOwnTask;

    return (
        <div className="mt-5 rounded-2xl border border-amber-500/40 bg-amber-500/[0.06] p-4 sm:p-5">
            <p className="text-[10px] font-black uppercase tracking-widest text-amber-400">
                {stateLine}
            </p>
            <p className="mt-1.5 text-base sm:text-xl font-black text-foreground leading-snug">
                Your next step: {stepTitle}
            </p>
            <div className="mt-2">
                <TimeChip deadlineValue={stepDeadline} now={now} />
            </div>
            <Button
                onClick={startsHere ? onStart : onGoToStep}
                className="mt-4 w-full sm:w-auto h-12 px-6 bg-amber-500 text-black hover:bg-amber-400 font-black uppercase tracking-widest text-sm"
            >
                {startsHere ? (
                    <>
                        <Play className="h-4 w-4 mr-2" />
                        {isWorkflowStep ? `Start step ${pick!.stepNumber}` : 'Start this task'}
                    </>
                ) : (
                    <>
                        <ArrowRight className="h-4 w-4 mr-2" />
                        Go to step {pick!.stepNumber}
                    </>
                )}
            </Button>
        </div>
    );
}
