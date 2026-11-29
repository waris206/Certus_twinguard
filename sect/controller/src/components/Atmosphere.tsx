/** Fixed, inert, CSS-only night sky behind the app: drifting blobs, a fine grid, a few stars. */
export default function Atmosphere() {
  return (
    <div className="atmos" aria-hidden="true">
      <div className="atmos-blob atmos-blob-a" />
      <div className="atmos-blob atmos-blob-b" />
      <div className="atmos-blob atmos-blob-c" />
      <div className="atmos-grid" />
      <div className="atmos-stars"><i /><i /></div>
    </div>
  );
}
