/**
 * The shared Gemini model selection mapping (src/lib/ai-models.ts).
 *
 * Every settings surface (Delegate dialog, profile Brain Dump settings,
 * admin Tasks AI settings) loads the stored model through
 * splitGeminiModelSelection and derives the value it stores/sends
 * through resolveGeminiModelSelection. These tests pin the chain
 * stored -> selected -> sent so a custom model can never snap back to
 * a preset on any surface.
 */
import {
  PRESET_GEMINI_MODELS,
  DEFAULT_GEMINI_MODEL,
  CUSTOM_MODEL_SELECT_VALUE,
  splitGeminiModelSelection,
  resolveGeminiModelSelection,
  isPresetGeminiModel,
} from '../ai-models';

describe('splitGeminiModelSelection', () => {
  it('selects a stored preset as itself', () => {
    for (const m of PRESET_GEMINI_MODELS) {
      expect(splitGeminiModelSelection(m.id)).toEqual({
        selectValue: m.id,
        customModel: '',
      });
    }
  });

  it('keeps a stored custom model as custom, verbatim', () => {
    expect(splitGeminiModelSelection('gemini-1.5-pro-002')).toEqual({
      selectValue: CUSTOM_MODEL_SELECT_VALUE,
      customModel: 'gemini-1.5-pro-002',
    });
    // A model retired from the preset list stays visible as the user's
    // custom value instead of being silently replaced.
    expect(splitGeminiModelSelection('gemini-2.5-flash')).toEqual({
      selectValue: CUSTOM_MODEL_SELECT_VALUE,
      customModel: 'gemini-2.5-flash',
    });
  });

  it('falls back to the default preset when nothing is stored', () => {
    for (const empty of ['', '   ', null, undefined]) {
      expect(splitGeminiModelSelection(empty)).toEqual({
        selectValue: DEFAULT_GEMINI_MODEL,
        customModel: '',
      });
    }
  });
});

describe('resolveGeminiModelSelection (the value a surface stores and sends)', () => {
  it('returns the preset id for a preset selection', () => {
    expect(resolveGeminiModelSelection('gemini-2.5-pro', '')).toBe('gemini-2.5-pro');
  });

  it('returns the typed custom id, trimmed, for a custom selection', () => {
    expect(resolveGeminiModelSelection(CUSTOM_MODEL_SELECT_VALUE, '  gemini-3.8-flash ')).toBe(
      'gemini-3.8-flash',
    );
  });

  it('round-trips: stored value -> selection -> sent value is identical', () => {
    for (const stored of ['gemini-3.8-flash', 'gemini-2.5-pro', 'gemini-1.5-pro-002', 'gemini-9-ultra']) {
      const sel = splitGeminiModelSelection(stored);
      expect(resolveGeminiModelSelection(sel.selectValue, sel.customModel)).toBe(stored);
    }
  });
});

describe('preset list hygiene', () => {
  it('does not offer the retired gemini-2.5-flash and defaults away from it', () => {
    expect(isPresetGeminiModel('gemini-2.5-flash')).toBe(false);
    expect(DEFAULT_GEMINI_MODEL).not.toBe('gemini-2.5-flash');
    expect(isPresetGeminiModel(DEFAULT_GEMINI_MODEL)).toBe(true);
  });
});
