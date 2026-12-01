'use client';

import React, { useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { SOURCING_PRIMARY_CTA } from './cta';

// Two-field entry point for the RFQ flow. The full UnifiedRFQForm further
// down the page still collects every field before submission; this intake
// only captures the first two answers and carries them into the form
// (sessionStorage hand-off, hydrated by the form on mount), so a visitor
// starts with the two easiest answers instead of a CAD upload.
//
// CATEGORIES must stay in step with the category list in
// src/components/sourcing/unified-rfq-form.tsx: the form only accepts a
// pre-filled category that matches one of its own options.
const CATEGORIES = [
  '5-Axis High-Speed CNC Machining',
  'Multilayer SMT PCBA & Avionics',
  'SLM Metal Additive Manufacturing Inconel/Titanium',
  'Precision Molds & Aerospace Composites',
] as const;

const STORAGE_KEY = 'seds-sb-intake';


export default function HeroMiniIntake() {
  const [category, setCategory] = useState('');
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!category) {
      setError('Pick what you are manufacturing. That is the only hard question here.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError('Add a work email so the DFM review and quote can reach you.');
      return;
    }
    setError(null);
    try {
      sessionStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ category, email: email.trim() }),
      );
    } catch {
      // Storage unavailable (private mode): the form below still works,
      // the visitor just re-enters the two answers there.
    }
    document
      .getElementById('intake-form')
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="rounded-2xl border border-primary/30 bg-card/80 backdrop-blur-md p-5 sm:p-6 shadow-xl shadow-primary/10 text-left"
      aria-label="Start your free 48-hour DFM review"
    >
      <div className="grid gap-4 md:grid-cols-[1fr_1fr_auto] md:items-end">
        <div>
          <label
            htmlFor="sb-intake-category"
            className="block text-xs font-accent uppercase tracking-wider text-primary-text font-semibold mb-2"
          >
            What are you manufacturing?
          </label>
          <select
            id="sb-intake-category"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="w-full rounded-lg border border-border bg-background px-3.5 py-3 text-sm font-body text-foreground focus:outline-none focus:ring-2 focus:ring-primary/60"
          >
            <option value="">Select a category</option>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label
            htmlFor="sb-intake-email"
            className="block text-xs font-accent uppercase tracking-wider text-primary-text font-semibold mb-2"
          >
            Work email
          </label>
          <input
            id="sb-intake-email"
            type="email"
            autoComplete="email"
            placeholder="you@company.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full rounded-lg border border-border bg-background px-3.5 py-3 text-sm font-body text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-2 focus:ring-primary/60"
          />
        </div>
        <button
          type="submit"
          className="inline-flex items-center justify-center gap-2 px-6 py-3 rounded-lg bg-primary text-primary-foreground font-accent font-bold tracking-wider uppercase text-sm shadow-lg shadow-primary/25 hover:bg-primary/90 transition-all cursor-pointer whitespace-nowrap"
        >
          {SOURCING_PRIMARY_CTA}
          <ArrowRight className="w-4 h-4" />
        </button>
      </div>
      {error && (
        <p role="alert" className="mt-3 text-xs font-body text-red-300">
          {error}
        </p>
      )}
      <p className="mt-3 text-xs font-body text-muted-foreground">
        Two answers now. Your CAD, drawings and project details follow in the full form
        below, and these two answers travel with you.
      </p>
    </form>
  );
}
