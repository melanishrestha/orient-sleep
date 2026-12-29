/** Decorative bar; the number it draws is always printed next to it. */
export function Meter({ value, max = 1, tone = '' }: { value: number; max?: number; tone?: '' | 'bad' | 'muted' }) {
  const share = max > 0 && Number.isFinite(value) ? Math.max(0, Math.min(1, value / max)) : 0;
  return (
    <span className="ci-bar-track" aria-hidden="true">
      <span className={`ci-bar-fill ${tone}`} style={{ width: `${share * 100}%` }} />
    </span>
  );
}
