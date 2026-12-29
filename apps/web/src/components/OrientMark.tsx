export interface OrientMarkProps {
  size?: number;
  className?: string;
}

/**
 * Orient Sleep geometric brand mark:
 * Precision night crescent (outer R=8.5, inner r=7.0) paired with a 4-point Polaris north star.
 */
export function OrientMark({ size = 20, className }: OrientMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M10.03 4.13A8.5 8.5 0 1 0 19.87 13.97A7 7 0 0 1 10.03 4.13Z"
        fill="currentColor"
      />
      <path
        d="M17.3 3.2L18.2 5.8L20.8 6.7L18.2 7.6L17.3 10.2L16.4 7.6L13.8 6.7L16.4 5.8Z"
        fill="currentColor"
      />
    </svg>
  );
}

export default OrientMark;
