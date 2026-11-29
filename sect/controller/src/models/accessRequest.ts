import mongoose from 'mongoose';
const { Schema } = mongoose;

// A self-service "request access" submission awaiting admin approval.
// Kept separate from the User collection so unauthenticated signups don't
// consume IP-pool addresses — an IP is only allocated when an admin approves
// (which then creates a real User via the normal invite path).
const accessRequestSchema = new Schema({
    email: {
        type: String,
        required: true,
        unique: true,
    },
    name: {
        type: String,
        default: '',
    },
    reason: {
        type: String,
        default: '',
    },
    status: {
        type: String,
        enum: ['pending'],
        default: 'pending',
    },
    createdAt: {
        type: Date,
        default: Date.now,
    },
});

export const AccessRequest =
    mongoose.models.AccessRequest || mongoose.model('AccessRequest', accessRequestSchema);
