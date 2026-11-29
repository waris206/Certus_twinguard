import { getServerSession } from 'next-auth';
import { options } from '@/app/api/auth/[...nextauth]/options';
import { NextResponse } from 'next/server';
import jwt from 'jsonwebtoken';

// Mints a short-lived RS256 token that lets an authenticated console user
// join the read-only 'dashboard' Socket.IO room (live UI updates).
export const GET = async () => {
    const session = await getServerSession(options);
    const role = session?.user?.role;
    if (!role || !["admin", "manager", "superadmin"].includes(role)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const privateKey = process.env.PRIVATE_KEY
        ? Buffer.from(process.env.PRIVATE_KEY, 'base64').toString('ascii')
        : '';
    if (!privateKey) {
        return NextResponse.json({ error: 'Signing key not configured' }, { status: 500 });
    }

    const token = jwt.sign(
        { scope: 'dashboard', role },
        privateKey,
        { algorithm: 'RS256', expiresIn: '10m' },
    );
    return NextResponse.json({ token });
}
