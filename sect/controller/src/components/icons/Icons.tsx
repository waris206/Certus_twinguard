import React from 'react';

/**
 * One icon family for the whole console: 16px box, 1.5px stroke, round caps
 * and joins, currentColor. Decorative by default (aria-hidden); the control
 * that holds the icon carries the accessible name.
 */
type IconProps = { size?: number; className?: string };

function Svg({ size = 16, className, children }: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {children}
    </svg>
  );
}

export const HomeIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.5 7.2 8 2.8l5.5 4.4M3.8 6.3v6.2c0 .55.45 1 1 1h6.4c.55 0 1-.45 1-1V6.3M6.5 13.5v-3.2c0-.55.45-1 1-1h1c.55 0 1 .45 1 1v3.2" />
  </Svg>
);
export const NetworksIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.5" />
    <path d="M2.5 8h11M8 2.5c1.5 1.6 2.3 3.4 2.3 5.5S9.500 11.900 8 13.500C6.500 11.900 5.700 10.100 5.700 8S6.500 4.100 8 2.500Z" />
  </Svg>
);
export const ConnectorIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="1.8" y="5.3" width="4.4" height="5.4" rx="1.2" />
    <rect x="9.8" y="5.3" width="4.4" height="5.4" rx="1.2" />
    <path d="M6.200 8h3.600" />
  </Svg>
);
export const ResourcesIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2.5" y="2.8" width="11" height="4.2" rx="1.2" />
    <rect x="2.5" y="9" width="11" height="4.2" rx="1.2" />
    <path d="M5 4.900h.01M5 11.100h.01" />
  </Svg>
);
export const UsersIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="5.200" r="2.600" />
    <path d="M3 13.500c.5-2.600 2.500-4 5-4s4.500 1.400 5 4" />
  </Svg>
);
export const GroupsIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="6" cy="5.800" r="2.100" />
    <path d="M1.800 13c.4-2.200 2-3.500 4.200-3.500s3.800 1.300 4.200 3.500M10.300 3.900a2 2 0 0 1 0 3.800M11.200 9.700c1.600.3 2.700 1.500 3 3.300" />
  </Svg>
);
export const PolicyIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 1.900 12.600 3.500v3.800c0 3-1.900 5-4.600 6.200C5.300 12.300 3.400 10.300 3.400 7.300V3.500L8 1.900Z" />
    <path d="m6 7.900 1.500 1.500 2.700-2.800" />
  </Svg>
);
export const DevicesIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2.200" y="3.200" width="11.600" height="7.600" rx="1.300" />
    <path d="M1.500 13.300h13" />
  </Svg>
);
export const ActivityIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M1.800 8h3l1.600-4.500 3.200 9L11.200 8h3" />
  </Svg>
);
export const SearchIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="7" cy="7" r="4.500" />
    <path d="m10.400 10.400 3.300 3.300" />
  </Svg>
);
export const PlusIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 3v10M3 8h10" />
  </Svg>
);
export const ChevronRightIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m6 3.500 4.500 4.500L6 12.500" />
  </Svg>
);
export const ChevronDownIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m3.500 6 4.500 4.500L12.500 6" />
  </Svg>
);
export const CheckIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m3 8.500 3.200 3.200L13 4.800" />
  </Svg>
);
export const MenuIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.500 4.500h11M2.500 8h11M2.500 11.500h11" />
  </Svg>
);
export const CloseIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m3.500 3.500 9 9M12.500 3.500l-9 9" />
  </Svg>
);
export const EditIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9.800 3.300 12.700 6.200M2.800 13.200l.5-3 7-7 2.500 2.500-7 7-3 .5Z" />
  </Svg>
);
export const TrashIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.500 4.200h11M6.200 4.200V2.800h3.600v1.400M3.800 4.200l.6 8.100c.1.600.5 1 1.100 1h5c.6 0 1-.4 1.100-1l.6-8.100" />
  </Svg>
);
export const InfoIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.800" />
    <path d="M8 7.300v3.400M8 5.200h.01" />
  </Svg>
);
export const AlertIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.800" />
    <path d="M8 4.900v3.600M8 10.800h.01" />
  </Svg>
);
export const CheckCircleIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.800" />
    <path d="m5.500 8.200 1.800 1.800 3.300-3.600" />
  </Svg>
);
