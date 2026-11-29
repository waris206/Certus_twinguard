import { NextResponse } from "next/server";
import { options } from "@/app/api/auth/[...nextauth]/options";
import { getServerSession } from "next-auth/next"
import * as policyStore from "@/utils/policyStore";
import { clientSideEditAccess } from "@/utils/userEditAccess";
import { logAudit } from "@/utils/auditLog";

// Policies are stored in etcd (authoritative + versioned). MongoDB still owns everything else.
export const POST = async (req: Request) => {
    try {
        const session = await getServerSession(options);
        const ownRole = session?.user?.role;
        if (!ownRole || !clientSideEditAccess(ownRole)) {
            logAudit('warn', session?.user?.email || 'anonymous', 'policy.unauthorized', 'Blocked unauthorized policy create attempt');
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        try {
            const { name, description, type, ids, resourceIds } = await req.json();
            try {
                const policy = await policyStore.create({ name, description, type, ids, resourceIds });
                logAudit('info', session?.user?.email || 'unknown', 'policy.create', `Created ${type} policy "${name}"`);
                return NextResponse.json({ policy });
            }
            catch (err) {
                return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
            }
        }
        catch (err) {
            return NextResponse.json({ error: "Invalid Request" }, { status: 400 });
        }
    }
    catch (err) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
}

export const GET = async (req: Request) => {
    try {
        const policies = await policyStore.getAll();
        return NextResponse.json({ policies });
    }
    catch (err) {
        return NextResponse.json({ error: "Invalid Request" }, { status: 400 });
    }
}
