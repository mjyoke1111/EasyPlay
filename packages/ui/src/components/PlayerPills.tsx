export interface SeekDeltaPillProps {
  deltaSec: number;
  stepSec?: number;
  targetTimeLabel?: string;
}

export function SeekDeltaPill({
  deltaSec,
  stepSec,
  targetTimeLabel
}: SeekDeltaPillProps): JSX.Element | null {
  if (!deltaSec) return null;
  const isFwd = deltaSec > 0;
  const signed = `${isFwd ? '+' : ''}${deltaSec}s`;
  const showStep = Boolean(stepSec && stepSec > 10 && Math.abs(deltaSec) !== stepSec);
  return (
    <div className={`p-seek-pill ${isFwd ? 'is-fwd' : 'is-rew'}`} role="status" aria-live="polite">
      <span className="p-seek-pill-dir" aria-hidden="true">{isFwd ? '»' : '«'}</span>
      <span className="p-seek-pill-val">{signed}</span>
      {showStep && <span className="p-seek-pill-step">{stepSec}s step</span>}
      {targetTimeLabel && <span className="p-seek-pill-time">{targetTimeLabel}</span>}
    </div>
  );
}

export interface ExternalPlayerAction {
  id: string;
  label: string;
  onLaunch: () => void;
}

export interface CodecFailoverNoticeProps {
  title: string;
  detail?: string;
  inline?: boolean;
  actions: ExternalPlayerAction[];
  onOpenExternalMenu: () => void;
  onDismiss?: () => void;
}

export function CodecFailoverNotice({
  title,
  detail,
  inline,
  actions,
  onOpenExternalMenu,
  onDismiss
}: CodecFailoverNoticeProps): JSX.Element {
  return (
    <div
      className={`p-codec-notice${inline ? ' is-inline' : ''}`}
      role="alert"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="p-codec-head">
        <span className="p-codec-badge">DV / Codec</span>
        <span className="p-codec-title">{title}</span>
        {!inline && onDismiss && (
          <button
            type="button"
            data-nav
            className="p-party-mini p-codec-close"
            onClick={onDismiss}
            title="Dismiss"
            aria-label="Dismiss"
          >
            ✕
          </button>
        )}
      </div>
      {detail && <div className="p-codec-detail">{detail}</div>}
      <div className="p-codec-actions">
        {actions.map((act, idx) => (
          <button
            key={act.id}
            type="button"
            data-nav
            className={idx === 0 ? 'primary' : 'chipbtn'}
            onClick={act.onLaunch}
          >
            ▶ {act.label}
          </button>
        ))}
        <button
          type="button"
          data-nav
          className={actions.length === 0 ? 'primary' : 'chipbtn'}
          onClick={onOpenExternalMenu}
        >
          {actions.length > 0 ? 'More players…' : 'Open in External Player'}
        </button>
      </div>
    </div>
  );
}
