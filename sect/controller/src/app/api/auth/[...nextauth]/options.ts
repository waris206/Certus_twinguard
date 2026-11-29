import type { NextAuthOptions } from 'next-auth'
import GitHubProvider from 'next-auth/providers/github'
import GoogleProvider from 'next-auth/providers/google'
import CredentialsProvider from 'next-auth/providers/credentials'
import { GithubProfile } from 'next-auth/providers/github'
import { GoogleProfile } from 'next-auth/providers/google'
import bcrypt from 'bcryptjs'
import { connectDB } from '@/utils/db'
import { User } from '@/models/user'

export const options: NextAuthOptions = {
    session: {
        strategy: 'jwt',
    },
    pages: {
        signIn: '/login',
    },
    providers: [
        GitHubProvider({
            async profile(profile: GithubProfile) {
                await connectDB();
                const user = await User.findOne({ email: profile.email });
                let role = "unauthorized";
                if (user && user.status) {
                    role = user.role;
                    await User.findOneAndUpdate({ email: profile.email }, {
                        name: profile.name || profile.login,
                        image: profile.avatar_url,
                    });
                }
                return {
                    ...profile,
                    id: profile.id.toString(),
                    name: profile.name || profile.login,
                    email: profile.email,
                    image: profile.avatar_url,
                    role: role,
                }
            },
            clientId: process.env.GITHUB_ID as string,
            clientSecret: process.env.GITHUB_SECRET as string,
        }),
        GoogleProvider({
            async profile(profile: GoogleProfile) {
                await connectDB();
                const user = await User.findOne({ email: profile.email });
                let role = "unauthorized";
                if (user && user.status) {
                    role = user.role;
                    await User.findOneAndUpdate({ email: profile.email }, {
                        name: profile.name,
                        image: profile.picture,
                    });
                }
                return {
                    ...profile,
                    id: profile.sub,
                    name: profile.name,
                    email: profile.email,
                    image: profile.picture,
                    role: role,
                }
            },
            clientId: process.env.GOOGLE_ID as string,
            clientSecret: process.env.GOOGLE_SECRET as string,
        }),
        // Real, database-backed credential login for environments without OAuth
        // configured (e.g. offline demos). No hardcoded credential anywhere in
        // source: the password is a bcrypt hash stored on the User document
        // (select:false by default — explicitly selected here only for this
        // comparison) and verified with bcrypt.compare. A user with no
        // password field set (the normal OAuth-only case) simply can't use
        // this provider — comparing against undefined fails closed.
        CredentialsProvider({
            name: 'Credentials',
            credentials: {
                email: { label: 'Email', type: 'text' },
                password: { label: 'Password', type: 'password' },
            },
            async authorize(credentials) {
                if (!credentials?.email || !credentials?.password) return null;
                await connectDB();
                const user = await User.findOne({ email: credentials.email }).select('+password');
                if (!user || !user.status || !user.password) return null;
                const valid = await bcrypt.compare(credentials.password, user.password);
                if (!valid) return null;
                return {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    image: user.image,
                    role: user.role,
                };
            },
        }),
    ],
    callbacks: {
        async signIn({ user }) {
            return true;
        },
        jwt({ token, user }) {
          if(user) {
            token.role = user.role;
          }
          return token
        },
        session({ session, token }) {
          if (session?.user) session.user.role = token.role;
            return session
        },
      }
}
