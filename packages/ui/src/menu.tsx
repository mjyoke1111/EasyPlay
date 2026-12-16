import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { getPlatformInfo } from './api';
import { useStoreSelector, ui, closeMenu } from './store';

export const MenuHost = memo(function MenuHost(): JSX.Element | null {
  const menu = useStoreSelector(ui, (s) => s.menu);
  const ref = useRef<HTMLDivElement | null>(null);
  const isTv = getPlatformInfo().isTv;
  const [isMobileSheet, setIsMobileSheet] = useState<boolean>(
    () => !isTv && typeof window !== 'undefined' && window.innerWidth <= 720
  );
  const [pos, setPos] = useState<{ x: number; y: number }>({ x: 12, y: 12 });

  useEffect(() => {
    if (!menu) return;
    const onKey = (ev: KeyboardEvent): void => {
      if (['Escape', 'GoBack', 'BrowserBack', 'XF86Back'].includes(ev.key) || [10009, 461, 462, 4].includes(ev.keyCode)) {
        ev.preventDefault();
        ev.stopPropagation();
        closeMenu();
      }
    };
    const onBack = (ev: Event): void => { ev.preventDefault(); closeMenu(); };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('easyplay:back', onBack);
    let f: number | undefined;
    if (getPlatformInfo().isTv || document.documentElement.classList.contains('input-kbd')) {
      f = window.setTimeout(() => ref.current?.querySelector<HTMLElement>('[data-nav]')?.focus(), 0);
    }
    return () => {
      if (f !== undefined) window.clearTimeout(f);
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('easyplay:back', onBack);
    };
  }, [menu]);

  useLayoutEffect(() => {
    if (!menu) return;
    const syncLayout = (): void => {
      const mobile = !isTv && typeof window !== 'undefined' && window.innerWidth <= 720;
      setIsMobileSheet(mobile);
      if (isTv || mobile) return;
      const el = ref.current;
      if (!el) {
        const nextX = Math.max(12, menu.x);
        const nextY = Math.max(12, menu.y);
        setPos((prev) => (prev.x === nextX && prev.y === nextY ? prev : { x: nextX, y: nextY }));
        return;
      }
      const rect = el.getBoundingClientRect();
      const left = Math.max(12, Math.min(menu.x, Math.max(12, window.innerWidth - rect.width - 12)));
      const top = Math.max(12, Math.min(menu.y, Math.max(12, window.innerHeight - rect.height - 12)));
      setPos((prev) => (prev.x === left && prev.y === top ? prev : { x: left, y: top }));
    };
    syncLayout();
    window.addEventListener('resize', syncLayout);
    return () => {
      window.removeEventListener('resize', syncLayout);
    };
  }, [menu, isTv, isMobileSheet]);

  if (!menu) return null;
  const items = menu.items.map((item, i) => (
    <button
      key={item.label + i}
      type="button"
      data-nav
      className={`menu-item ${item.danger ? 'danger' : ''}`}
      onClick={() => { closeMenu(); item.onSelect(); }}
    >
      {item.label}
    </button>
  ));

  return (
    <>
      <div className="menu-scrim" onClick={closeMenu} onContextMenu={(e) => { e.preventDefault(); closeMenu(); }} />
      {isTv ? (
        <div className="menu menu-tv" role="menu" ref={ref}>
          {items}
        </div>
      ) : isMobileSheet ? (
        <div className="menu menu-sheet" role="menu" ref={ref}>
          <div className="menu-handle" aria-hidden="true" />
          {items}
        </div>
      ) : (
        <div className="menu menu-popover" role="menu" ref={ref} style={{ left: pos.x, top: pos.y }}>
          {items}
        </div>
      )}
    </>
  );
});

export function useLongPress(onLong: (at: { x: number; y: number }) => void, ms = 600) {
  const timer = useRef<number | undefined>(undefined);
  const fired = useRef(false);
  const at = useRef({ x: 0, y: 0 });
  const clear = useCallback((): void => { window.clearTimeout(timer.current); timer.current = undefined; }, []);

  useEffect(() => clear, [clear]);

  const onPointerDown = useCallback((ev: React.PointerEvent): void => {
    if (ev.button === 2) return;
    at.current = { x: ev.clientX, y: ev.clientY };
    fired.current = false;
    clear();
    timer.current = window.setTimeout(() => { fired.current = true; onLong(at.current); }, ms);
  }, [clear, ms, onLong]);

  const onPointerMove = useCallback((ev: React.PointerEvent): void => {
    if (timer.current === undefined) return;
    if (Math.hypot(ev.clientX - at.current.x, ev.clientY - at.current.y) > 10) {
      clear();
    }
  }, [clear]);

  const onContextMenu = useCallback((ev: React.MouseEvent): void => {
    ev.preventDefault();
    clear();
    fired.current = true;
    onLong({ x: ev.clientX, y: ev.clientY });
  }, [clear, onLong]);

  const wasLong = useCallback((): boolean => {
    if (!fired.current) return false;
    fired.current = false;
    return true;
  }, []);

  return { onPointerDown, onPointerMove, onPointerUp: clear, onPointerLeave: clear, onPointerCancel: clear, onContextMenu, wasLong };
}
