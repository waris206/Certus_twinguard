import mongoose from 'mongoose';
const { Schema } = mongoose;

const deviceSchema = new Schema({
    deviceId: {
        type: String,
        required: true,
        unique: true,
        index: true
    },
    // User/connector identity: email string for clients, connector ObjectId string for connectors
    userId: {
        type: String,
        required: true,
        index: true
    },
    deviceType: {
        type: String,
        enum: ['client', 'connector'],
        required: true
    },
    deviceName: {
        type: String,
        default: ''
    },
    lastSeen: {
        type: Date,
        default: Date.now
    },
    createdAt: {
        type: Date,
        default: Date.now
    },
    // VPN IP address assigned by controller (100.64.x.x)
    ipAddress: {
        type: String,
        default: ''
    },
    // Platform info for tracking
    platform: {
        type: String,
        default: ''
    },
    version: {
        type: String,
        default: ''
    },
    // Security and management
    isActive: {
        type: Boolean,
        default: true
    },
    isRevoked: {
        type: Boolean,
        default: false
    },
    // T1b/T10: long-term Ed25519 identity public key (32 bytes, hex), bound to this
    // device_id on first pairing (trust-on-first-use) and never overwritten after —
    // see webSocketServer.ts register_device handler. This is what the E2E handshake
    // will eventually verify against instead of trusting an asserted key inline.
    identityPubKey: {
        type: String,
        default: ''
    }
}, {
    timestamps: true
});

// Index for faster lookups
deviceSchema.index({ userId: 1, deviceType: 1 });
deviceSchema.index({ deviceId: 1, isRevoked: 1 });

// Guard against OverwriteModelError: this file gets loaded from more than one
// bundle context (the custom server's webSocketServer.ts vs. a Next.js API
// route's own webpack graph, e.g. api/ai-decision), and mongoose.model() throws
// on a second registration of the same name within the same process. Found live
// while wiring api/ai-decision — user.ts already had this guard, device.ts did not.
const Device = mongoose.models.Device || mongoose.model('Device', deviceSchema);

export default Device;
