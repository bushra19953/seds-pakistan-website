import React from 'react';
import { ShieldCheck, CircleDashed, ArrowRight } from 'lucide-react';
import { SOURCING_PRIMARY_CTA } from './cta';

// Compact repeat of the Verified Facilities register, placed directly
// above the RFQ form so the proof sits next to the ask. Every fact here
// is copied from the full register further up the page; the register
// itself stays the detailed source, including the honesty note about
// facilities still in verification.
const FACILITIES = [
  {
    name: 'Shanghai Chijiang Precision Machinery',
    detail: '5-Axis CNC · Verified Sep 2026 · 6 of 6 checks passed',
    verified: true,
  },
  {
    name: 'Guanghu Investment Casting',
    detail: 'Investment Casting · Verified Sep 2026 · 6 of 6 checks passed',
    verified: true,
  },
  {
    name: 'Shanghai Titanium Memory Tech (TiyiTech)',
    detail: 'SMA Actuators · In Verification · 4 of 6 checks passed',
    verified: false,
  },
] as const;

export default function CompactProofStrip() {
  return (
    <section
      aria-label="The verified facilities behind your quote"
      className="pt-14 md:pt-20 pb-4 bg-background"
    >
      <div className="container mx-auto px-4 md:px-6 max-w-6xl">
        <div className="rounded-2xl border border-accent/20 bg-card/80 backdrop-blur-md p-6 sm:p-8 shadow-xl shadow-accent/5">
          <div className="flex flex-col lg:flex-row lg:items-center gap-6">
            <div className="flex-1">
              <h2 className="text-xl sm:text-2xl font-headline tracking-wide text-foreground uppercase mb-4">
                The facilities behind your quote
              </h2>
              <ul className="space-y-2.5">
                {FACILITIES.map((f) => (
                  <li key={f.name} className="flex items-start gap-2.5 text-sm font-body">
                    {f.verified ? (
                      <ShieldCheck className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" />
                    ) : (
                      <CircleDashed className="w-4 h-4 text-amber-400/80 flex-shrink-0 mt-0.5" />
                    )}
                    <span>
                      <span className="text-foreground font-semibold">{f.name}</span>
                      <span className="text-muted-foreground"> · {f.detail}</span>
                    </span>
                  </li>
                ))}
              </ul>
              <a
                href="#verified-facilities"
                className="inline-block mt-4 text-xs font-accent uppercase tracking-wider font-bold text-primary-text hover:text-primary transition-colors"
              >
                See the full verification register
              </a>
            </div>
            <div className="lg:text-right flex-shrink-0">
              <a
                href="#intake-form"
                className="inline-flex items-center justify-center gap-2 px-6 py-3.5 rounded-lg bg-primary text-primary-foreground font-accent font-bold tracking-wider uppercase text-sm shadow-lg shadow-primary/25 hover:bg-primary/90 transition-all"
              >
                {SOURCING_PRIMARY_CTA}
                <ArrowRight className="w-4 h-4" />
              </a>
              <p className="mt-3 text-xs font-body text-muted-foreground">
                This is who manufactures your part. The form below starts with them.
              </p>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
