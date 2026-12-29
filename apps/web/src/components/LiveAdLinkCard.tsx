import { useEffect, useMemo, useRef, useState } from 'react';

const PRESETS = [
  { label: 'Google Search', source: 'google', campaign: 'sleep-disruption-test', ad: 'search-hsat-01' },
  { label: 'IG Cooler Nights', source: 'instagram', campaign: 'cooler-nights', ad: 'reel-04' },
  { label: 'IG Menopause', source: 'instagram', campaign: 'menopause-relief', ad: 'carousel-02' },
  { label: 'TikTok 3 AM', source: 'tiktok', campaign: '3am-wakeup', ad: 'creator-03' },
  { label: 'YouTube Review', source: 'youtube', campaign: 'wearable-vs-patch', ad: 'review-01' },
] as const;

export function LiveAdLinkCard({ origin }: { origin?: string }) {
  const [source, setSource] = useState('google');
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
    if (campaign.trim()) p.set('utm_campaign', campaign.trim());
    if (adId.trim()) p.set('ad_id', adId.trim());
    const qs = p.toString();
    return qs ? `${base}/?${qs}` : `${base}/`;
  }, [origin, source, campaign, adId]);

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
              campaign.trim() === p.campaign &&
              adId.trim() === p.ad;
            return (
              <button
                key={p.ad}
                type="button"
                className="ci-btn-silver ci-btn-xs"
                data-active={active}
                aria-pressed={active}
                onClick={() => {
                  setSource(p.source);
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
      <div className="ci-ad-inputs">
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
