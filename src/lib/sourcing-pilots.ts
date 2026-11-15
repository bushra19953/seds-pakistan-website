// The single source of truth for the Sourcing Bridge pilot packages.
//
// PilotPackagesSection (the sales section) and UnifiedRFQForm (the one-click
// pilot picker) both render from this list. They used to keep hand-copied
// copies that drifted apart (the section sold "Static Test Stand Plates &
// Foam" while the form offered "SLM Titanium Brackets & Nozzles"); driving
// both from one list makes that class of drift impossible.
//
// Prices are not stored per package: every pilot sits in the same
// $200-$500 band, stated by the section copy and the form panel header.
//
// `category` values must match MANUFACTURING_CATEGORIES in
// src/app/api/sourcing/rfq/route.ts exactly — the server rejects any
// category not on its list.

export interface SourcingPilot {
  /** Display name; identical in the section and the form picker. */
  title: string;
  /** One-line description; identical in the section and the form picker. */
  desc: string;
  /** Server manufacturing category this pilot prefills in the form. */
  category: string;
  /** Material spec prefilled in the form. */
  material: string;
  /** Quantity prefilled in the form. */
  quantity: string;
  /** Two short proof points shown under the section card. */
  meta: [string, string];
}

export const SOURCING_PILOTS: SourcingPilot[] = [
  {
    title: '5-Axis CNC Motor Mounts & Brackets',
    desc: 'Al 7075-T651 billet machining, lightweight pocketing, hard anodized Type III finish.',
    category: '5-Axis High-Speed CNC Machining',
    material: 'Al 7075-T651 (Hard Anodized Type III)',
    quantity: '2 prototypes + 15 flight units',
    meta: ['48h DFM', '7-Day Express Ship'],
  },
  {
    title: 'Avionics Flight Computer Prototypes',
    desc: 'Turnkey 4-to-8 layer SMT PCBA with full BGA X-Ray inspection, available through the sourcing network on request.',
    category: 'Multilayer SMT PCBA & Avionics',
    material: 'FR4 High-Tg / ENIG Gold Finish',
    quantity: '5 turnkey prototypes',
    meta: ['Turnkey PCBA', 'X-Ray Inspection'],
  },
  {
    title: 'Static Test Stand Plates & Foam',
    desc: 'Static test stand thrust plates and custom CNC-cut protective case foam.',
    category: 'Precision Molds & Aerospace Composites',
    material: 'Thrust plates / CNC-cut case foam inserts',
    quantity: '1 pilot set',
    meta: ['Heavy GSE', 'Field Transport Ready'],
  },
];
