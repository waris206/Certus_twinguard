import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { options } from "../auth/[...nextauth]/options";
import { clientSideEditAccess } from "@/utils/userEditAccess";
import { connectDB } from "@/utils/db";
import Device from "@/models/device";
import { logAudit } from "@/utils/auditLog";
import { pushDeviceRestore } from "@/utils/webSocketServer";

export const GET = async () => {
    try {
        await connectDB();
        const devices = await Device.find({}).sort({ lastSeen: -1 });
        return NextResponse.json({ devices });
    }
    catch (err) {
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}

// Un-Revoke ("Restore Access"): admin-only, reverses a REVOKE decision by
// flipping isRevoked/isActive back. This does NOT re-trust the device's
// existing E2E session automatically — the connector's deny-list entry is
// cleared by a live WS push here, but the device still has to complete a
// fresh signed E2E_INIT handshake to actually resume sending data (same
// identity key, no re-pairing needed) since REVOKE never leaves a session
// behind to resume.
export async function PATCH(req: Request) {
    try {
        const session = await getServerSession(options);
        const role = session?.user?.role;
        if (!role || !clientSideEditAccess(role)) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const { deviceId } = await req.json();
        if (!deviceId || typeof deviceId !== "string") {
            return NextResponse.json({ error: "deviceId is required" }, { status: 400 });
        }

        await connectDB();
        const device = await Device.findOneAndUpdate(
            { deviceId },
            { $set: { isRevoked: false, isActive: true } },
            { new: true }
        );
        if (!device) {
            return NextResponse.json({ error: "Device not found" }, { status: 404 });
        }

        pushDeviceRestore(deviceId);
        logAudit('info', session?.user?.email || 'unknown', 'device.restore', `Restored access for device ${deviceId}`);
        return NextResponse.json({ device });
    }
    catch (err) {
        return NextResponse.json({ error: "Invalid Request" }, { status: 400 });
    }
}
