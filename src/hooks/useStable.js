import { useCallback, useLayoutEffect, useRef } from 'react';

// External event sources must keep their subscriptions across React renders.
export function useStable(fn) {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args) => ref.current(...args), []);
}
