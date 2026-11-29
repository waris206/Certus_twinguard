import { AuditLog } from '../models/auditLog';

export type AuditLevel = 'info' | 'warn' | 'error';

// Fire-and-forget audit entry. Never throws — logging must not break the
// operation being logged. Assumes mongoose is already connected (all call
// sites run after connectDB() or inside the long-lived custom server).
export function logAudit(level: AuditLevel, actor: string, action: string, message: string): void {
    AuditLog.create({ level, actor, action, message }).catch((err: unknown) => {
        console.error('[AUDIT] failed to write audit log:', err);
    });
}
