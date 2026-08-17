/**
 * The eight Lucide glyphs the redesign uses, inlined. The app is local-first,
 * so icons are drawn here rather than pulled from a package at read time; they
 * inherit colour from the control they sit in and are hidden from assistive
 * technology, which reads the control's own label instead.
 */
export type IconName =
  | "chevron-left"
  | "chevron-right"
  | "menu"
  | "more-horizontal"
  | "search"
  | "check"
  | "x"
  | "plus";

interface IconProps {
  name: IconName;
  size?: number;
  /** 2 for the geometric glyphs (plus, check, x, dots); 1.8 elsewhere. */
  strokeWidth?: number;
}

const PATHS: Record<IconName, string> = {
  "chevron-left": '<path d="m15 18-6-6 6-6" />',
  "chevron-right": '<path d="m9 18 6-6-6-6" />',
  menu: '<path d="M4 6h16" /><path d="M4 12h16" /><path d="M4 18h16" />',
  "more-horizontal":
    '<circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /><circle cx="5" cy="12" r="1" />',
  search: '<circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" />',
  check: '<path d="M20 6 9 17l-5-5" />',
  x: '<path d="M18 6 6 18" /><path d="m6 6 12 12" />',
  plus: '<path d="M5 12h14" /><path d="M12 5v14" />',
};

export function Icon({ name, size = 16, strokeWidth = 1.8 }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      dangerouslySetInnerHTML={{ __html: PATHS[name] }}
    />
  );
}
