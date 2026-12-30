import { useEffect, useState, type ReactNode } from 'react';
import type { AdAttributionRow, TeamReport } from '../../api/types';
import {
  asRows,
  buildAdMetrics,
  channelAction,
  channelKey,
  channelStats,
  dropoffRows,
  quizCurve,
} from '../../components/insights/adMetrics';
import { FunnelShape, useStacked } from '../../components/insights/FunnelShape';
import { MetricChart } from '../../components/insights/MetricChart';
import { MetricTiles } from '../../components/insights/MetricTiles';
import { RankedBars } from '../../components/insights/RankedBars';
import { Details, NeedMore } from './Plain';
import { channelName, displayTag, fmtInt, fmtPct, hasSample, onboardingFindings, TOO_EARLY } from './shared';

interface Props {
  rep: TeamReport;
  /** Selected tile, kept by the page so it survives tab changes. */
  adSort: keyof AdAttributionRow;
  setAdSort: (sort: keyof AdAttributionRow) => void;
}

const MAX_COLUMNS = 8;

const adLink = (a: AdAttributionRow): string | null => {
  const tags = [['utm_source', a.source], ['utm_campaign', a.campaign], ['ad_id', a.ad_id]] as const;
  const source = a.source.trim().toLowerCase();
  if (!source || source === 'direct' || source === 'organic') return null;
  if (tags.some(([, value]) => displayTag(value) === 'redacted')) return null;
  const url = new URL('https://orientsleep.com');
  for (const [name, value] of tags) if (value.trim()) url.searchParams.set(name, value.trim());
  return url.href;
};

function CopyLink({ href }: { href: string }) {
  const [status, setStatus] = useState('');

  useEffect(() => {
    if (status !== 'Copied') return;
    const timer = window.setTimeout(() => setStatus(''), 1800);
    return () => window.clearTimeout(timer);
  }, [status]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(href);
      setStatus('Copied');
    } catch {
      setStatus('Copy failed');
    }
  }

  return (
    <>
      <button type="button" className="ci-btn-silver ci-btn-xs" title={href} onClick={copy}>
        <span aria-live="polite">{status || 'Copy Link'}</span>
      </button>
      {status === 'Copy failed' && (
        <input
          className="ci-input"
          aria-label="Campaign link"
          readOnly
          value={href}
          onClick={(event) => event.currentTarget.select()}
        />
      )}
    </>
  );
}

