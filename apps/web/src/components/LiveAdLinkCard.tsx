import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';

export interface LiveAdLinkCardProps {
  origin?: string;
}

interface CampaignPreset {
  id: string;
  label: string;
  utm_source: string;
  utm_campaign: string;
  ad_id: string;
}

const CAMPAIGN_PRESETS: CampaignPreset[] = [
  {
    id: 'google-sleep-disruption-test',
    label: 'Google Search · Sleep Disruption Test',
    utm_source: 'google',
    utm_campaign: 'sleep-disruption-test',
    ad_id: 'search-hsat-01',
  },
  {
    id: 'ig-couple-cold-war',
    label: 'Instagram · Couple Cold War Reel',
    utm_source: 'instagram',
    utm_campaign: 'couple-cold-war',
    ad_id: 'reel-04',
  },
  {
    id: 'ig-menopause-relief',
    label: 'Instagram · Menopause Relief',
    utm_source: 'instagram',
    utm_campaign: 'menopause-relief',
    ad_id: 'carousel-02',
  },
  {
    id: 'tiktok-3am-wakeup',
    label: 'TikTok · 3 AM Wake-Up',
    utm_source: 'tiktok',
    utm_campaign: '3am-wakeup',
    ad_id: 'creator-03',
  },
  {
    id: 'yt-wearable-vs-patch',
    label: 'YouTube · Wearable vs Patch',
    utm_source: 'youtube',
    utm_campaign: 'wearable-vs-patch',
    ad_id: 'review-01',
  },
];

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function resolveBadgeAccent(source: string, hash: number): {
  stroke: string;
  soft: string;
} {
  const normalized = source.trim().toLowerCase();
  if (normalized.includes('google')) {
    return { stroke: 'var(--accent-emerald)', soft: 'var(--accent-emerald-soft)' };
  }
  if (normalized.includes('instagram') || normalized.includes('meta')) {
    return { stroke: 'var(--accent-ember)', soft: 'var(--accent-ember-soft)' };
  }
  if (normalized.includes('tiktok') || normalized.includes('youtube')) {
    return { stroke: 'var(--accent-glacier)', soft: 'var(--accent-glacier-soft)' };
  }
  const palette = [
    { stroke: 'var(--accent-glacier)', soft: 'var(--accent-glacier-soft)' },
    { stroke: 'var(--accent-ember)', soft: 'var(--accent-ember-soft)' },
    { stroke: 'var(--accent-emerald)', soft: 'var(--accent-emerald-soft)' },
  ];
  return palette[hash % palette.length];
}

