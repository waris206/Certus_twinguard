import Link from 'next/link';
import CertusLogo from '@/components/CertusLogo';

export function SidebarHeader() {
  return (
    <div className="flex h-[68px] shrink-0 items-center px-5">
      <Link href="/" aria-label="Certus home" className="rounded-xl">
        <CertusLogo width={104} height={36} />
      </Link>
    </div>
  );
}
