import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement>;

const base = {
  width: 15,
  height: 15,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true as const,
};

export function IconSpark(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M8 1.5 9.6 6.4 14.5 8 9.6 9.6 8 14.5 6.4 9.6 1.5 8 6.4 6.4Z" />
    </svg>
  );
}

export function IconSliders(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
      <circle cx="5.5" cy="4" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="10.5" cy="8" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="7" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconFunnel(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M2 3h12l-4.5 5.2v4.3l-3 1.5V8.2L2 3Z" />
    </svg>
  );
}

export function IconSteps(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M2 3.5h3.5v3h3.5v3h3.5v3H14" />
    </svg>
  );
}

export function IconUsers(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <circle cx="6.2" cy="5.5" r="2.3" />
      <path d="M2.2 13.2c.5-2.2 2.1-3.4 4-3.4s3.5 1.2 4 3.4" />
      <circle cx="11.3" cy="6.2" r="1.7" />
      <path d="M11.6 9.8c1.3.2 2.3 1.1 2.7 2.8" />
    </svg>
  );
}

export function IconShield(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M8 1.8 13 3.8v4c0 3.1-2.1 5.4-5 6.4-2.9-1-5-3.3-5-6.4v-4L8 1.8Z" />
      <path d="m5.8 8.1 1.5 1.5 3-3.2" />
    </svg>
  );
}

export function IconRefresh(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M13 8a5 5 0 1 1-1.3-3.4" />
      <path d="M13 2.5v2.8h-2.8" />
    </svg>
  );
}

export function IconDownload(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M8 2.5v7.5M5 7.3 8 10.3l3-3M2.5 12.8h11" />
    </svg>
  );
}

export function IconLock(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <rect x="3.2" y="7" width="9.6" height="6.8" rx="1.6" />
      <path d="M5.4 7V5.2a2.6 2.6 0 0 1 5.2 0V7" />
    </svg>
  );
}

export function IconArrowUpRight(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M4.5 11.5 11.5 4.5M6 4.5h5.5V10" />
    </svg>
  );
}
