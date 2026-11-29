import crypto from "crypto";
import { NextResponse } from "next/server";
import { logAudit } from "@/utils/auditLog";
import { connectDB } from "@/utils/db";
import Device from "@/models/device";
import { pushDeviceRevocation, pushDeviceStepUp } from "@/utils/webSocketServer";
import { PEER_HEADER, mtlsEnabled, roleOf } from "@/utils/mtls";

// This endpoint RECORDS a trust decision from the Continuous Trust Engine, and ENFORCES
// REVOKE and STEP_UP live:
// - REVOKE: marks the device revoked in Mongo (blocks it at its next register_device — see
//   webSocketServer.ts) and pushes revoke_device to every connector, which adds the device_id
//   to an in-memory deny-list checked before any frame is processed — an already-live session
//   is cut off immediately, not just future reconnects, and stays cut off (no re-handshake path).
// - STEP_UP: no Mongo write (the device stays trusted/active) — pushes step_up_device, which
//   evicts the device's current E2E session on the connector. The device regains access the
//   moment it completes a fresh signed E2E_INIT handshake; that handshake IS the re-auth.

/** Who sent this decision. With mutual TLS, server.ts has verified the engine's certificate on the
 *  machine port and put its name in PEER_HEADER (and strips that header everywhere else); the
 *  shared secret is not used. Without it, the bearer secret, compared in constant time. */
function authorise(req: Request): { ok: true } | { ok: false; status: number; error: string } {
    if (mtlsEnabled()) {
        if (roleOf(req.headers.get(PEER_HEADER)) === "cte") return { ok: true };
        logAudit('warn', 'cte', 'cte.unauthorized', 'Rejected ai-decision without the engine certificate');
        return { ok: false, status: 401, error: "Unauthorized" };
    }
    const secret = process.env.CTE_SHARED_SECRET;
    if (!secret) {
        logAudit('error', 'cte', 'cte.misconfigured', 'Neither mutual TLS nor CTE_SHARED_SECRET is configured, rejecting decision');
        return { ok: false, status: 503, error: "CTE auth not configured" };
    }
    const authHeader = req.headers.get("authorization") || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    const tokenBuf = Buffer.from(token);
    const secretBuf = Buffer.from(secret);
    if (tokenBuf.length === secretBuf.length && crypto.timingSafeEqual(new Uint8Array(tokenBuf), new Uint8Array(secretBuf))) {
        return { ok: true };
    }
    logAudit('warn', 'cte', 'cte.unauthorized', 'Rejected ai-decision with bad or missing CTE token');
    return { ok: false, status: 401, error: "Unauthorized" };
}

export const POST = async (req: Request) => {
    try {
        const auth = authorise(req);
        if (!auth.ok) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        try {
            const { sender_device_id, user_id, resource_id, t_score, decision, reason, worst_world } = await req.json();

            if (typeof sender_device_id !== "string" || !sender_device_id ||
                typeof decision !== "string" || !decision ||
                typeof reason !== "string" || !reason) {
                return NextResponse.json({ error: "Invalid decision" }, { status: 400 });
            }

            if (decision !== "ALLOW" && decision !== "STEP_UP" && decision !== "REVOKE") {
                return NextResponse.json({ error: "Invalid decision" }, { status: 400 });
            }

            if (decision === "ALLOW") {
                return NextResponse.json({ error: "ALLOW decisions are not forwarded" }, { status: 400 });
            }

            const level = decision === "REVOKE" ? 'error' : 'warn';
            const worst = worst_world === null || worst_world === undefined ? "none" : worst_world;
            const message = `${decision} device=${sender_device_id} user=${user_id} resource=${resource_id} t=${t_score} worst=${worst} reason=${reason}`;
            logAudit(level, 'cte', 'cte.decision', message);

            if (decision === "STEP_UP") {
                pushDeviceStepUp(sender_device_id);
                logAudit('warn', 'cte', 'cte.enforced', `STEP_UP enforced: device=${sender_device_id} E2E session evicted, re-handshake required`);
                return NextResponse.json({ recorded: true, enforced: true });
            }

            // Enforcement, REVOKE only, from here down.
            try {
                await connectDB();
                const updateResult = await Device.updateOne(
                    { deviceId: sender_device_id },
                    { $set: { isRevoked: true, isActive: false } }
                );
                if (updateResult.matchedCount === 0) {
                    // The CTE knows a device_id from telemetry; that device_id might not (yet)
                    // exist as a Device record here (e.g. a squatting attempt, T10). Still push
                    // the live revoke — enforcement at the connector doesn't need a Mongo row.
                    logAudit('warn', 'cte', 'cte.revoke_unknown_device', `REVOKE for unknown device ${sender_device_id} — no Device record, pushing live denial anyway`);
                }
            } catch (dbErr) {
                // Fail-closed on the live push regardless of whether the Mongo write succeeded —
                // an unrevoked Device record blocks a future re-registration either way (see
                // webSocketServer.ts register_device), so this isn't a silent miss, just a
                // logged one.
                logAudit('error', 'cte', 'cte.revoke_db_error', `Failed to persist isRevoked for ${sender_device_id}: ${dbErr instanceof Error ? dbErr.message : String(dbErr)}`);
            }

            pushDeviceRevocation(sender_device_id);
            logAudit('error', 'cte', 'cte.enforced', `REVOKE enforced: device=${sender_device_id} marked revoked and pushed live to all connectors`);

            return NextResponse.json({ recorded: true, enforced: true });
        }
        catch (err) {
            return NextResponse.json({ error: "Invalid decision" }, { status: 400 });
        }
    }
    catch (err) {
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