/** Numbers for whatever is selected in the chart above it. */
function Picked({ title, stats, children }: {
  title: ReactNode;
  stats: Array<readonly [string, string]>;
  children?: ReactNode;
}) {
  return (
    <div className="aq-picked">
      <span className="aq-picked-name">{title}</span>
      {stats.length > 0 && (
        <dl>
          {stats.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      )}
      {children}
    </div>
  );
}

function ShowAll({ open, count, controls, onToggle }: { open: boolean; count: number; controls: string; onToggle: () => void }) {
  return (
    <div className="ci-signals-footer">
      <button type="button" className="ci-btn-silver" aria-expanded={open} aria-controls={controls} onClick={onToggle}>
        {open ? 'Show fewer' : `Show all ${count}`}
      </button>
    </div>
  );
}

export function AcquisitionTab({ rep, adSort, setAdSort }: Props) {
  const stacked = useStacked();
  const [allChannels, setAllChannels] = useState(false);
  const [allQuestions, setAllQuestions] = useState(false);
  const [channel, setChannel] = useState<string | null>(null);
  const [stageKey, setStageKey] = useState<string | null>(null);

  const simulated = rep.scope === 'synthetic';
  const { stages, steps, onboarding_summary: ob } = rep.funnel_dropoff;
  const found = onboardingFindings(rep);

  const metrics = buildAdMetrics(rep);
  const metric = metrics.find((m) => m.id === adSort && m.chart) ?? metrics.find((m) => m.chart);
  const channels = metric?.channels ?? [];
  const listed = allChannels ? channels : channels.slice(0, MAX_COLUMNS);
  const asList = stacked || allChannels;
  let chart = metric?.chart ?? null;
  if (chart?.kind === 'bar' && metric?.channels) {
    chart = asList ? asRows(chart, listed) : {
      ...chart,
      points: chart.points.slice(0, listed.length),
      series: chart.series.map((s) => ({ ...s, values: s.values.slice(0, listed.length) })),
    };
  }
  const pickedAt = Math.max(0, listed.findIndex((a) => channelKey(a) === channel));
  const ad = listed[pickedAt];
  const href = ad && adLink(ad);
  const action = ad && channelAction(rep, ad);

  const curve = quizCurve(rep);
  const starters = stages.find((s) => s.stage_key === 'quiz_started')?.count ?? 0;
  const claimLift = ob?.heatmap_claim_lift_pp ?? 0;
  const facts: Array<[string, string]> = ob ? [
    ['Most telling question', found.high ? `${found.highName} · ${(found.high.info_gain_bits ?? 0).toFixed(3)} bits` : TOO_EARLY],
    ['Partner shares', fmtInt(ob.partner_shares_count)],
    ['Heatmap taps', fmtInt(ob.heatmap_interactions_count)],
    ...(hasSample(ob.heatmap_interactions_count, rep.kpis.quiz_completed - ob.heatmap_interactions_count) && Math.abs(claimLift) >= 0.05
      ? [['Claim rate, tapped vs not', `${claimLift > 0 ? '+' : ''}${claimLift.toFixed(1)} points`] as [string, string]] : []),
    ...((ob.preview_taps_count ?? 0) > 0 ? [['Preview taps', fmtInt(ob.preview_taps_count ?? 0)] as [string, string]] : []),
  ] : [];

  const leakAt = stages.findIndex((s, i) => i > 0 && found.leak?.label === `${stages[i - 1]!.label} → ${s.label}`);
  const chosen = stages.findIndex((s) => s.stage_key === stageKey);
  const stageAt = chosen >= 0 ? chosen : Math.max(0, leakAt);
  const stage = stages[stageAt];
  const before = stages[stageAt - 1];
  const hasVisits = rep.kpis.total_visits > 0;

  return (
    <div className="ix aq">
      <MetricTiles metrics={metrics} selected={metric?.id ?? null} onSelect={(id) => setAdSort(id as keyof AdAttributionRow)} />

      {metric && chart ? (
        <section className="ix-section" aria-label={chart.title}>
          <MetricChart
            key={metric.id}
            metric={metric}
            chart={chart}
            simulated={simulated}
            picked={ad && pickedAt}
            onPick={ad && ((i) => setChannel(channelKey(listed[i]!)))}
          />
          {ad && action && (
            <Picked
              title={<><strong><bdi>{channelName(ad.source)}</bdi></strong> <bdi>{displayTag(ad.campaign)}</bdi>{ad.ad_id !== 'none' && <> · <bdi>{displayTag(ad.ad_id)}</bdi></>}</>}
              stats={asList ? channelStats(rep, ad).filter(([label]) => label !== 'Action') : []}
            >
              <span className="aq-action"><i style={{ background: action.color }} />{action.label}</span>
              {href && <CopyLink key={href} href={href} />}
            </Picked>
          )}
          {channels.length > MAX_COLUMNS && (
            <ShowAll open={allChannels} count={channels.length} controls="ix-chart" onToggle={() => setAllChannels((v) => !v)} />
          )}
        </section>
      ) : (
        <div className="ix-empty" role="status">{simulated ? 'No visits yet' : 'No live visits yet'}</div>
      )}

      {hasVisits && (
        <section className="ix-section" aria-label="Quiz Retention">
          {curve ? (
            <MetricChart id="aq-retention" metric={{ color: '#3b82f6' }} chart={curve} simulated={simulated} />
          ) : (
            <>
              <div className="ix-head"><h2>Quiz Retention</h2></div>
              <div className="ix-empty"><NeedMore counts={[starters]} /></div>
            </>
          )}
          {curve && (
            <>
              <div id="aq-questions" className="aq-questions" hidden={!allQuestions}>
                <div className="ix-head"><h2>People Lost by Question</h2></div>
                <RankedBars rows={dropoffRows(rep)} label="People Lost by Question" />
                {facts.length > 0 && <Details context="People Lost by Question" rows={facts} />}
              </div>
              <ShowAll open={allQuestions} count={steps.length} controls="aq-questions" onToggle={() => setAllQuestions((v) => !v)} />
            </>
          )}
        </section>
      )}

      {hasVisits && stage && (
        <section className="ix-section" aria-label="Funnel">
          <div className="ix-head"><h2>Funnel</h2>{simulated && <span className="ix-fake">FAKE</span>}</div>
          <FunnelShape
            stages={stages}
            leakLabel={found.leak?.label}
            picked={stageAt}
            onPick={(i) => setStageKey(stages[i]!.stage_key)}
          />
          <Picked
            title={<strong>{stage.label}</strong>}
            stats={[
              ['Count', fmtInt(stage.count)],
              ['Of visits', stage.pct_of_visits == null ? 'n/a' : fmtPct(stage.pct_of_visits / 100)],
              ...(before ? [
                [`Of ${before.label}`, before.count > 0 && stage.step_conversion_pct != null ? fmtPct(stage.step_conversion_pct / 100) : 'n/a'] as const,
                ['Did not go on', fmtInt(Math.max(0, before.count - stage.count))] as const,
              ] : []),
            ]}
          />
        </section>
      )}
    </div>
  );
}
