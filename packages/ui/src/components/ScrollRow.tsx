import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { getPlatformInfo } from '../api';
import { IconChevronLeft, IconChevronRight } from '../icons';
import { getThemeState } from '../theme';

let cachedIsTv: boolean | null = null;
function scrollRowIsTv(): boolean {
  if (cachedIsTv === null) cachedIsTv = getPlatformInfo().isTv;
  return cachedIsTv;
}

export const ScrollRow = memo(function ScrollRow({
  className = 'row',
  children
}: {
  className?: string;
  children: ReactNode;
}): JSX.Element {
  const isTv = scrollRowIsTv();
  const ref = useRef<HTMLDivElement | null>(null);
  const rafIdRef = useRef(0);
  const flagsRef = useRef({ left: false, right: false });
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  const sync = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const isRtl = typeof document !== 'undefined' && document.documentElement?.dir === 'rtl';
    let nextLeft: boolean;
    let nextRight: boolean;
    if (isRtl) {
      const scrolledLeft = Math.abs(el.scrollLeft);
      nextRight = scrolledLeft > 12;
      nextLeft = scrolledLeft + el.clientWidth < el.scrollWidth - 12;
    } else {
      nextLeft = el.scrollLeft > 12;
      nextRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 12;
    }
    const prev = flagsRef.current;
    if (prev.left !== nextLeft) { prev.left = nextLeft; setCanLeft(nextLeft); }
    if (prev.right !== nextRight) { prev.right = nextRight; setCanRight(nextRight); }
  }, []);

  const scheduleSync = useCallback(() => {
    if (rafIdRef.current) return;
    rafIdRef.current = window.requestAnimationFrame(() => {
      rafIdRef.current = 0;
      sync();
    });
  }, [sync]);

  useEffect(() => {
    if (isTv) return;
    const el = ref.current;
    if (!el) return;
    scheduleSync();
    el.addEventListener('scroll', scheduleSync, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(scheduleSync);
      ro.observe(el);
    }
    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      mo = new MutationObserver(scheduleSync);
      mo.observe(el, { childList: true });
    }
    return () => {
      if (rafIdRef.current) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
      el.removeEventListener('scroll', scheduleSync);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [isTv, scheduleSync]);

  const scrollByDir = (dir: -1 | 1): void => {
    const el = ref.current;
    if (!el) return;
    const step = Math.max(240, Math.round(el.clientWidth * 0.78));
    const behavior = getThemeState().reducedMotion ? 'auto' : 'smooth';
    if (typeof el.scrollBy === 'function') {
      el.scrollBy({ left: dir * step, behavior });
    } else {
      el.scrollLeft += dir * step;
    }
  };

  return (
    <div className="rail-wrap">
      {canLeft && (
        <button
          type="button"
          className="rail-arrow left"
          aria-label="Scroll left"
          onClick={() => scrollByDir(-1)}
        >
          <IconChevronLeft size={20} />
        </button>
      )}
      <div ref={ref} className={className}>
        {children}
      </div>
      {canRight && (
        <button
          type="button"
          className="rail-arrow right"
          aria-label="Scroll right"
          onClick={() => scrollByDir(1)}
        >
          <IconChevronRight size={20} />
        </button>
      )}
    </div>
  );
});