function truncateText(text: string, maxLen: number): string {
  const cleaned = text.trim() || 'direct';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

interface DeterministicTagBadgeProps {
  utmSource: string;
  utmCampaign: string;
  adId: string;
}

function DeterministicTagBadge({
  utmSource,
  utmCampaign,
  adId,
}: DeterministicTagBadgeProps) {
  const seed = `${utmSource.trim()}|${utmCampaign.trim()}|${adId.trim()}`;
  const hash = fnv1a32(seed || 'orient:direct');
  const hexTag = hash.toString(16).toUpperCase().padStart(8, '0').slice(0, 6);
  const accent = resolveBadgeAccent(utmSource, hash);

  // 5x5 vertically mirrored geometric identicon cells (15 deterministic bits)
  const cells: Array<{ x: number; y: number; active: boolean }> = [];
  for (let row = 0; row < 5; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      const bitIndex = row * 3 + col;
      const active = ((hash >>> bitIndex) & 1) === 1;
      cells.push({ x: col, y: row, active });
      if (col < 2) {
        cells.push({ x: 4 - col, y: row, active });
      }
    }
  }

  const sourceLabel = truncateText(utmSource, 12).toUpperCase();
  const adLabel = truncateText(adId || utmCampaign, 18);

  return (
    <svg
      viewBox="0 0 218 54"
      width={218}
      height={54}
      role="img"
      aria-label={`Deterministic attribution tag ${hexTag} for source ${utmSource || 'direct'} and ad ${adId || 'none'}`}
      style={{ display: 'block', flexShrink: 0 }}
    >
      {/* Architectural obsidian badge shell */}
      <rect
        x={0.5}
        y={0.5}
        width={217}
        height={53}
        rx={10}
        fill="var(--bg-obsidian)"
        stroke="var(--border-dark)"
        strokeWidth={1}
      />

      {/* Left vertical accent bar */}
      <rect
        x={6}
        y={9}
        width={3}
        height={36}
        rx={1.5}
        fill={accent.stroke}
      />

      {/* Deterministic 5x5 symmetric geometric matrix */}
      <g transform="translate(17, 12)">
        <rect
          x={-3}
          y={-3}
          width={36}
          height={36}
          rx={6}
          fill="var(--bg-obsidian-elevated)"
          stroke="var(--border-dark)"
          strokeWidth={1}
        />
        {cells.map((cell, idx) => (
          <rect
            key={idx}
            x={cell.x * 6 + 1}
            y={cell.y * 6 + 1}
            width={4.5}
            height={4.5}
            rx={1.1}
            fill={cell.active ? accent.stroke : 'rgba(255, 255, 255, 0.08)'}
          />
        ))}
      </g>

      {/* Monospace tag metadata */}
      <text
        x={62}
        y={21}
        fill="var(--ink-on-dark)"
        fontFamily="var(--font-mono)"
        fontSize={10}
        fontWeight={600}
        letterSpacing="0.06em"
      >
        {sourceLabel}
      </text>

      <text
        x={206}
        y={21}
        textAnchor="end"
        fill={accent.stroke}
        fontFamily="var(--font-mono)"
        fontSize={9.5}
        fontWeight={600}
      >
        #{hexTag}
      </text>

      <line
        x1={62}
        y1={28}
        x2={206}
        y2={28}
        stroke="var(--border-dark)"
        strokeWidth={1}
      />

      <text
        x={62}
        y={41}
        fill="var(--ink-on-dark-muted)"
        fontFamily="var(--font-mono)"
        fontSize={9.5}
      >
        {adLabel}
      </text>
    </svg>
  );
}

