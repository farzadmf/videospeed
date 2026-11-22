import { useEffect, useState } from 'react';

import { Theme, applyTheme } from '../theme';
import { KeyBinding } from './use-binding-key';

export type PopupProgress = 'all' | 'selected';

type Settings = {
  /** Only the video list, three rows tall */
  compact: boolean;
  enabled: boolean;
  fasterStep: number;
  pipBinding: KeyBinding | null;
  popupPausedMarker: boolean;
  popupProgress: PopupProgress;
  slowerStep: number;
  theme: Theme;
};

// localStorage, not chrome.storage: it reads synchronously, so the first render already
// has the right size instead of flashing the full popup.
const COMPACT_STORAGE_KEY = 'vsc-popup-compact';

const DEFAULTS: Settings = {
  compact: localStorage.getItem(COMPACT_STORAGE_KEY) === '1',
  enabled: true,
  fasterStep: 0.1,
  pipBinding: null,
  popupPausedMarker: true,
  popupProgress: 'selected',
  slowerStep: 0.1,
  theme: 'system',
};

// The stored keyBindings entry's action is an object, so match by action.name.
function stepValue(bindings: { action?: { name?: string }; value?: unknown }[], name: string, fallback: number) {
  const b = bindings.find((kb) => kb.action?.name === name);
  return typeof b?.value === 'number' ? b.value : fallback;
}

export function useSettings() {
  const [settings, setSettings] = useState(DEFAULTS);

  useEffect(() => {
    chrome.storage.sync.get(null, (storage) => {
      const bindings = Array.isArray(storage.keyBindings) ? storage.keyBindings : [];
      const theme: Theme = (storage.theme as Theme) ?? DEFAULTS.theme;

      applyTheme(theme);
      setSettings((s) => ({
        ...s,
        enabled: storage.enabled !== false,
        fasterStep: stepValue(bindings, 'faster', DEFAULTS.fasterStep),
        pipBinding: bindings.find((kb: { action?: { name?: string } }) => kb.action?.name === 'pip_toggle') ?? null,
        popupPausedMarker: storage.popupPausedMarker !== false,
        popupProgress: storage.popupProgress === 'all' ? 'all' : 'selected',
        slowerStep: stepValue(bindings, 'slower', DEFAULTS.slowerStep),
        theme,
      }));
    });
  }, []);

  const setEnabled = (enabled: boolean) =>
    chrome.storage.sync.set({ enabled }, () => setSettings((s) => ({ ...s, enabled })));

  const setTheme = (theme: Theme) =>
    chrome.storage.sync.set({ theme }, () => {
      applyTheme(theme);
      setSettings((s) => ({ ...s, theme }));
    });

  const setCompact = (compact: boolean) => {
    localStorage.setItem(COMPACT_STORAGE_KEY, compact ? '1' : '0');
    setSettings((s) => ({ ...s, compact }));
  };

  return { settings, setCompact, setEnabled, setTheme };
}
