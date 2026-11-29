import { NextResponse } from "next/server";
import { connectDB } from "@/utils/db";
import { AccessRequest } from "@/models/accessRequest";
import { User } from "@/models/user";
import { getIP } from "@/utils/ipPool";
import { getServerSession } from "next-auth";
import { options } from "@/app/api/auth/[...nextauth]/options";
import { clientSideEditAccess } from "@/utils/userEditAccess";
import { logAudit } from "@/utils/auditLog";

const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Public: submit a request for access. Creates a pending AccessRequest that an
// admin later approves. Intentionally does not create a User (no IP allocated).
export const POST = async (req: Request) => {
    try {
        const { email, name, reason } = await req.json();
        if (!email || typeof email !== 'string' || !emailRe.test(email)) {
            return NextResponse.json({ error: "A valid email is required" }, { status: 400 });
        }
        await connectDB();

        // Don't reveal whether the account already exists; respond success either way.
        const existingUser = await User.findOne({ email });
        const existingReq = await AccessRequest.findOne({ email });
        if (!existingUser && !existingReq) {
            await AccessRequest.create({ email, name: name || '', reason: reason || '' });
            logAudit('info', email, 'access.request', `Access requested by ${email}`);
        }
        return NextResponse.json({ ok: true });
    }
    catch (err) {
        return NextResponse.json({ error: "Invalid Request" }, { status: 400 });
    }
}

// Admin: list pending access requests.
export const GET = async () => {
    try {
        const session = await getServerSession(options);
        const role = session?.user?.role;
        if (!role || !clientSideEditAccess(role)) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }
        await connectDB();
        const requests = await AccessRequest.find({}).sort({ createdAt: -1 }).lean();
        return NextResponse.json({ requests });
    }
    catch (err) {
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}

// Admin: approve (create the user + allocate IP) or deny (discard) a request.
export const DELETE = async (req: Request) => {
    try {
        const session = await getServerSession(options);
        const role = session?.user?.role;
        if (!role || !clientSideEditAccess(role)) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }
        const { email, action } = await req.json();
        if (!email || !['approve', 'deny'].includes(action)) {
            return NextResponse.json({ error: "Invalid Request" }, { status: 400 });
        }
        await connectDB();
        const request = await AccessRequest.findOne({ email });
        if (!request) {
            return NextResponse.json({ error: "Request not found" }, { status: 404 });
        }

        if (action === 'approve') {
            const alreadyUser = await User.findOne({ email });
            if (!alreadyUser) {
                const ip = await getIP();
                if (!ip) {
                    return NextResponse.json({ error: "No IP available from pool" }, { status: 503 });
                }
                await User.create({
                    _id: email,
                    email,
                    name: request.name || email.split('@')[0] || '',
                    role: "member",
                    status: true,
                    ip,
                    groups: [],
                });
            }
            logAudit('info', session?.user?.email || 'unknown', 'access.approve', `Approved access for ${email}`);
        } else {
            logAudit('info', session?.user?.email || 'unknown', 'access.deny', `Denied access for ${email}`);
        }

        await AccessRequest.deleteOne({ email });
        return NextResponse.json({ ok: true });
    }
    catch (err) {
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
