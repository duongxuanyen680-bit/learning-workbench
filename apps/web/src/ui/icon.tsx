import type { SVGProps } from "react";

const ICONS = {
  book: "M12 6Q8 3 2 4v15q6-1 10 2 4-3 10-2V4q-6-1-10 2v15M5 8l4 1m-4 3 4 1m6 0 4-4",
  sliders: "M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z",
  grip: "M9 5v.5M15 5v.5M9 12v.5M15 12v.5M9 19v.5M15 19v.5",
  favorites: "m12 3 2.9 5.9 6.5 1-4.7 4.5 1.1 6.5-5.8-3-5.8 3 1.1-6.5-4.7-4.5 6.5-1Z",
  tree: "M4 3v15h6M4 7h6m1-3h9v6h-9Zm0 11h9v6h-9Z",
  rail: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM9 4v16M6 8v.25M6 12v.25M6 16v.25",
  blank: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2Z",
  right: "m9 6 6 6-6 6",
  left: "m15 6-6 6 6 6",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  back: "M14.5 5.5 8 12l6.5 6.5",
  forward: "M9.5 5.5 16 12l-6.5 6.5",
  sidebar: "M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM9.5 5v14",
  search: "M17.4 10.2a7.2 7.2 0 1 1-14.4 0 7.2 7.2 0 0 1 14.4 0Zm-2 5.2L21 21",
  today: "M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2Zm2-3v6m10-6v6M3 10h18m-13 5 2.5 2.5 5-5",
  skills: "m3 7 9-4.5L21 7l-9 4.5L3 7Zm0 5 9 4.5 9-4.5M3 17l9 4.5 9-4.5",
  weak: "M21.5 12a9.5 9.5 0 1 1-9.5-9.5M17 12a5 5 0 1 1-5-5m0 5 6-6m0 0V3l3-1v3l-3 1",
  trend: "M3 3v17h18M6.5 14l4.5-5 3.5 3L21 5m-5 0h5v5",
  library: "M6 3h13v18H6q-2 0-2-2V5q0-2 2-2Zm2 0v18m4-13h4m-4 4h3",
  files: "M3 7V5q0-1 1-1h6l3 3h7q1 0 1 1v11q0 1-1 1H4q-1 0-1-1V7Zm0 3h18",
  html: "M4 3h16q2 0 2 2v11q0 1-2 1H4q-2 0-2-1V5q0-2 2-2Zm8 14v4m-5 0h10M9 7l-3 3 3 3m6-6 3 3-3 3",
  page: "M5 3q0-1 1-1h8l5 5v14q0 1-1 1H6q-1 0-1-1ZM14 2v6h5M9 12h6m-6 4h5",
  settings: "M10 2h4l.8 2.5 2.1.9 2.4-1.1 2.5 3.6-1.9 2V14l1.9 2.1-2.5 3.6-2.4-1.1-2.1.9L14 22h-4l-.8-2.5-2.1-.9-2.4 1.1L2.2 16l1.9-2.1V10L2.2 8l2.5-3.7 2.4 1.1 2.1-.9L10 2Zm5.4 10a3.4 3.4 0 1 1-6.8 0 3.4 3.4 0 0 1 6.8 0Z",
  trash: "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  subjects: "M3 4h7v7H3Zm11 0h7v7h-7ZM3 15h7v6H3Zm11 0h7v6h-7Z",
  moon: "M21 14A9.4 9.4 0 0 1 10 3a9.4 9.4 0 1 0 11 11Z",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19m0-14-1.5 1.5m-11 11L5 19",
  refresh: "M20 4v6h-6M4 20v-6h6M20 10A8 8 0 0 0 5 8m-1 6a8 8 0 0 0 15 2",
  db: "M20 6c0 4-16 4-16 0s16-4 16 0Zm0 0v6M4 6v12c0 1.8 4 3 8 3M4 12q1 3 9 3m2 3 2.5 2.5L22 15",
  flag: "M5 22V4c5-5 10 5 15 0v10c-5 5-10-5-15 0",
  card: "M5 7h15q1 0 1 1v11q0 1-1 1H5q-2 0-2-1V8q0-1 2-1Zm2-4h10M8 12h8m-8 4h4",
  circle: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Z",
  tick: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM8 12l3 3 5-6",
  close: "M6 6l12 12M18 6 6 18",
  uncertain: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM8 12h8",
  miss: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM9 9l6 6m0-6-6 6",
  list: "M9 5h12M9 12h12M9 19h12M3 5h1m-1 7h1m-1 7h1",
  streak: "M12 2c1 4-5 7-4 11-2-1-2-3-2-4-6 9 1 13 6 13s10-4 8-11c-.5-2-2-4-3-5 0 2-.5 3-1 4 0-3-2-7-4-8Z",
  math: "M2 13h3l3 7 5-16h9m-6 7 6 7m-6 0 6-7",
  expand: "M3 9V4h5m8 0h5v5M3 15v5h5m8 0h5v-5",
  shrink: "M8 3v6H3m18 0h-5V3M3 15h5v6m8 0v-6h5",
  enter: "M20 5v10H4m5-5-5 5 5 5",
  home: "M3 11 12 3l9 8v10h-6v-7H9v7H3Z",
  convert: "M7 7h10M14 4l3 3-3 3M17 17H7M10 14l-3 3 3 3",
  color: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z M12 3.5v17",
  icon: "M12 3.5l2.2 4.6 5 .7-3.6 3.5.9 5.1L12 15.8 7.5 17.4l.9-5.1L4.8 8.8l5-.7L12 3.5Z",
  star: "M12 4l2 4.4 4.8.6-3.5 3.3.9 4.8L12 15.2 7.8 17.1l.9-4.8L5.2 9l4.8-.6L12 4Z",
  rename: "M4 20h4l10-10-4-4L4 16v4Z",
  tab: "M6 6h8l4 4v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Z",
  preview: "M4 6h16v12H4V6Z M14 6v12",
  link: "M10 13a4 4 0 0 0 6 0l2-2a4 4 0 0 0-6-6l-1 1 M14 11a4 4 0 0 0-6 0l-2 2a4 4 0 0 0 6 6l1-1",
  copy: "M8 8h10v12H8V8Z M6 16H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1",
  move: "M5 12h14M13 6l6 6-6 6",
  check: "M5 12.5 9.2 17 19 7",
  bookmark: "M7 4h10a1 1 0 0 1 1 1v15l-6-3-6 3V5a1 1 0 0 1 1-1Z",
  note: "M7 3.5h7l5 5V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z M14 3.5V9h5",
  plus: "M12 6v12M6 12h12",
};

