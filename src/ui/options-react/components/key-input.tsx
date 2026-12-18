import { isTouchpadScroll, wheelInputFromEvent } from '@key-codes';
import { useEffect, useRef, useState } from 'react';

import { captureKey, displayLabelForCode } from '../key-capture';

type Mods = { alt: boolean; shift: boolean; ctrl: boolean };

type ModifiersProps = {
  mods: Mods;
  onChange: (mods: Mods) => void;
};

export const Modifiers = ({ mods, onChange }: ModifiersProps) => (
  <div className="flex flex-col gap-1">
    {(['alt', 'shift', 'ctrl'] as const).map((m) => (
      <label key={m} className="flex cursor-pointer items-center gap-2 text-base">
        <input
          type="checkbox"
          className="checkbox"
          checked={mods[m]}
          onChange={(e) => onChange({ ...mods, [m]: e.target.checked })}
        />
        {m.toUpperCase()}
      </label>
    ))}
  </div>
);

type KeyInputProps = {
  code: string;
  onCapture: (code: string, mods: Mods) => void;
};

// Records a physical key on keydown, or a wheel scroll while focused; also lifts the modifiers held during capture
// up to the caller (which reflects them in the modifier checkboxes).
export const KeyInput = ({ code, onCapture }: KeyInputProps) => {
  const ref = useRef<HTMLInputElement>(null);
  const [touchpad, setTouchpad] = useState(false);

  // React attaches wheel listeners as passive, so it cannot stop the page scroll; listen natively instead.
  useEffect(() => {
    const input = ref.current;
    if (!input) {
      return;
    }

    const onWheel = (e: WheelEvent) => {
      if (document.activeElement !== input) {
        return;
      }

      const result = wheelInputFromEvent(e);
      if (!result) {
        return;
      }

      e.preventDefault();
      setTouchpad(isTouchpadScroll(e));
      onCapture(result.code, { alt: result.alt, ctrl: result.ctrl, shift: result.shift });
    };

    input.addEventListener('wheel', onWheel, { passive: false });
    return () => input.removeEventListener('wheel', onWheel);
  }, [onCapture]);

  return (
    <div className="flex flex-col gap-1">
      <input
        className="input input-bordered w-36"
        onKeyDown={(e) => {
          const result = captureKey(e);
          e.preventDefault();
          e.stopPropagation();

          if (result === null) {
            return;
          }

          setTouchpad(false);
          if (result === 'clear') {
            onCapture('', { alt: false, ctrl: false, shift: false });
            return;
          }

          onCapture(result.code, { alt: result.alt, ctrl: result.ctrl, shift: result.shift });
        }}
        placeholder="key or wheel"
        readOnly
        ref={ref}
        type="text"
        value={displayLabelForCode(code)}
      />
      {touchpad && (
        <span className="text-warning w-36 text-sm">Pages ignore touchpad scrolling; use a mouse wheel.</span>
      )}
    </div>
  );
};
