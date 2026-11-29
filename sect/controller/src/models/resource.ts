import mongoose from 'mongoose';
const { Schema } = mongoose;

const resourceSchema = new Schema({
    name: {
        type: String,
        required: true,
    },
    address: {
        type: String,
        required: true
    },
    alias: {
        type: String,
    },
    networkId: {
        type: String,
        // required: true
    },
    tcpStatus: {
        type: String,
        // required: true
    },
    udpStatus: {
        type: String,
        // required: true
    },
    icmpStatus: {
        type: String,
        // required: true
    },
    tcpPorts: {
        type: [String],
    },
    udpPorts: {
        type: [String],
    },
    // High criticality (a lock, a garage door): the connector holds every allowed packet to
    // this resource until the trust engine has decided on it, instead of scoring it after.
    hold: {
        type: Boolean,
        default: false,
    },
    // Device ID Migration: Added for zero-knowledge device-based routing
    // This field stores the UUID of the connector device that serves this resource
    // Used by clients to route traffic to the correct connector without IP-based routing
    connectorDeviceId: {
        type: String,
        required: false,  // Optional for backward compatibility with existing resources
    }
})

export const Resource = mongoose.models.Resource || mongoose.model('Resource', resourceSchema);

