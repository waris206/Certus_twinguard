type CertusLogoProps = {
  width: number;
  height: number;
};

// Both files are rendered; the --logo-on-* tokens in globals.css show the one that suits the theme.
export default function CertusLogo({ width, height }: CertusLogoProps) {
  return (
    <>
      <img
        src="/images/certuslogo-dark.svg"
        width={width}
        height={height}
        alt="Certus"
        className="certus-logo-dark"
      />
      <img
        src="/images/certuslogo-light.svg"
        width={width}
        height={height}
        alt="Certus"
        className="certus-logo-light"
      />
    </>
  );
}
