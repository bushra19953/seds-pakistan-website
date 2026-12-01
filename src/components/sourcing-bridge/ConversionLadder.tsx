import React from 'react';
import { ArrowRight, ClipboardCheck, FlaskConical, Factory } from 'lucide-react';

// The commitment ladder, stated on the page instead of implied by it:
// each step names its cost and effort in words before the visitor is
// asked for anything bigger. Facts are the page's own: the DFM review is
// free and returns in 48 hours, pilot packages are $200 to $500, and
// nothing is manufactured without the visitor's approval.
const STEPS = [
  {
    step: 'Step 1 · Free',
    icon: ClipboardCheck,
    title: 'Free DFM Review',
    body: 'Send your CAD or BOM. A named engineer checks manufacturability and returns a benchmark quote.',
    cost: 'Costs nothing. Back within 48 hours.',
    cta: 'Start free',
    href: '#intake-form',
  },
  {
    step: 'Step 2 · $200 to $500',
    icon: FlaskConical,
    title: 'Pilot Package',
    body: 'A small paid pilot proves the part, the finish and the inspection route before you commit to a run.',
    cost: 'One fixed package price. No open-ended billing.',
    cta: 'See pilot packages',
    href: '#pilot-packages',
  },
  {
    step: 'Step 3 · Quoted First',
    icon: Factory,
    title: 'Production',
    body: 'Your run is manufactured at a verified facility, inspected against your drawing, and shipped with the reports.',
    cost: 'Quoted before anything is made. You approve first.',
    cta: 'Get the quote',
    href: '#intake-form',
  },
] as const;

export default function ConversionLadder() {
  return (
    <section
      aria-label="How the Sourcing Bridge works, step by step"
      className="py-14 md:py-20 bg-background border-b border-border/30"
    >
      <div className="container mx-auto px-4 md:px-6 max-w-6xl">
        <div className="text-center max-w-2xl mx-auto mb-10">
          <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full border border-primary/30 bg-primary/10 text-primary-text text-xs font-accent tracking-widest uppercase mb-4">
            The Path
          </div>
          <h2 className="text-3xl sm:text-5xl font-headline tracking-wide text-foreground uppercase text-glow mb-3">
            Start Free. Commit Later.
          </h2>
          <p className="text-muted-foreground font-body text-base sm:text-lg">
            Three steps, in order. You only pay at step two, and only a fixed package
            price.
          </p>
        </div>

        <ol className="grid gap-6 md:grid-cols-3 list-none">
          {STEPS.map((s) => (
            <li
              key={s.title}
              className="rounded-2xl border border-accent/20 bg-card/80 backdrop-blur-md p-6 flex flex-col hover:border-primary/50 transition-all shadow-xl shadow-accent/5"
            >
              <div className="flex items-center justify-between mb-4">
                <span className="text-xs font-accent uppercase tracking-wider text-primary-text font-bold">
                  {s.step}
                </span>
                <span className="p-2 rounded-lg bg-primary/10 text-primary border border-primary/20">
                  <s.icon className="w-5 h-5" />
                </span>
              </div>
              <h3 className="text-2xl font-headline tracking-wide text-foreground uppercase mb-2">
                {s.title}
              </h3>
              <p className="text-sm font-body text-muted-foreground leading-relaxed mb-4">
                {s.body}
              </p>
              <p className="text-sm font-body text-foreground font-semibold mb-5">
                {s.cost}
              </p>
              <a
                href={s.href}
                className="mt-auto inline-flex items-center gap-1.5 text-xs font-accent uppercase tracking-wider font-bold text-primary-text hover:text-primary transition-colors"
              >
                {s.cta}
                <ArrowRight className="w-3.5 h-3.5" />
              </a>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
