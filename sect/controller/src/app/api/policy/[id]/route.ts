import { NextResponse } from "next/server";
import { options } from "@/app/api/auth/[...nextauth]/options";
import { getServerSession } from "next-auth/next"
import * as policyStore from "@/utils/policyStore";
import { clientSideEditAccess } from "@/utils/userEditAccess";
import { logAudit } from "@/utils/auditLog";

export const PUT = async (req: Request, { params } : { params: { id: string } }) => {
    try {
        const session = await getServerSession(options);
        const ownRole = session?.user?.role;
        if (!ownRole || !clientSideEditAccess(ownRole)) {
            logAudit('warn', session?.user?.email || 'anonymous', 'policy.unauthorized', 'Blocked unauthorized policy update attempt');
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        try {
            const policyId = params.id;
            const { name, description, type, ids, resourceIds } = await req.json();

            const policy = await policyStore.update(policyId, { name, description, type, ids, resourceIds });
            if (!policy) {
                return NextResponse.json({ error: "Policy not found" }, { status: 404 });
            }

            logAudit('info', session?.user?.email || 'unknown', 'policy.update', `Updated policy "${name}"`);
            return NextResponse.json({ policy });
        }
        catch (err) {
            if (err instanceof policyStore.StaleRevisionError) {
                return NextResponse.json({ error: "Policy was modified concurrently" }, { status: 409 });
            }
            return NextResponse.json({ error: "Invalid Request" }, { status: 400 });
        }
    }
    catch (err) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
}

export const DELETE = async (req: Request, { params } : { params: { id: string } }) => {
    try {
        const session = await getServerSession(options);
        const ownRole = session?.user?.role;
        if (!ownRole || !clientSideEditAccess(ownRole)) {
            logAudit('warn', session?.user?.email || 'anonymous', 'policy.unauthorized', 'Blocked unauthorized policy delete attempt');
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        try {
            const policyId = params.id;
            const deleted = await policyStore.remove(policyId);
            if (!deleted) {
                return NextResponse.json({ error: "Policy not found" }, { status: 404 });
            }

            logAudit('info', session?.user?.email || 'unknown', 'policy.delete', `Deleted policy ${policyId}`);
            return NextResponse.json({ deleted: true, id: policyId });
        }
        catch (err) {
            return NextResponse.json({ error: "Invalid Request" }, { status: 400 });
        }
    }
    catch (err) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
}
