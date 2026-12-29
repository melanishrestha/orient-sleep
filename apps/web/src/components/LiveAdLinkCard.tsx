import { useEffect, useMemo, useRef, useState } from 'react';

interface AdPreset {
  readonly label: string;
  readonly source: string;
  readonly medium: string;
  readonly campaign: string;
  readonly ad: string;
}

const PRESETS: readonly AdPreset[] = [
  { label: 'Google Search', source: 'google', medium: '', campaign: 'sleep-disruption-test', ad: 'search-hsat-01' },
  { label: 'IG Cooler Nights', source: 'instagram', medium: '', campaign: 'cooler-nights', ad: 'reel-04' },
  { label: 'IG Menopause', source: 'instagram', medium: '', campaign: 'menopause-relief', ad: 'carousel-02' },
  { label: 'TikTok 3 AM', source: 'tiktok', medium: '', campaign: '3am-wakeup', ad: 'creator-03' },
  { label: 'YouTube Review', source: 'youtube', medium: '', campaign: 'wearable-vs-patch', ad: 'review-01' },
  {
    label: 'Partner Referral ($0 CAC)',
    source: 'referral',
    medium: 'partner_share',
    campaign: 'partner_invite',
    ad: 'share_rem_3am',
  },
];

export function LiveAdLinkCard({ origin }: { origin?: string }) {
  const [source, setSource] = useState('google');
  const [medium, setMedium] = useState('');
  const [campaign, setCampaign] = useState('sleep-disruption-test');
  const [adId, setAdId] = useState('search-hsat-01');
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  const builtUrl = useMemo(() => {
    const base = (
      origin || (typeof window !== 'undefined' ? window.location.origin : 'https://orientsleep.com')
    ).replace(/\/+$/, '');
    const p = new URLSearchParams();
    if (source.trim()) p.set('utm_source', source.trim());
    if (medium.trim()) p.set('utm_medium', medium.trim());
    if (campaign.trim()) p.set('utm_campaign', campaign.trim());
    if (adId.trim()) p.set('ad_id', adId.trim());
    const qs = p.toString();
    return qs ? `${base}/?${qs}` : `${base}/`;
  }, [origin, source, medium, campaign, adId]);

  useEffect(() => {
    setCopied(false);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [builtUrl]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(builtUrl);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      // ignore clipboard restrictions
    }
  };

  return (
    <section className="ci-panel">
      <div className="ci-panel-head">
        <div>
          <h3 className="ci-panel-title">Ad Link Builder</h3>
          <p className="ci-panel-sub">
            Build a tagged link to test attribution from landing through the $25 checkout.
          </p>
        </div>
        <div className="ci-preset-row">
          {PRESETS.map((p) => {
            const active =
              source.trim() === p.source &&
              medium.trim() === p.medium &&
              campaign.trim() === p.campaign &&
              adId.trim() === p.ad;
            return (
              <button
                key={`${p.source}:${p.ad}`}
                type="button"
                className="ci-btn-silver ci-btn-xs"
                data-active={active}
                aria-pressed={active}
                onClick={() => {
                  setSource(p.source);
                  setMedium(p.medium);
                  setCampaign(p.campaign);
                  setAdId(p.ad);
                }}
              >
                {p.label}
              </button>
            );
          })}
        </div>
      </div>
      <div
        className="ci-ad-inputs"
        style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(165px, 100%), 1fr))' }}
      >
        <label className="ci-field">
          <span className="mono">utm_source</span>
          <input
            className="ci-input"
            value={source}
            placeholder="google"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => setSource(e.target.value)}
          />
        </label>
        <label className="ci-field">
          <span className="mono">utm_medium</span>
          <input
            className="ci-input"
            value={medium}
            placeholder="partner_share"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => setMedium(e.target.value)}
          />
        </label>
        <label className="ci-field">
          <span className="mono">utm_campaign</span>
          <input
            className="ci-input"
            value={campaign}
            placeholder="sleep-disruption-test"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => setCampaign(e.target.value)}
          />
        </label>
        <label className="ci-field">
          <span className="mono">ad_id</span>
          <input
            className="ci-input"
            value={adId}
            placeholder="search-hsat-01"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => setAdId(e.target.value)}
          />
        </label>
      </div>
      <div className="ci-ad-output">
        <code className="mono">{builtUrl}</code>
        <div className="ci-ad-actions">
          <button type="button" className="ci-btn-silver" onClick={() => void copy()}>
            {copied ? 'Copied' : 'Copy Link'}
          </button>
          <a
            href={builtUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="ci-btn-ink"
          >
            Open Link ↗
          </a>
        </div>
      </div>
    </section>
  );
}

export default LiveAdLinkCard;
