/**
 * Single source of truth for the user's Gemini model choice.
 *
 * Every surface that reads or writes the model preference (the Delegate /
 * Mission Command dialog, the profile Brain Dump API settings, and the
 * admin Tasks AI settings) MUST go through these constants and helpers so
 * the surfaces can never diverge again: one localStorage key, one preset
 * list, one default.
 *
 * Why the default changed (2026-12-01): Google retired gemini-2.5-flash
 * for new users — calls fail with "404 This model models/gemini-2.5-flash
 * is no longer available to new users" and Google's own error names
 * gemini-3.8-flash as the replacement. The preset list is only a
 * convenience; the free-text custom model field on each surface is the
 * durable path, because any model id typed there is stored verbatim and
 * (with the caller's own API key) reaches the API unchanged.
 */

export const GEMINI_API_KEY_STORAGE_KEY = 'gemini.apiKey';
export const GEMINI_MODEL_STORAGE_KEY = 'genai.model';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';

export interface GeminiModelPreset {
  id: string;
  name: string;
}

export const PRESET_GEMINI_MODELS: readonly GeminiModelPreset[] = [
  { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash (Fast)' },
  { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro (Precision)' },
];

export const CUSTOM_MODEL_SELECT_VALUE = 'custom';

export function isPresetGeminiModel(model: string): boolean {
  return PRESET_GEMINI_MODELS.some((m) => m.id === model);
}

/**
 * Map a stored model id onto select state: a preset selects itself, any
 * other non-empty value selects "custom" with the value in the free-text
 * field, and an empty value selects the default preset. This is the exact
 * mapping every settings surface applies on load, so a stored custom
 * model is shown as custom everywhere instead of snapping back.
 */
export function splitGeminiModelSelection(stored?: string | null): {
  selectValue: string;
  customModel: string;
} {
  const value = typeof stored === 'string' ? stored.trim() : '';
  if (!value) return { selectValue: DEFAULT_GEMINI_MODEL, customModel: '' };
  if (isPresetGeminiModel(value)) return { selectValue: value, customModel: '' };
  return { selectValue: CUSTOM_MODEL_SELECT_VALUE, customModel: value };
}

/** The model id a select state represents (custom → the free-text value). */
export function resolveGeminiModelSelection(
  selectValue: string,
  customModel: string,
): string {
  return selectValue === CUSTOM_MODEL_SELECT_VALUE
    ? customModel.trim()
    : selectValue.trim();
}

export function readStoredGeminiModel(): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(GEMINI_MODEL_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function writeStoredGeminiModel(model: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(GEMINI_MODEL_STORAGE_KEY, model);
  } catch {
    // Storage full/blocked: the in-memory selection still applies to the
    // request the user is about to make.
  }
}
