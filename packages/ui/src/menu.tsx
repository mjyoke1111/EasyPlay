import { memo, useCallback, useEffect, useRef } from 'react';
import { useStoreSelector, ui, closeMenu } from './store';

export const MenuHost = memo(function MenuHost(): JSX.Element | null {
  const menu = useStoreSelector(ui, (s) => s.menu);
  const ref = useRef<HTMLDivElement | null>(null);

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
    const f = window.setTimeout(() => ref.current?.querySelector<HTMLElement>('[data-nav]')?.focus(), 0);
    return () => {
      window.clearTimeout(f);
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('easyplay:back', onBack);
    };
  }, [menu]);

  if (!menu) return null;
  const width = 232;
  const height = Math.min(menu.items.length * 48 + 16, 360);
  const x = Math.max(8, Math.min(menu.x, window.innerWidth - width - 8));
  const y = Math.max(8, Math.min(menu.y, window.innerHeight - height - 8));
  return (
    <>
      <div className="menu-scrim" onClick={closeMenu} onContextMenu={(e) => { e.preventDefault(); closeMenu(); }} />
      <div className="menu" ref={ref} style={{ left: x, top: y, width }}>
        {menu.items.map((item, i) => (
          <button
            key={item.label + i}
            data-nav
            className={`menu-item ${item.danger ? 'danger' : ''}`}
            onClick={() => { closeMenu(); item.onSelect(); }}
          >
            {item.label}
          </button>
        ))}
      </div>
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

  return { onPointerDown, onPointerUp: clear, onPointerLeave: clear, onPointerCancel: clear, onContextMenu, wasLong };
}
