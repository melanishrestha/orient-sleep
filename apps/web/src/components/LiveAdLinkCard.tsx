import { useEffect, useState } from 'react';

const PRODUCTION_ORIGIN = 'https://orientsleep.com';
const fields = [
  ['utm_source', 'google'],
  ['utm_medium', 'partner_share'],
  ['utm_campaign', 'sleep-disruption-test'],
  ['ad_id', 'search-hsat-01'],
] as const;

type Tags = Record<(typeof fields)[number][0], string>;
type AdPreset = { label: string; tags: Tags };

const PRESETS = [
  { label: 'Google Search', tags: { utm_source: 'google', utm_medium: '', utm_campaign: 'sleep-disruption-test', ad_id: 'search-hsat-01' } },
  { label: 'IG Cooler Nights', tags: { utm_source: 'instagram', utm_medium: '', utm_campaign: 'cooler-nights', ad_id: 'reel-04' } },
  { label: 'IG Menopause', tags: { utm_source: 'instagram', utm_medium: '', utm_campaign: 'menopause-relief', ad_id: 'carousel-02' } },
  { label: 'TikTok 3 AM', tags: { utm_source: 'tiktok', utm_medium: '', utm_campaign: '3am-wakeup', ad_id: 'creator-03' } },
  { label: 'YouTube Review', tags: { utm_source: 'youtube', utm_medium: '', utm_campaign: 'wearable-vs-patch', ad_id: 'review-01' } },
  { label: 'Partner Referral', tags: { utm_source: 'referral', utm_medium: 'partner_share', utm_campaign: 'partner_invite', ad_id: 'share_rem_3am' } },
] as const satisfies readonly AdPreset[];

export function LiveAdLinkCard() {
  const [tags, setTags] = useState<Tags>(PRESETS[0].tags);
  const url = new URL(PRODUCTION_ORIGIN);
  for (const [name] of fields) {
    const value = tags[name].trim();
    if (value) url.searchParams.set(name, value);
  }

  return (
    <section className="ci-card ci-ad-builder">
      <div className="ci-card-head">
        <div>
          <h3 className="ci-card-title">Ad Link Builder</h3>
          <p className="ci-card-sub">Production link · {PRODUCTION_ORIGIN}</p>
        </div>
        <div className="ci-preset-row">
          {PRESETS.map((preset) => {
            const active = fields.every(([name]) => tags[name].trim() === preset.tags[name]);
            return (
              <button
                key={preset.label}
                type="button"
                className="ci-btn-silver ci-btn-xs"
                data-active={active}
                aria-pressed={active}
                onClick={() => setTags(preset.tags)}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      </div>
      <div className="ci-ad-inputs">
        {fields.map(([name, placeholder]) => (
          <label key={name} className="ci-field">
            <span className="mono">{name}</span>
            <input
              className="ci-input"
              name={name}
              value={tags[name]}
              placeholder={placeholder}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) => setTags({ ...tags, [name]: e.target.value })}
            />
          </label>
        ))}
      </div>
      <AdLinkOutput key={url.href} href={url.href} />
    </section>
  );
}

function AdLinkOutput({ href }: { href: string }) {
  const [status, setStatus] = useState('');

  useEffect(() => {
    if (!status || status === 'Copying…') return;
    const timer = window.setTimeout(() => setStatus(''), status === 'Copied' ? 1800 : 4000);
    return () => window.clearTimeout(timer);
  }, [status]);

  async function copy() {
    setStatus('Copying…');
    try {
      await navigator.clipboard.writeText(href);
      setStatus('Copied');
    } catch {
      setStatus('Copy failed');
    }
  }

  return (
    <div className="ci-ad-output">
      <code className="mono">{href}</code>
      <div className="ci-ad-actions">
        <button type="button" className="ci-btn-silver" onClick={copy} disabled={status === 'Copying…'}>
          <span aria-live="polite">{status || 'Copy Link'}</span>
        </button>
        <a href={href} target="_blank" rel="noopener noreferrer" className="ci-btn-ink">
          Open Link ↗
        </a>
      </div>
    </div>
  );
}

export default LiveAdLinkCard;
