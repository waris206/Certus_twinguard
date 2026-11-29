import { getServerSession } from 'next-auth';
import { options } from '@/app/api/auth/[...nextauth]/options';
import crypto from 'crypto';
import { NextResponse } from 'next/server';
import jwt from 'jsonwebtoken';

// Allow CORS preflight (OPTIONS) so browser fetches from profile page succeed
export async function OPTIONS() {
    return new NextResponse(null, {
        status: 204,
        headers: {
            'Allow': 'GET, OPTIONS',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        },
    });
}

export const GET = async (req: Request) => {
    const session = await getServerSession(options);
    const userinfo = session?.user;

    // Require a logged-in user via GitHub/NextAuth
    if (!userinfo) {
        return NextResponse.redirect('/api/auth/signin');
    }

    // Derive a stable identifier for the client from the GitHub-backed session
    const idSource = (userinfo as any).email || (userinfo as any).name;
    if (!idSource) {
        console.error('[API/token] No stable identifier in session user:', userinfo);
        return NextResponse.json({ error: 'No user identifier available' }, { status: 400 });
    }

    const { searchParams } = new URL(req.url);
    const challenge = searchParams.get('challenge');

    if (!challenge) {
        console.error('[API/token] Missing challenge in request');
        return NextResponse.json({ error: 'Missing challenge' }, { status: 400 });
    }

    const ACCESS_EXPIRY = parseInt(process.env.ACCESS_EXPIRY || '0', 10);
    const REFRESH_EXPIRY = parseInt(process.env.REFRESH_EXPIRY || '0', 10);

    const access_expiry = ACCESS_EXPIRY * 24 * 60 * 60;
    const refresh_expiry = REFRESH_EXPIRY * 24 * 60 * 60;

    // Generate random opaque tokens
    const refreshToken = crypto.randomBytes(64).toString('hex');
    const accesstoken = crypto.randomBytes(64).toString('hex');

    const accessTokenObj = {
        id: idSource,
        challenge,
        accessToken: accesstoken,
    };

    const refreshTokenObj = {
        refreshToken,
    };

    const privateKey = process.env.PRIVATE_KEY
        ? Buffer.from(process.env.PRIVATE_KEY, 'base64').toString('ascii')
        : '';

    const accessTokenSigned = jwt.sign(accessTokenObj, privateKey, {
        algorithm: 'RS256',
        expiresIn: access_expiry,
    });
    const refreshTokenSigned = jwt.sign(refreshTokenObj, privateKey, {
        algorithm: 'RS256',
        expiresIn: refresh_expiry,
    });

    // We no longer depend on a Mongo User document to issue tokens; identity comes from GitHub session
    return NextResponse.json({ accessToken: accessTokenSigned, refreshToken: refreshTokenSigned });
};