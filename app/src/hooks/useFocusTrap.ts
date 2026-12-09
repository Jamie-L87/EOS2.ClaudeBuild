import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface Options {
  /** Called when Escape is pressed. Omit (or pass undefined) to ignore Escape. */
  onEscape?: () => void;
  /** Element to focus on open. Defaults to the first focusable element in the container. */
  initialFocus?: () => HTMLElement | null | undefined;
  /** Element to return focus to on close. Defaults to whatever had focus when the dialog opened. */
  returnFocusTo?: () => HTMLElement | null | undefined;
}

/**
 * Shared dialog behaviour: moves focus in when `active` becomes true, traps Tab inside the
 * container, closes on Escape, and restores focus to the opener when `active` goes false or
 * the component unmounts. Attach the returned ref to the dialog element.
 */
export function useFocusTrap<T extends HTMLElement = HTMLElement>(active: boolean, options: Options = {}): RefObject<T | null> {
  const containerRef = useRef<T | null>(null);
  const optionsRef = useRef(options);
  useEffect(() => { optionsRef.current = options; });

  useEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    if (!container) return;
    const opener = document.activeElement as HTMLElement | null;
    if (!container.hasAttribute('tabindex')) container.tabIndex = -1; // lets the container itself take focus

    const focusables = () => Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE))
      .filter(el => el.getClientRects().length > 0);

    const first = optionsRef.current.initialFocus?.() ?? focusables()[0];
    (first ?? container).focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const esc = optionsRef.current.onEscape;
        if (esc) { e.stopPropagation(); esc(); }
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) { e.preventDefault(); container.focus(); return; }
      const head = items[0];
      const tail = items[items.length - 1];
      const current = document.activeElement as HTMLElement | null;
      if (!current || !container.contains(current)) { e.preventDefault(); (e.shiftKey ? tail : head).focus(); }
      else if (e.shiftKey && current === head) { e.preventDefault(); tail.focus(); }
      else if (!e.shiftKey && current === tail) { e.preventDefault(); head.focus(); }
    };
    document.addEventListener('keydown', onKey);

    return () => {
      document.removeEventListener('keydown', onKey);
      const target = optionsRef.current.returnFocusTo?.() ?? opener;
      if (target && target.isConnected) target.focus();
    };
  }, [active]);

  return containerRef;
}
