import { connectDB } from "@/utils/db";
import { NextResponse } from "next/server";
import { AuditLog } from "@/models/auditLog";
import { getServerSession } from "next-auth";
import { options } from "../auth/[...nextauth]/options";

export const GET = async (req: Request) => {
    try {
        const session = await getServerSession(options);
        const role = session?.user?.role;
        if (!role || !["admin", "manager", "superadmin"].includes(role)) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const { searchParams } = new URL(req.url);
        const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10));
        const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "25", 10)));

        await connectDB();
        const [logs, total, warnings, errors] = await Promise.all([
            AuditLog.find({})
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            AuditLog.countDocuments({}),
            AuditLog.countDocuments({ level: "warn" }),
            AuditLog.countDocuments({ level: "error" }),
        ]);

        return NextResponse.json({
            logs,
            counts: { total, warnings, errors },
            page,
            totalPages: Math.max(1, Math.ceil(total / limit)),
        });
    }
    catch (err) {
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
