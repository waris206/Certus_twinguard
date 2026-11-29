import mongoose from 'mongoose';
const { Schema } = mongoose;

const auditLogSchema = new Schema({
    level: {
        type: String,
        enum: ['info', 'warn', 'error'],
        required: true,
        default: 'info',
    },
    actor: {
        type: String, // user name/email, connector id, or "system"
        required: true,
    },
    action: {
        type: String, // e.g. "network.create", "connector.disconnect"
        required: true,
    },
    message: {
        type: String,
        required: true,
    },
    createdAt: {
        type: Date,
        default: Date.now,
        // Keep the collection small: entries expire after 30 days.
        expires: 60 * 60 * 24 * 30,
    },
});

auditLogSchema.index({ createdAt: -1 });

export const AuditLog = mongoose.models.AuditLog || mongoose.model('AuditLog', auditLogSchema);
