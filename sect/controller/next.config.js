/** @type {import('next').NextConfig} */
const nextConfig = {
    // Keep server-only native/proto packages out of the webpack bundle
    // (etcd3 loads rpc.proto from its package dir at runtime).
    experimental: {
        serverComponentsExternalPackages: ['etcd3', '@grpc/grpc-js', '@grpc/proto-loader', 'mongoose'],
        workerThreads: false,
        cpus: 1,
    },
    images: {
        remotePatterns: [
            {
                protocol: 'https',
                hostname: 'avatars.githubusercontent.com',
                port: '',
                pathname: '/u/**',
            },
            {
                protocol: 'https',
                hostname: 'lh3.googleusercontent.com',
                port: '',
                pathname: '/a/**',
            }
        ],
    },
    headers: () => [
        {
            // no-store for pages/API responses only — hashed build assets under
            // /_next/static are immutable and must stay cacheable, otherwise every
            // navigation re-downloads the whole JS/CSS bundle.
            source: '/((?!_next/static|_next/image|images|favicon.ico).*)',
            headers: [
                {
                    key: 'Cache-Control',
                    value: 'no-store',
                },
            ],
        },
    ],
    eslint: {
        ignoreDuringBuilds: true,
    },
    webpack: (config) => {
        const path = require('path');
        config.resolve.alias['@'] = path.join(__dirname, 'src');
        return config;
    },
}

module.exports = nextConfig
