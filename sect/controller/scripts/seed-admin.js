// Bootstrap the first admin login. Needed because there is no other way to get
// a first working credentials login on a fresh clone: /signup only creates a
// pending AccessRequest, and even an approved request never sets a password
// (see app/api/signup/route.ts) — someone has to already be logged in to
// approve anyone, which is the exact chicken-and-egg this script breaks.
//
// Idempotent: re-running with the same email just resets that user's password
// (useful if you forget it) instead of erroring or duplicating anything.
//
// Usage (from sect/controller/):
//   node scripts/seed-admin.js <email> <password>
//   node scripts/seed-admin.js admin@sect.com "a-real-password"
'use strict';
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const envPath = path.join(__dirname, '..', '.env.local');
for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
  const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}

const email = process.argv[2];
const password = process.argv[3];
if (!email || !password) {
  console.error('usage: node scripts/seed-admin.js <email> <password>');
  process.exit(1);
}
if (password.length < 8) {
  console.error('password must be at least 8 characters');
  process.exit(1);
}

const userSchema = new mongoose.Schema({
  _id: String, name: String, email: String, role: String, image: String,
  groups: [String], status: Boolean, ip: String, accessToken: String,
  refreshToken: String, password: { type: String, select: false },
});
const ipPoolSchema = new mongoose.Schema({
  currentIp: { type: String, default: '100.64.0.1' },
  availableIps: [String],
});

function incrementIp(ip) {
  const parts = ip.split('.');
  let i = parts.length;
  while (i--) {
    if (parts[i] === '254') { parts[i] = '1'; }
    else { parts[i] = String(parseInt(parts[i], 10) + 1); break; }
  }
  return parts.join('.');
}

async function allocateIp(IpPool) {
  let pool = await IpPool.findOne();
  if (!pool) pool = await IpPool.create({});
  if (pool.availableIps && pool.availableIps.length > 0) {
    const ip = pool.availableIps.shift();
    await IpPool.updateOne({}, { $set: { availableIps: pool.availableIps } });
    return ip;
  }
  const ip = pool.currentIp;
  await IpPool.updateOne({}, { $set: { currentIp: incrementIp(ip) } });
  return ip;
}

async function main() {
  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) throw new Error('MONGO_URI not found in .env.local');
  await mongoose.connect(mongoUri);

  const User = mongoose.models.User || mongoose.model('User', userSchema);
  const IpPool = mongoose.models.IpPool || mongoose.model('IpPool', ipPoolSchema);

  const hash = await bcrypt.hash(password, 12);
  const existing = await User.findOne({ _id: email });

  if (existing) {
    await User.updateOne({ _id: email }, { $set: { password: hash, role: 'admin', status: true } });
    console.log(`Updated existing user ${email}: password reset, role=admin, status=active.`);
  } else {
    const ip = await allocateIp(IpPool);
    await User.create({
      _id: email, email, name: email.split('@')[0], role: 'admin',
      status: true, ip, password: hash, groups: [],
    });
    console.log(`Created admin user ${email} (ip=${ip}).`);
  }

  await mongoose.disconnect();
}

main().catch((err) => { console.error(err); process.exit(1); });
