/**
 * Prompt-injection hardening for the MISSION COMMAND orchestrator
 * (audit item 9, LLM01).
 *
 * Two controls, both server-side:
 *
 * 1. Registry free-text sanitisation. Team registry names, role slugs
 *    and role-definition descriptions are stored free text (an admin
 *    or a custom-role author can put anything in them) and they flow
 *    into the Gemini prompt. Before they do, every field is flattened
 *    and neutralised: control characters and line breaks are removed
 *    (no forged "SYSTEM:" lines or fake prompt sections), zero-width
 *    and bidi-override characters are stripped (no hidden text),
 *    backtick fences are collapsed (no breaking out of a fenced
 *    block), and lengths are capped. The route additionally labels
 *    the registry as DATA in the system instruction and JSON-encodes
 *    it, so what survives sanitisation is inert description text.
 *    This builds on, and does not replace, the route's existing
 *    structural defences: the registry is rebuilt server-side,
 *    model-proposed assignees are dropped unless they are in the
 *    registry, points are force-corrected, and no model output is
 *    ever written without human review.
 *
 * 2. Model selection, split by whose key pays for the call.
 *    - Server key (no caller key): the model name must be one of a
 *      fixed allowlist. A caller-supplied model and the GEMINI_MODEL
 *      env var may only choose WITHIN the set; anything else falls
 *      back to the default. (Previously any string reached
 *      getGenerativeModel on the server key.)
 *    - Caller's own key: executeWithFailover uses that key EXCLUSIVELY
 *      (no pool failover), so the caller's model choice is theirs to
 *      make — it runs on their key, their quota, their account. Any
 *      well-formed model id passes through; only the shape is
 *      sanitised (no whitespace/control characters, bounded length).
 *      This passthrough is what makes the custom-model field in the
 *      Delegate dialog real: before it existed, every custom choice
 *      was silently replaced by the default here, and when Google
 *      retired that default (gemini-2.5-flash, 2026-12-01) every
 *      Delegate call failed with a 404 naming a model the user never
 *      picked.
 */

import { DEFAULT_GEMINI_MODEL } from '@/lib/ai-models';

export const ALLOWED_ORCHESTRATOR_MODELS: readonly string[] = [
  'gemini-3.8-flash',
  'gemini-2.5-pro',
  'gemini-2.5-flash-lite',
];

export const DEFAULT_ORCHESTRATOR_MODEL = DEFAULT_GEMINI_MODEL;

// A plausible Gemini model id: dot/dash/underscore separated segments,
// optionally namespaced ("models/gemini-3.8-flash"). Anything with
// whitespace, path traversal, or other punctuation is not a model id.
const MODEL_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const MAX_MODEL_ID_LENGTH = 128;

function sanitizeCallerModelId(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001F\u007F-\u009F]/g, '').trim();
  if (!cleaned || cleaned.length > MAX_MODEL_ID_LENGTH) return '';
  return MODEL_ID_SHAPE.test(cleaned) ? cleaned : '';
}

/**
 * Resolve the orchestrator model.
 *
 * With the caller's own key (hasCallerKey): the caller's well-formed
 * model id is returned verbatim; a malformed one falls through to the
 * allowlist resolution below rather than reaching the API.
 *
 * On the server key: the caller's choice if allowlisted, else the
 * GEMINI_MODEL env choice if allowlisted, else the default. An
 * off-list value is never returned on this path.
 */
export function resolveOrchestratorModel(
  requested?: string | null,
  envModel: string | undefined = process.env.GEMINI_MODEL,
  hasCallerKey: boolean = false,
): string {
  const req = typeof requested === 'string' ? requested.trim() : '';
  if (hasCallerKey && req) {
    const own = sanitizeCallerModelId(req);
    if (own) return own;
  }
  if (req && ALLOWED_ORCHESTRATOR_MODELS.includes(req)) return req;
  const env = typeof envModel === 'string' ? envModel.trim() : '';
  if (env && ALLOWED_ORCHESTRATOR_MODELS.includes(env)) return env;
  return DEFAULT_ORCHESTRATOR_MODEL;
}

// Control chars (incl. \n, \r, \t), DEL and C1 controls; zero-width
// and bidi-override formatting chars used to hide injected text.
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;
const HIDDEN_FORMAT_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g;

/**
 * Neutralise one free-text field for prompt inclusion. Non-strings
 * become ''. The result is a single line with no fences and no
 * control characters, truncated to maxLength.
 */
export function sanitizePromptText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  let s = value.replace(HIDDEN_FORMAT_CHARS, '');
  s = s.replace(CONTROL_CHARS, ' ');
  // Collapse backtick runs so stored text cannot open/close a fence.
  s = s.replace(/`{2,}/g, '`');
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > maxLength ? s.slice(0, maxLength) : s;
}

export interface PromptSafeSubordinate {
  uid: string;
  name: string;
  role: string;
  additionalRoles: string[];
}

export interface PromptSafeRoleDef {
  role: string;
  description: string;
  title?: string;
  parentRole?: string;
  chapterId?: string;
}

/**
 * Sanitised copy of the registry structures that enter the prompt.
 * UIDs pass through the same flattening (real document IDs contain
 * no whitespace or controls, so they are unchanged) and the caller
 * keeps validating model output against the ORIGINAL registry set.
 */
export function sanitizeRegistryForPrompt(
  subordinates: readonly any[],
  roleDefinitions: readonly any[],
): { subordinates: PromptSafeSubordinate[]; roleDefinitions: PromptSafeRoleDef[] } {
  const safeSubordinates: PromptSafeSubordinate[] = subordinates.map((u) => ({
    uid: sanitizePromptText(u.uid, 128),
    name: sanitizePromptText(u.name, 120),
    role: sanitizePromptText(u.role, 120),
    additionalRoles: Array.isArray(u.additionalRoles)
      ? u.additionalRoles.map((r: unknown) => sanitizePromptText(r, 120)).filter(Boolean)
      : [],
  }));

  const safeRoleDefinitions: PromptSafeRoleDef[] = roleDefinitions.map((d) => {
    const out: PromptSafeRoleDef = {
      role: sanitizePromptText(d.role, 120),
      description: sanitizePromptText(d.description, 1000),
    };
    if (typeof d.title === 'string') out.title = sanitizePromptText(d.title, 120);
    if (typeof d.parentRole === 'string') out.parentRole = sanitizePromptText(d.parentRole, 120);
    if (typeof d.chapterId === 'string') out.chapterId = sanitizePromptText(d.chapterId, 128);
    return out;
  });

  return { subordinates: safeSubordinates, roleDefinitions: safeRoleDefinitions };
}
