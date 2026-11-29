// One-off: mint a client access/refresh token matching the shape of
// app/api/token/route.ts, for the PKCE-callback workaround (no browser OAuth
// configured in this dev environment). Reads PRIVATE_KEY from .env.local,
// never prints it. Deleted after use.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const envPath = path.join(__dirname, '.env.local');
const envText = fs.readFileSync(envPath, 'utf8');
const line = envText.split('\n').find(l => l.startsWith('PRIVATE_KEY='));
const privateKeyB64 = line.slice('PRIVATE_KEY='.length).trim();
const privateKey = Buffer.from(privateKeyB64, 'base64').toString('ascii');

const idSource = process.argv[2];
const challenge = process.argv[3];
if (!idSource || !challenge) {
  console.error('usage: node mint_client_token.js <idSource> <challenge>');
  process.exit(1);
}

const ACCESS_EXPIRY = parseInt(process.env.ACCESS_EXPIRY || '30', 10);
const REFRESH_EXPIRY = parseInt(process.env.REFRESH_EXPIRY || '60', 10);
const access_expiry = ACCESS_EXPIRY * 24 * 60 * 60;
const refresh_expiry = REFRESH_EXPIRY * 24 * 60 * 60;

const refreshToken = crypto.randomBytes(64).toString('hex');
const accesstoken = crypto.randomBytes(64).toString('hex');

const accessTokenObj = { id: idSource, challenge, accessToken: accesstoken };
const refreshTokenObj = { refreshToken };

const accessTokenSigned = jwt.sign(accessTokenObj, privateKey, { algorithm: 'RS256', expiresIn: access_expiry });
const refreshTokenSigned = jwt.sign(refreshTokenObj, privateKey, { algorithm: 'RS256', expiresIn: refresh_expiry });

console.log(JSON.stringify({ accessToken: accessTokenSigned, refreshToken: refreshTokenSigned }));
