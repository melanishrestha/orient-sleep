import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { HeatLevel, NightProfile } from '../api/types';
import { trackOnboardingEvent } from '../api/track';
import '../styles/result-visual.css';

export interface PersonalSleepProfileChartProps {
  night: NightProfile;
  answers: Record<number, number>;
}

const TIME_AXIS_TICKS: readonly string[] = ['10 PM', '12 AM', '2 AM', '4 AM', '6 AM'];

const HEAT_LABELS: Record<HeatLevel, string> = {
  0: 'Low',
  1: 'Slight',
  2: 'Some',
  3: 'High',
  4: 'Peak',
};

const HEAT_LEVELS: readonly HeatLevel[] = [0, 1, 2, 3, 4];

const TIER_CLASS: Record<NightProfile['heat'], string> = {
  likely: 'is-high',
  possible: 'is-med',
  unlikely: 'is-low',
};

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function levelColor(level: HeatLevel): string {
  if (level >= 3) return '#c23f18';
  if (level === 2) return '#a16207';
  return '#1565b8';
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy selection copy
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);

  try {
    textarea.focus();
    textarea.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

export interface PartnerShareBarProps {
  profileKey: string;
}

export function PartnerShareBar({ profileKey }: PartnerShareBarProps) {
  const safeProfile = profileKey.trim() || 'rem_3am';
  const [shareStatus, setShareStatus] = useState<'idle' | 'copied' | 'shared' | 'failed'>('idle');
  const shareTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setShareStatus('idle');
    if (shareTimerRef.current !== null) {
      window.clearTimeout(shareTimerRef.current);
      shareTimerRef.current = null;
    }
  }, [safeProfile]);

  useEffect(() => {
    return () => {
      if (shareTimerRef.current !== null) {
        window.clearTimeout(shareTimerRef.current);
      }
    };
  }, []);

  function showShareStatus(status: 'copied' | 'shared' | 'failed') {
    if (status !== 'failed') {
      trackOnboardingEvent('partner_link_shared', {
        surface: 'result',
        profile: safeProfile,
      });
    }
    setShareStatus(status);
    if (shareTimerRef.current !== null) {
      window.clearTimeout(shareTimerRef.current);
    }
    shareTimerRef.current = window.setTimeout(() => {
      setShareStatus('idle');
      shareTimerRef.current = null;
    }, 2600);
  }

  const usesShareSheet =
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    (window.matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0);

  async function handleSharePartnerLink() {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const shareUrl = `${origin}/?utm_source=referral&utm_medium=profile_share&utm_campaign=partner_invite&ad_id=profile_share`;

    if (usesShareSheet) {
      try {
        await navigator.share({
          title: 'Orient 45-Second Sleep Check',
          text: 'Check if overnight bed heat is behind your wake-ups (45s quiz).',
          url: shareUrl,
        });
        showShareStatus('shared');
        return;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
        // Fall through to clipboard copy if Web Share API fails or is unavailable
      }
    }

    const copied = await copyTextToClipboard(shareUrl);
    showShareStatus(copied ? 'copied' : 'failed');
  }

  return (
    <div className="rp-share-bar">
      <div className="rp-share-copy">
        <strong>Share with a partner</strong>
        <span>Free 45-second quiz. The link says nothing about you.</span>
      </div>
      <button
        type="button"
        className={`rp-share-btn${shareStatus === 'copied' || shareStatus === 'shared' ? ' is-copied' : ''}`}
        onClick={() => {
          void handleSharePartnerLink();
        }}
        aria-live="polite"
      >
        {shareStatus === 'idle' && (
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M10.5 2.5h3v3M13.2 2.8L7.5 8.5M12.5 8.8v3.7a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3.7"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
        {shareStatus === 'copied'
          ? 'Copied ✓'
          : shareStatus === 'shared'
            ? 'Shared ✓'
            : shareStatus === 'failed'
              ? 'Could not copy'
              : usesShareSheet
                ? 'Share link'
                : 'Copy link'}
      </button>
    </div>
  );
}

export function PersonalSleepProfileChart({ night, answers }: PersonalSleepProfileChartProps) {
  const matchPct = night.match_pct[answers[2] ?? 0]?.[answers[3] ?? 0];
  const peakIdx = night.window?.peak ?? null;
  const startIdx = peakIdx ?? 0;

  const [activeSlotIdx, setActiveSlotIdx] = useState<number>(startIdx);
  const cellRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const timelineRef = useRef<HTMLDivElement>(null);
  const heatGridRef = useRef<HTMLDivElement | null>(null);
  const scrubbingPointerRef = useRef<number | null>(null);
  const scrubStartSlotRef = useRef<number | null>(null);
  const didScrubRef = useRef<boolean>(false);

  useLayoutEffect(() => {
    const timeline = timelineRef.current;
    const cell = cellRefs.current[startIdx];
    if (timeline && cell && timeline.scrollWidth > timeline.clientWidth) {
      timeline.scrollLeft = cell.offsetLeft + (cell.offsetWidth - timeline.clientWidth) / 2;
    }
    setActiveSlotIdx(startIdx);
    scrubbingPointerRef.current = null;
    scrubStartSlotRef.current = null;
    didScrubRef.current = false;
  }, [startIdx, night]);

  const stageAt = (idx: number) =>
    night.stages.find((s) => idx >= s.start && idx < s.start + s.span);
  const activeSlot = night.slots[activeSlotIdx];
  const activeStage = stageAt(activeSlotIdx);

  function slotIndexFromClientX(clientX: number): number | null {
    const grid = heatGridRef.current;
    const count = night.slots.length;
    if (!grid || count <= 0) return null;
    const rect = grid.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const ratio = (clientX - rect.left) / rect.width;
    return clamp(Math.floor(ratio * count), 0, count - 1);
  }

  function handleHeatGridPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    // On phones the timeline scrolls sideways, so a drag must pan it instead of scrubbing
    const timeline = timelineRef.current;
    if (
      event.pointerType !== 'mouse' &&
      timeline &&
      timeline.scrollWidth > timeline.clientWidth
    ) {
      return;
    }
    const idx = slotIndexFromClientX(event.clientX);
    scrubbingPointerRef.current = event.pointerId;
    scrubStartSlotRef.current = idx;
    didScrubRef.current = false;
    if (idx !== null) {
      setActiveSlotIdx(idx);
    }
  }

  function handleHeatGridPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (scrubbingPointerRef.current !== event.pointerId) return;
    if (event.pointerType === 'mouse' && (event.buttons & 1) === 0) {
      scrubbingPointerRef.current = null;
      scrubStartSlotRef.current = null;
      return;
    }
    const idx = slotIndexFromClientX(event.clientX);
    if (idx === null) return;
    if (scrubStartSlotRef.current !== null && idx !== scrubStartSlotRef.current) {
      didScrubRef.current = true;
      try {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.setPointerCapture(event.pointerId);
        }
      } catch {
        // Ignore pointer capture failures on unsupported environments
      }
    }
    setActiveSlotIdx(idx);
  }

  function handleHeatGridPointerEnd(event: ReactPointerEvent<HTMLDivElement>) {
    if (scrubbingPointerRef.current !== event.pointerId) return;
    const wasScrub = didScrubRef.current;
    const idx = slotIndexFromClientX(event.clientX);
    scrubbingPointerRef.current = null;
    scrubStartSlotRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore release failures on unsupported environments
    }
    if (wasScrub && event.type === 'pointerup' && idx !== null) {
      setActiveSlotIdx(idx);
      trackOnboardingEvent('result_heatmap_tapped', { slot: idx });
      if (typeof window !== 'undefined') {
        window.setTimeout(() => {
          didScrubRef.current = false;
        }, 0);
      } else {
        didScrubRef.current = false;
      }
    } else {
      didScrubRef.current = false;
    }
  }

  function handleCellKeyDown(event: KeyboardEvent<HTMLButtonElement>, idx: number) {
    let nextIdx: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIdx = Math.min(night.slots.length - 1, idx + 1);
    } else if (event.key === 'ArrowLeft') {
      nextIdx = Math.max(0, idx - 1);
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = night.slots.length - 1;
    }

    if (nextIdx !== null) {
      event.preventDefault();
      setActiveSlotIdx(nextIdx);
      cellRefs.current[nextIdx]?.focus();
    }
  }

  return (
    <section className="rp-viz" aria-label="Personalized overnight sleep heat risk profile">
      {/* Band 1: 3-Column Personalized Signal KPIs */}
      <div className="rp-signals">
        <div className="rp-sig">
          <span className="rp-sig-label">Thermal Match</span>
          <div className="rp-sig-val">
            <span>{matchPct}%</span>
            <span className={`rp-sig-pill ${TIER_CLASS[night.heat]}`}>{night.match_label}</span>
          </div>
          <span className="rp-sig-sub">{night.match_sub}</span>
        </div>

        <div className="rp-sig">
          <span className="rp-sig-label">Heat Window</span>
          <div className="rp-sig-val">{night.window_label}</div>
          <span className="rp-sig-sub">{night.window_sub}</span>
        </div>

        <div className="rp-sig">
          <span className="rp-sig-label">What to Measure</span>
          <div className="rp-sig-val">{night.measure}</div>
          <span className="rp-sig-sub">Underarm patch, 1 night</span>
        </div>
      </div>

      {/* Band 2: Interactive 16-Slot 10 PM -> 6 AM Sleep-Stage x Bed-Heat Matrix */}
      <div className="rp-heatmap-card">
        <div className="rp-heatmap-head">
          <h2 className="rp-heatmap-title">Example Night, From Your Answers</h2>
          <div className="rp-heatmap-legend" role="img" aria-label="Heat risk scale, from low to peak">
            Low
            <span className="rp-heat-ramp">
              {HEAT_LEVELS.map((level) => (
                <span key={level} className="rp-heat-swatch" data-level={level} />
              ))}
            </span>
            Peak
          </div>
          <span className="rp-scroll-hint" aria-hidden="true">↔ Swipe</span>
        </div>

        {activeSlot && activeStage && (
          <div className="rp-slot-readout">
            <span className="rp-slot-time">{activeSlot.time}</span>
            <span className={`rp-slot-stage is-${activeStage.kind}`}>{activeStage.label}</span>
            <span className="rp-slot-load" style={{ color: levelColor(activeSlot.level) }}>
              {HEAT_LABELS[activeSlot.level]}
            </span>
            <span className="rp-slot-note">{activeSlot.note}</span>
          </div>
        )}

        <div className="rp-timeline" ref={timelineRef}>
          <span className="rp-track-label">STAGE</span>
          <div className="rp-stage-grid" aria-label="Sleep stages from 10 PM to 6 AM">
            {night.stages.map((seg) => {
              const containsActive =
                activeSlotIdx >= seg.start && activeSlotIdx < seg.start + seg.span;
              return (
                <div
                  key={seg.start}
                  className={`rp-stage-seg is-${seg.kind}`}
                  style={{
                    gridColumn: `span ${seg.span} / span ${seg.span}`,
                    fontWeight: containsActive ? 600 : undefined,
                    boxShadow: containsActive
                      ? 'inset 0 0 0 1px rgba(10, 10, 10, 0.24)'
                      : undefined,
                  }}
                >
                  <span>{seg.label}</span>
                </div>
              );
            })}
          </div>

          <span className="rp-track-label">HEAT RISK</span>
          <div
            ref={heatGridRef}
            className="rp-heat-grid"
            role="group"
            aria-label="Half-hour overnight heat risk slots"
            onPointerDown={handleHeatGridPointerDown}
            onPointerMove={handleHeatGridPointerMove}
            onPointerUp={handleHeatGridPointerEnd}
            onPointerCancel={handleHeatGridPointerEnd}
          >
            {night.slots.map((slot, idx) => {
              const isActive = idx === activeSlotIdx;
              const isPeak = idx === peakIdx;
              return (
                <button
                  key={idx}
                  ref={(el) => {
                    cellRefs.current[idx] = el;
                  }}
                  type="button"
                  className="rp-heat-cell"
                  data-level={String(slot.level)}
                  data-active={isActive ? 'true' : 'false'}
                  aria-pressed={isActive}
                  tabIndex={isActive ? 0 : -1}
                  aria-label={`${slot.time}, ${stageAt(idx)?.label}, ${HEAT_LABELS[slot.level]}. ${slot.note}`}
                  onMouseEnter={() => setActiveSlotIdx(idx)}
                  onFocus={() => setActiveSlotIdx(idx)}
                  onClick={() => {
                    if (didScrubRef.current) {
                      didScrubRef.current = false;
                      return;
                    }
                    setActiveSlotIdx(idx);
                    trackOnboardingEvent('result_heatmap_tapped', { slot: idx });
                  }}
                  onKeyDown={(e) => handleCellKeyDown(e, idx)}
                >
                  {isPeak && (
                    <span
                      aria-hidden="true"
                      style={{
                        width: 4,
                        height: 4,
                        borderRadius: '999px',
                        backgroundColor:
                          slot.level >= 3
                            ? 'rgba(255, 255, 255, 0.92)'
                            : 'rgba(10, 10, 10, 0.45)',
                      }}
                    />
                  )}
                </button>
              );
            })}
          </div>

          <div className="rp-time-axis" aria-hidden="true">
            {TIME_AXIS_TICKS.map((tick) => (
              <span key={tick}>{tick}</span>
            ))}
          </div>
        </div>
      </div>

      {/* Band 3: which kind of heat, on the same scale as the map */}
      <div className="rp-drivers" aria-label="Where heat may come in">
        {night.drivers.map((driver) => (
          <div key={driver.label} className="rp-driver">
            <div className="rp-driver-head">
              <span>{driver.label}</span>
              <span className="rp-driver-score" style={{ color: levelColor(driver.level) }}>
                {HEAT_LABELS[driver.level]}
              </span>
            </div>
            <div className="rp-driver-track" aria-hidden="true">
              <div
                className="rp-driver-fill"
                style={{
                  width: `${10 + driver.level * 25}%`,
                  backgroundColor: levelColor(driver.level),
                }}
              />
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export default PersonalSleepProfileChart;