export function LiveAdLinkCard({ origin }: LiveAdLinkCardProps) {
  const uid = useId();
  const [utmSource, setUtmSource] = useState<string>(CAMPAIGN_PRESETS[0].utm_source);
  const [utmCampaign, setUtmCampaign] = useState<string>(CAMPAIGN_PRESETS[0].utm_campaign);
  const [adId, setAdId] = useState<string>(CAMPAIGN_PRESETS[0].ad_id);
  const [linkToQuiz, setLinkToQuiz] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const resolvedOrigin = useMemo(() => {
    const raw =
      origin && origin.trim().length > 0
        ? origin.trim()
        : typeof window !== 'undefined' && window.location.origin
          ? window.location.origin
          : 'https://orientsleep.com';
    return raw.replace(/\/+$/, '');
  }, [origin]);

  const generatedUrl = useMemo(() => {
    const params = new URLSearchParams();
    const src = utmSource.trim();
    const camp = utmCampaign.trim();
    const ad = adId.trim();
    if (src) params.set('utm_source', src);
    if (camp) params.set('utm_campaign', camp);
    if (ad) params.set('ad_id', ad);
    const qs = params.toString();
    const basePath = linkToQuiz ? '/quiz' : '/';
    return qs ? `${resolvedOrigin}${basePath}?${qs}` : `${resolvedOrigin}${basePath}`;
  }, [resolvedOrigin, utmSource, utmCampaign, adId, linkToQuiz]);

  const activePresetId = useMemo(() => {
    const match = CAMPAIGN_PRESETS.find(
      (p) =>
        p.utm_source === utmSource.trim() &&
        p.utm_campaign === utmCampaign.trim() &&
        p.ad_id === adId.trim(),
    );
    return match ? match.id : null;
  }, [utmSource, utmCampaign, adId]);

  function applyPreset(preset: CampaignPreset) {
    setUtmSource(preset.utm_source);
    setUtmCampaign(preset.utm_campaign);
    setAdId(preset.ad_id);
    setCopied(false);
  }

  async function handleCopy() {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(generatedUrl);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = generatedUrl;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
      }, 2000);
    } catch {
      setCopied(false);
    }
  }

  const cardStyle: CSSProperties = {
    background: 'var(--bg-surface)',
    border: '1px solid var(--border-stone)',
    borderRadius: 'var(--radius-md)',
    padding: 18,
    display: 'flex',
    flexDirection: 'column',
    gap: 16,
    fontFamily: 'var(--font-sans)',
    color: 'var(--ink-primary)',
  };

  const labelStyle: CSSProperties = {
    fontFamily: 'var(--font-mono)',
    fontSize: 10.5,
    fontWeight: 600,
    letterSpacing: '0.06em',
    textTransform: 'uppercase',
    color: 'var(--ink-muted)',
  };

  const inputStyle: CSSProperties = {
    width: '100%',
    height: 36,
    padding: '0 11px',
    borderRadius: 'var(--radius-sm)',
    border: '1px solid var(--border-stone)',
    background: 'var(--bg-linen)',
    color: 'var(--ink-primary)',
    fontFamily: 'var(--font-mono)',
    fontSize: 12,
    outline: 'none',
    transition: 'border-color 140ms var(--ease-serene), background 140ms var(--ease-serene)',
  };

  const srcInputId = `${uid}-utm-source`;
  const campInputId = `${uid}-utm-campaign`;
  const adInputId = `${uid}-ad-id`;

  return (
    <section style={cardStyle} aria-label="Test Ad Link Builder">
      {/* Header Row with Deterministic SVG Tag Badge */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 14,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 10.5,
              letterSpacing: '0.08em',
              textTransform: 'uppercase',
              color: 'var(--ink-muted)',
            }}
          >
            LIVE ATTRIBUTION SANDBOX
          </span>
          <h3
            style={{
              margin: 0,
              fontSize: 15,
              fontWeight: 600,
              letterSpacing: '-0.015em',
              color: 'var(--ink-primary)',
            }}
          >
            Test Ad Link Builder
          </h3>
          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-secondary)' }}>
            Select an Orient Sleep campaign preset or customize UTM parameters to launch a live attributed funnel session.
          </p>
        </div>

        <DeterministicTagBadge
          utmSource={utmSource}
          utmCampaign={utmCampaign}
          adId={adId}
        />
      </div>

      {/* Campaign Presets */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
        <span style={labelStyle}>Orient Sleep Campaign Presets</span>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 6,
          }}
          role="group"
          aria-label="Orient Sleep campaign presets"
        >
          {CAMPAIGN_PRESETS.map((preset) => {
            const isActive = activePresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={isActive}
                onClick={() => applyPreset(preset)}
                style={{
                  padding: '6px 12px',
                  borderRadius: 'var(--radius-pill)',
                  border: isActive
                    ? '1px solid var(--bg-obsidian)'
                    : '1px solid var(--border-stone)',
                  background: isActive ? 'var(--bg-obsidian)' : 'var(--bg-linen)',
                  color: isActive ? 'var(--ink-on-dark)' : 'var(--ink-secondary)',
                  fontFamily: 'var(--font-sans)',
                  fontSize: 12,
                  fontWeight: isActive ? 600 : 500,
                  cursor: 'pointer',
                  transition: 'all 150ms var(--ease-serene)',
                }}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Custom Attribution Parameter Fields */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <label htmlFor={srcInputId} style={labelStyle}>
            utm_source
          </label>
          <input
            id={srcInputId}
            type="text"
            value={utmSource}
            onChange={(e) => {
              setUtmSource(e.target.value);
              setCopied(false);
            }}
            onBlur={() => setUtmSource((v) => v.trim())}
            placeholder="e.g. instagram"
            style={inputStyle}
          />
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <label htmlFor={campInputId} style={labelStyle}>
            utm_campaign
          </label>
          <input
            id={campInputId}
            type="text"
            value={utmCampaign}
            onChange={(e) => {
              setUtmCampaign(e.target.value);
              setCopied(false);
            }}
            onBlur={() => setUtmCampaign((v) => v.trim())}
            placeholder="e.g. couple-cold-war"
            style={inputStyle}
          />
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <label htmlFor={adInputId} style={labelStyle}>
            ad_id
          </label>
          <input
            id={adInputId}
            type="text"
            value={adId}
            onChange={(e) => {
              setAdId(e.target.value);
              setCopied(false);
            }}
            onBlur={() => setAdId((v) => v.trim())}
            placeholder="e.g. reel-04"
            style={inputStyle}
          />
        </div>
      </div>

      {/* Deep-link toggle */}
      <label
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 8,
          fontSize: 12.5,
          color: 'var(--ink-secondary)',
          width: 'fit-content',
          cursor: 'pointer',
        }}
      >
        <input
          type="checkbox"
          checked={linkToQuiz}
          onChange={(e) => {
            setLinkToQuiz(e.target.checked);
            setCopied(false);
          }}
        />
        <span>Deep-link directly into /quiz (skip storefront landing)</span>
      </label>

      {/* Generated URL Preview + Action Bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
          padding: '10px 12px',
          borderRadius: 'var(--radius-sm)',
          background: 'var(--bg-linen)',
          border: '1px solid var(--border-stone)',
        }}
      >
        <code
          style={{
            flex: '1 1 260px',
            minWidth: 0,
            fontFamily: 'var(--font-mono)',
            fontSize: 12,
            color: 'var(--accent-glacier)',
            wordBreak: 'break-all',
            lineHeight: 1.45,
          }}
        >
          {generatedUrl}
        </code>

        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 8,
            flexShrink: 0,
            flexWrap: 'wrap',
          }}
        >
          <button
            type="button"
            onClick={handleCopy}
            aria-live="polite"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              height: 34,
              padding: '0 12px',
              borderRadius: 'var(--radius-sm)',
              border: copied
                ? '1px solid var(--accent-emerald)'
                : '1px solid var(--border-stone)',
              background: copied ? 'var(--accent-emerald-soft)' : 'var(--bg-surface)',
              color: copied ? 'var(--accent-emerald)' : 'var(--ink-primary)',
              fontFamily: 'var(--font-sans)',
              fontSize: 12.5,
              fontWeight: 500,
              cursor: 'pointer',
              transition: 'all 150ms var(--ease-serene)',
            }}
          >
            {copied ? (
              <svg
                width={13}
                height={13}
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M3.25 8.5L6.5 11.75L12.75 4.5"
                  stroke="currentColor"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            ) : (
              <svg
                width={13}
                height={13}
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
              >
                <rect
                  x={5.25}
                  y={5.25}
                  width={8}
                  height={8}
                  rx={1.75}
                  stroke="currentColor"
                  strokeWidth={1.5}
                />
                <path
                  d="M10.75 5.25V3.5C10.75 2.81 10.19 2.25 9.5 2.25H3.5C2.81 2.25 2.25 2.81 2.25 3.5V9.5C2.25 10.19 2.81 10.75 3.5 10.75H5.25"
                  stroke="currentColor"
                  strokeWidth={1.5}
                  strokeLinecap="round"
                />
              </svg>
            )}
            <span>{copied ? 'Copied' : 'Copy URL'}</span>
          </button>

          <a
            href={generatedUrl}
            target="_blank"
            rel="noopener noreferrer"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              height: 34,
              padding: '0 14px',
              borderRadius: 'var(--radius-sm)',
              border: '1px solid var(--bg-obsidian)',
              background: 'var(--bg-obsidian)',
              color: 'var(--ink-on-dark)',
              fontFamily: 'var(--font-sans)',
              fontSize: 12.5,
              fontWeight: 600,
              textDecoration: 'none',
              whiteSpace: 'nowrap',
              transition: 'opacity 150ms var(--ease-serene)',
            }}
          >
            Open Funnel in New Tab →
          </a>
        </div>
      </div>
    </section>
  );
}

export default LiveAdLinkCard;
