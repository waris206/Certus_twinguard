// Route loader: the C of the Certus mark draws itself, then wipes out, on a loop. Pure SVG + CSS.
export default function Loading() {
  return (
    <div aria-busy="true" role="status" className="grid min-h-[50vh] place-items-center">
      <span className="sr-only">Loading</span>
      <svg width="72" height="88" viewBox="8 0 66 74" fill="none" aria-hidden="true">
        <path
          pathLength={1}
          className="loader-arc"
          d="M 61 16 A 26 26 0 1 0 61 58"
          stroke="var(--accent)"
          strokeWidth="11"
          strokeLinecap="round"
        />
        <circle cx="66" cy="13" r="3.2" fill="var(--ember)" />
      </svg>
    </div>
  );
}
