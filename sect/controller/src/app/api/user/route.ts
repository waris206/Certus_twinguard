import { User } from "@/models/user";
import { NextResponse } from "next/server";
import { connectDB } from "@/utils/db";
import { options } from "@/app/api/auth/[...nextauth]/options";
import { getServerSession } from "next-auth/next"
import { checkUserEditAccess, clientSideEditAccess, isKnownRole } from "@/utils/userEditAccess";
import * as policyStore from "@/utils/policyStore";
import { deleteIP, getIP } from "@/utils/ipPool";
import { logAudit } from "@/utils/auditLog";
import bcrypt from "bcryptjs";

/**
 * A password the admin sets for a user (first password, or a reset). Optional: without one the
 * user can only sign in with Google or GitHub. Stored as a bcrypt hash, like the admin's.
 * Returns { hash } (undefined when none was given) or { error }.
 */
async function hashPassword(password: unknown): Promise<{ hash?: string; error?: string }> {
    if (password === undefined || password === null || password === '') return {};
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
        return { error: "Password must be 8 to 128 characters" };
    }
    return { hash: await bcrypt.hash(password, 12) };
}


export const POST = async (req: Request) => {
    try {
        const session = await getServerSession(options);
        const role = session?.user?.role;
        if (!role || !clientSideEditAccess(role)) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const { email, password } = await req.json();
        if (!email || typeof email !== 'string') {
            return NextResponse.json({ error: "Email is required" }, { status: 400 });
        }
        const pw = await hashPassword(password);
        if (pw.error) return NextResponse.json({ error: pw.error }, { status: 400 });
        try {
            await connectDB();
            const _user = await User.findById(email);
            if (_user) {
                return NextResponse.json({ error: "User already exists" }, { status: 409 });
            }
            const ip = await getIP();
            if (!ip) {
                return NextResponse.json({ error: "No IP available from pool" }, { status: 503 });
            }
            // User _id = email (string); required fields: _id, email, role, status, ip
            const user = await User.create({
                _id: email,
                email,
                name: email.split('@')[0] || '',
                role: "member",   // the lowest real role; an unknown one has no rights
                status: true,
                ip,
                groups: [],
                ...(pw.hash ? { password: pw.hash } : {}),
            });
            logAudit('info', session?.user?.email || 'unknown', 'user.create', `Invited user ${email}${pw.hash ? ' (first password set by admin)' : ''}`);
            const safe = user.toObject();
            delete safe.password;   // never send the hash back
            return NextResponse.json({ user: safe });
        }
        catch (err) {
            return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
        }
    }
    catch (err) {
        return NextResponse.json({ error: "Invalid Request" }, { status: 400 });
    }
}

export const GET = async (req: Request) => {
    try {
        await connectDB();
        const users = await User.find({}, {accessToken: false, refreshToken: false});
        return NextResponse.json({ users });
    }
    catch (err) {
        return NextResponse.json({ error: "Invalid Request" }, { status: 400 });
    }
}

export const PUT = async (req: Request) => {
    try {
        const session = await getServerSession(options);
        const ownRole = session?.user?.role || "";
        if (ownRole === "" || !clientSideEditAccess(ownRole)) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const { email, role, name, status, groups, password } = await req.json();
        const pw = await hashPassword(password);
        if (pw.error) return NextResponse.json({ error: pw.error }, { status: 400 });
        try {
            await connectDB();
            const _user = await User.findOne({ email });
            if (!_user) {
                return NextResponse.json({ error: "User not found" }, { status: 404 });
            }
            const previousRole = _user.role;
            if (!checkUserEditAccess(ownRole, previousRole)) {
                return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
            }
            // A new role must be a real one and below the caller's own, as the Edit User form
            // offers. Otherwise an admin could make an account superadmin and, with the password
            // field, take it over.
            if (role !== undefined && role !== previousRole && (!isKnownRole(role) || !checkUserEditAccess(ownRole, role))) {
                return NextResponse.json({ error: "You cannot give that role" }, { status: 403 });
            }

            const user = await User.findOneAndUpdate({ email }, { role, name, status, groups, ...(pw.hash ? { password: pw.hash } : {}) });
            if (user) {
                logAudit('info', session?.user?.email || 'unknown', 'user.update', `Updated user ${email}${previousRole !== role ? ` (role ${previousRole} → ${role})` : ''}${pw.hash ? ' (password reset by admin)' : ''}`);
                return NextResponse.json({ user });
            }
            else {
                return NextResponse.json({ error: "User not found" }, { status: 404 });
            }
        }
        catch (err) {
            return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
        }
    }
    catch (err) {
        return NextResponse.json({ error: "Invalid Request" }, { status: 400 });
    }
}

export const DELETE = async (req: Request) => {
    try {
        const session = await getServerSession(options);
        const ownRole = session?.user?.role || "";
        if (ownRole === "" || !clientSideEditAccess(ownRole)) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const { email } = await req.json();
        try {
            await connectDB();
            const _user = await User.findOne({ email });
            if (!_user) {
                return NextResponse.json({ error: "User not found" }, { status: 404 });
            }
            const previousRole = _user.role;
            if (!checkUserEditAccess(ownRole, previousRole)) {
                return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
            }

            // Remove user from all policies (policies use `ids` array, not `users`)
            await policyStore.pullValue("ids", String(_user._id));

            const ipToRelease = _user.ip;
            const user = await User.findOneAndDelete({ email });
            if (ipToRelease) {
                await deleteIP(ipToRelease);
            }
            if (user) {
                logAudit('info', session?.user?.email || 'unknown', 'user.delete', `Deleted user ${email}`);
                return NextResponse.json({ user });
            }
            return NextResponse.json({ error: "User not found" }, { status: 404 });
        }
        catch (err) {
            return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
        }
    }
    catch (err) {
        return NextResponse.json({ error: "Invalid Request" }, { status: 400 });
    }
}