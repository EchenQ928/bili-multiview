import { useLayoutEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';

export default function Dialog({ title, close, children }) {
  const ref = useRef(null);
  const label = useId();
  useLayoutEffect(() => {
    const el = ref.current;
    const previous = document.activeElement;
    el.showModal();
    return () => {
      el.close();
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={label}
      onCancel={close}
      onClick={event => {
        if (event.target === ref.current) close();
      }}
    >
      <div className="dialog-body">
        <div className="row between">
          <h2 id={label}>{title}</h2>
          <button type="button" className="icon" aria-label="关闭" onClick={close}>
            <X />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
