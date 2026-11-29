import { Network as NetworkType } from "@/types/network";
import { useSession } from "next-auth/react";
import { clientSideEditAccess } from "@/utils/userEditAccess";
import { EditIcon } from "@/components/icons/Icons";

export default function Network({ network, numberOfConnectors, setIsEditModalOpen, setValues }: { network: NetworkType, numberOfConnectors: number, setIsEditModalOpen: (value: boolean) => void, setValues: (value: NetworkType) => void }) {
  const { data: session } = useSession();
  const role = session?.user.role;

  const privilegeCheck = () => {
    if (!role) return false;
    return clientSideEditAccess(role);
  }

  return (
    <div className="flex items-start justify-between gap-3 rounded-2xl border border-line bg-fill p-4 transition-colors hover:border-[color:var(--edge-hot-a)]">
      <div className="min-w-0">
        <p className="truncate font-medium text-ink">{network.name}</p>
        <p className="text-secondary text-ink-2">
          {numberOfConnectors} {numberOfConnectors === 1 ? 'connector' : 'connectors'}
        </p>
        <span className="tag mt-2">{network.location}</span>
      </div>
      <button
        type="button"
        className="btn-icon -mr-2 -mt-1"
        aria-label={`Edit ${network.name}`}
        title="Edit"
        onClick={() => {
          setValues(network);
          setIsEditModalOpen(true);
        }}
        disabled={!privilegeCheck()}
      >
        <EditIcon />
      </button>
    </div>
  );
}
