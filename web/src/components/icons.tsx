import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement>;

function base(props: IconProps) {
  return {
    width: 16,
    height: 16,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
    focusable: false,
    ...props,
  };
}

export function IconUndo(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M8 5 3.5 9.5 8 14" />
      <path d="M3.5 9.5h9a4.5 4.5 0 0 1 0 9H9" />
    </svg>
  );
}

export function IconRedo(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="m16 5 4.5 4.5L16 14" />
      <path d="M20.5 9.5h-9a4.5 4.5 0 0 0 0 9H15" />
    </svg>
  );
}

export function IconOpen(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z" />
    </svg>
  );
}

export function IconDownload(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 4v12" />
      <path d="m7.5 11.5 4.5 4.5 4.5-4.5" />
      <path d="M4 16v3.5h16V16" />
    </svg>
  );
}

export function IconPlus(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

export function IconBolt(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M13 3 5 13.5h5.5L9.5 21l8-10.5h-5.5L13 3z" />
    </svg>
  );
}

export function IconTrash(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M4 7h16" />
      <path d="M9 7V4.5h6V7" />
      <path d="m6 7 1 13h10l1-13" />
      <path d="M10 11v5M14 11v5" />
    </svg>
  );
}

export function IconReset(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M4 5v5h5" />
      <path d="M4.6 14a8 8 0 1 0 1.6-7" />
    </svg>
  );
}

export function IconCheck(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="m5 12.5 4.5 4.5L19 6.5" />
    </svg>
  );
}

export function IconX(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  );
}

export function IconAlert(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 4 2.8 20h18.4L12 4Z" />
      <path d="M12 9.5v5M12 17.5v.5" />
    </svg>
  );
}

export function IconLink(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M9.5 14.5 14.5 9.5" />
      <path d="M7.5 16.5 5.8 18.2a3.6 3.6 0 0 1-5-5l3.4-3.4a3.6 3.6 0 0 1 5 0" transform="translate(3 -1)" />
      <path d="m16.5 7.5 1.7-1.7a3.6 3.6 0 0 1 5 5l-3.4 3.4a3.6 3.6 0 0 1-5 0" transform="translate(-3 1)" />
    </svg>
  );
}

export function IconSearch(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="m15.4 15.4 5.1 5.1" />
    </svg>
  );
}

export function IconZoomIn(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="m15.4 15.4 5.1 5.1" />
      <path d="M10.5 7.5v6M7.5 10.5h6" />
    </svg>
  );
}

export function IconZoomOut(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="m15.4 15.4 5.1 5.1" />
      <path d="M7.5 10.5h6" />
    </svg>
  );
}

/** A downward chevron, for a menu that opens below. */
export function IconChevronDown(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="m6 9.5 6 6 6-6" />
    </svg>
  );
}

export function IconChevronUp(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="m6 14.5 6-6 6 6" />
    </svg>
  );
}

export function IconChevronLeft(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="m14.5 6-6 6 6 6" />
    </svg>
  );
}

export function IconChevronRight(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="m9.5 6 6 6-6 6" />
    </svg>
  );
}

/** The unsorted mark: an up and a down chevron, a quiet ↕. */
export function IconSort(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="m7.5 10 4.5-4.5 4.5 4.5" />
      <path d="m7.5 14 4.5 4.5 4.5-4.5" />
    </svg>
  );
}

export function Logo(props: IconProps) {
  return (
    <svg
      width={30}
      height={30}
      viewBox="0 0 30 30"
      fill="none"
      aria-hidden
      focusable={false}
      {...props}
    >
      <rect x="1.2" y="1.2" width="27.6" height="27.6" rx="1" stroke="currentColor" strokeWidth="1.4" />
      <rect x="5" y="6" width="7" height="7" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="21" cy="9.5" r="3.6" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="8.5" cy="21" r="3.3" fill="currentColor" />
      <path d="M12 9.5h5.4M9 13v4.7" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

export function IconSun(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M19.1 4.9l-1.8 1.8M6.7 17.3l-1.8 1.8" />
    </svg>
  );
}

export function IconMoon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5Z" />
    </svg>
  );
}

export function IconMonitor(props: IconProps) {
  return (
    <svg {...base(props)}>
      <rect x="3" y="4.5" width="18" height="12" rx="1.5" />
      <path d="M9 20h6M12 16.5V20" />
    </svg>
  );
}

export function IconPencil(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3Z" />
      <path d="m14.5 5.5 3 3" />
    </svg>
  );
}

/** A branch of three people: the Pedigree workspace. */
export function IconPedigree(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="4.8" r="2.2" />
      <path d="M12 7v4.2M12 11.2 6.5 14.6v3.2M12 11.2l5.5 3.4v3.2" />
      <circle cx="6.5" cy="19.4" r="2.2" />
      <circle cx="17.5" cy="19.4" r="2.2" />
    </svg>
  );
}

/** A double helix: the Genomics workspace. */
export function IconDna(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M8 3c0 5 8 5 8 9s-8 4-8 9" />
      <path d="M16 3c0 5-8 5-8 9s8 4 8 9" />
      <path d="M8.8 7.2h6.4M8.8 16.8h6.4" />
    </svg>
  );
}

/** Two parents above a child: the Inheritance workspace. */
export function IconInheritance(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="7.5" cy="5.6" r="2.1" />
      <circle cx="16.5" cy="5.6" r="2.1" />
      <path d="M7.5 7.7v2.3h9V7.7M12 10v5.2" />
      <circle cx="12" cy="17.8" r="2.2" />
    </svg>
  );
}

export function IconUpload(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 16V4" />
      <path d="m7.5 8.5 4.5-4.5 4.5 4.5" />
      <path d="M4 16v3.5h16V16" />
    </svg>
  );
}

export function IconInfo(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5" />
      <path d="M12 7.6v.4" />
    </svg>
  );
}
