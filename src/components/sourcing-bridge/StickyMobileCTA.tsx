import React from 'react';
import { ArrowRight } from 'lucide-react';
import { SOURCING_PRIMARY_CTA } from './cta';

// Mobile-only sticky action bar: on a phone the form is a long scroll
// away, so the primary action stays on screen. Same words as every other
// primary CTA on the page. Rendered at the end of the page with a spacer
// so it never covers the footer content.
export default function StickyMobileCTA() {
  return (
    <>
      <div aria-hidden="true" className="h-20 md:hidden" />
      <div className="fixed bottom-0 inset-x-0 z-40 md:hidden border-t border-primary/30 bg-background/95 backdrop-blur-md px-4 py-3">
        <a
          href="#intake-form"
          className="flex items-center justify-center gap-2 w-full px-4 py-3 rounded-lg bg-primary text-primary-foreground font-accent font-bold tracking-wider uppercase text-sm shadow-lg shadow-primary/25"
        >
          {SOURCING_PRIMARY_CTA}
          <ArrowRight className="w-4 h-4" />
        </a>
        <p className="mt-1.5 text-center text-xs font-body text-muted-foreground">
          NDA before you upload · Nothing is manufactured without your approval
        </p>
      </div>
    </>
  );
}