export type IconId = keyof typeof ICONS;

export function Icon({ id, size = 16, ...svg }: { id: IconId; size?: number } & Omit<SVGProps<SVGSVGElement>, "id">) {
  return (
    <svg className="icon" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" {...svg}>
      <path d={ICONS[id]} />
    </svg>
  );
}

const GRIPS = {
  row: { size: 14, radius: 1.2, columns: [9, 15], rows: [8, 12, 16] },
  card: { size: 16, radius: 1.7, columns: [9, 15], rows: [7, 12, 17] },
  page: { size: 24, radius: 1.8, columns: [8.5, 15.5], rows: [6.5, 12, 17.5] },
};

/** 拖动把手的六个点。 */
export function Grip({ size }: { size: keyof typeof GRIPS }) {
  const grip = GRIPS[size];
  return (
    <svg className="grip" viewBox="0 0 24 24" width={grip.size} height={grip.size} aria-hidden="true">
      {grip.rows.flatMap((cy) => grip.columns.map((cx) => <circle key={`${cx} ${cy}`} cx={cx} cy={cy} r={grip.radius} />))}
    </svg>
  );
}

export function Dots() {
  return (
    <svg className="grip" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      {[6, 12, 18].map((cx) => <circle key={cx} cx={cx} cy="12" r="1.3" />)}
    </svg>
  );
}
