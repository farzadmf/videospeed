import { formatForDisplay } from '@tanstack/react-hotkeys';
import { useEffect, useRef } from 'react';

/** As stored: a physical key code plus modifiers. */
export type KeyBinding = { alt?: boolean; code: string; ctrl?: boolean; shift?: boolean };

export function formatBinding(binding: KeyBinding): string {
  const key = binding.code.replace(/^(Key|Digit)/, '');
  const parts = [binding.ctrl && 'Control', binding.alt && 'Alt', binding.shift && 'Shift', key].filter(Boolean);

  return formatForDisplay(parts.join('+') as Parameters<typeof formatForDisplay>[0]);
}

// Matches event.code, as the page does: on macOS, Alt changes event.key (Alt+P is "π").
export function useBindingKey(binding: KeyBinding | null, onPress: () => void) {
  const onPressRef = useRef(onPress);
  useEffect(() => {
    onPressRef.current = onPress;
  });

  useEffect(() => {
    if (!binding) {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      const matches =
        event.code === binding.code &&
        event.altKey === Boolean(binding.alt) &&
        event.ctrlKey === Boolean(binding.ctrl) &&
        event.shiftKey === Boolean(binding.shift) &&
        !event.metaKey;
      if (!matches) {
        return;
      }

      event.preventDefault();
      onPressRef.current();
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [binding]);
}
