import { useState } from 'react';

// Private windows and storage-disabled browsers can still watch normally.
export function useStored(name, initial) {
  const key = 'bili-multiview.live.' + name;
  const [value, set] = useState(() => {
    try {
      const result = JSON.parse(localStorage.getItem(key));
      if (typeof initial === 'number')
        return Number.isFinite(result) && result >= 0 && result <= 1 ? result : initial;
      if (typeof initial === 'boolean') return typeof result === 'boolean' ? result : initial;
      return result && typeof result === 'object' && !Array.isArray(result) ? result : initial;
    } catch {
      return initial;
    }
  });
  return [
    value,
    next => {
      set(next);
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        /* Per-tab mode. */
      }
    },
  ];
}
