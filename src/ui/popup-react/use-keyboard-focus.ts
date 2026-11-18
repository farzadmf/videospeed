import { useSyncExternalStore } from 'react';

// Keys a focused button acts on itself. Space and Enter are also popup hotkeys, which
// would otherwise take them from a button reached with Tab.
export const ACTIVATION_KEYS = new Set(['Enter', 'Space']);

// :focus-visible separates Tab focus from the focus a mouse click leaves on a row,
// so Space still plays and pauses after clicking a row.
const onControl = () => {
  const element = document.activeElement;
  return Boolean(element && element !== document.body && element.matches(':focus-visible'));
};

function subscribe(onChange: () => void) {
  document.addEventListener('focusin', onChange);
  document.addEventListener('focusout', onChange);
  return () => {
    document.removeEventListener('focusin', onChange);
    document.removeEventListener('focusout', onChange);
  };
}

/** @returns whether keyboard focus is on a control, which then owns Space and Enter */
export const useKeyboardFocusOnControl = () => useSyncExternalStore(subscribe, onControl);
