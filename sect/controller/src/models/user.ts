import mongoose from 'mongoose';
const { Schema } = mongoose;

const userSchema = new Schema({
    _id: {
        type: String, // Email as ID
        required: true
    },
    name: {
        type: String,
        default: ''
    },
    email: {
        type: String,
        required: true,
        unique: true
    },
    role: {
        type: String, // "admin" | "user"
        required: true
    },
    image: {
        type: String, // URL to image
    },
    groups: {
        type: [String], // Array of group ids
        default: []
    },
    status: {
        type: Boolean,
        required: true,
        default: true
    },
    ip: {
        type: String,
        required: true,
        unique: true,
    },
    accessToken: {
        type: String,
    },
    refreshToken: {
        type: String,
    },
    // bcrypt hash only, never plaintext. select:false so ordinary queries (and
    // any accidental API response) never include it; callers that need it for
    // login verification must explicitly .select('+password').
    password: {
        type: String,
        select: false,
    },
})

export const User = mongoose.models.User || mongoose.model('User', userSchema);
