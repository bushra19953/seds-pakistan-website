import React from 'react';
import { Rocket, Cpu, Wrench, ArrowRight, BadgeCheck, Timer, PackageCheck } from 'lucide-react';
import { SOURCING_PILOTS } from '@/lib/sourcing-pilots';

// Prominent conversion section placed immediately after the workflow.
// Lets skeptical teams start with a small prototype before committing
// to a full production run.
//
// The package names, descriptions and proof points come from
// src/lib/sourcing-pilots.ts, the same list the RFQ form's one-click picker
// uses, so the section and the form can never drift apart. Only the icons
// are local to this section, matched to the shared list by position.
const PILOT_ICONS = [Rocket, Cpu, Wrench];

export default function PilotPackagesSection() {
  const packages = SOURCING_PILOTS.map((pilot, i) => ({
    icon: PILOT_ICONS[i] ?? Rocket,
    name: pilot.title,
    description: pilot.desc,
    meta: pilot.meta as unknown as string[],
    accent: 'primary',
  }));

  const accentStyles: Record<string, { border: string; hover: string; text: string; iconBg: string }> = {
    primary: {
      border: 'border-primary/30',
      hover: 'hover:border-primary/70 hover:shadow-primary/10',
      text: 'text-primary-text',
      iconBg: 'bg-primary/10 border-primary/30 text-primary',
    },
  };

  return (
    <section id="pilot-packages" className="py-16 md:py-24 bg-background border-y-2 border-primary/25 relative overflow-hidden">
      {/* Distinct glow backdrop so this reads as a conversion moment, not another info block */}
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_60%_50%_at_50%_40%,rgba(228,126,92,0.14),transparent)]" />
      {/* Top accent line */}
      <div className="pointer-events-none absolute top-0 left-0 right-0 h-0.5 bg-gradient-to-r from-transparent via-primary/70 to-transparent" />

      <div className="container mx-auto px-4 md:px-6 max-w-6xl relative">
        {/* Header */}
        <div className="text-center max-w-3xl mx-auto mb-12">
          <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full border border-primary/40 bg-primary/10 text-primary-text text-xs font-accent tracking-widest uppercase mb-4 shadow-sm">
            <span className="w-2 h-2 rounded-full bg-primary" />
            Start Small, Benchmark Us
          </div>
          <h2 className="text-4xl sm:text-6xl font-headline tracking-wide text-foreground uppercase text-glow mb-4">
            Not ready for a full production run?
          </h2>
          <p className="text-muted-foreground font-body text-base sm:text-lg max-w-2xl mx-auto">
            Start with a <span className="text-primary-text font-semibold">$200-$500 pilot package</span> and
            benchmark our quality.
          </p>
        </div>

        {/* Package cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-10">
          {packages.map((pkg) => {
            const style = accentStyles[pkg.accent];
            return (
              <div
                key={pkg.name}
                className={`rounded-2xl border ${style.border} ${style.hover} bg-card/80 backdrop-blur-md p-6 flex flex-col justify-between transition-all shadow-xl hover:shadow-2xl group`}
              >
                <div>
                  <div className={`inline-flex p-3 rounded-xl border ${style.iconBg} mb-4 group-hover:scale-110 transition-transform`}>
                    <pkg.icon className="w-6 h-6" />
                  </div>
                  <h3 className="text-xl font-headline tracking-wide text-foreground uppercase mb-2">
                    {pkg.name}
                  </h3>
                  <p className="text-sm text-muted-foreground font-body leading-relaxed">
                    {pkg.description}
                  </p>
                </div>
                <div className="mt-4 pt-3 border-t border-border/40 flex items-center justify-between">
                  {pkg.meta.map((m) => (
                    <span key={m} className={`text-xs font-mono font-semibold ${style.text} flex items-center gap-1`}>
                      <BadgeCheck className="w-3.5 h-3.5" />
                      {m}
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
        </div>

        {/* Trust strip + CTA */}
        <div className="flex flex-col items-center gap-5 rounded-2xl border border-primary/25 bg-primary/5 px-6 py-8 text-center">
          <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-xs font-mono text-muted-foreground">
            <span className="flex items-center gap-1.5">
              <Timer className="w-4 h-4 text-primary-text" /> Zero minimum commitment
            </span>
            <span className="flex items-center gap-1.5">
              <PackageCheck className="w-4 h-4 text-primary-text" /> 48-hour DFM review included
            </span>
            <span className="flex items-center gap-1.5">
              <BadgeCheck className="w-4 h-4 text-primary-text" /> No manufacturing without your approval
            </span>
          </div>
          <a
            href="#intake-form"
            className="inline-flex items-center gap-2 px-8 py-3.5 rounded-xl bg-primary text-primary-foreground font-accent font-bold uppercase tracking-widest text-sm hover:bg-primary/90 transition-colors shadow-lg shadow-primary/25 border border-primary/40"
          >
            Get my free 48-hour DFM review
            <ArrowRight className="w-4 h-4" />
          </a>
        </div>
      </div>
    </section>
  );
}
