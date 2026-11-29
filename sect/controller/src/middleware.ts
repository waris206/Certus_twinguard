// Without a defined matcher, this one line applies next-auth 
// to the entire project
// export { default } from "next-auth/middleware"

// Applies next-auth only to matching routes - can be regex
// Ref: https://nextjs.org/docs/app/building-your-application/routing/middleware#matcher
// export const config = { matcher: ["/extra", "/dashboard"] }

// Ref: https://next-auth.js.org/configuration/nextjs#advanced-usage
import { withAuth, NextRequestWithAuth } from "next-auth/middleware"
import { NextResponse } from "next/server"

export default withAuth(
    function middleware(request: NextRequestWithAuth) {
        // Block unauthorized users everywhere
        if (request.nextauth.token?.role === "unauthorized") {
            return NextResponse.rewrite(new URL("/denied", request.url));
        }

        // Allow all roles to access /profile
        if (request.nextUrl.pathname.startsWith("/profile")) {
            const requestHeaders = new Headers(request.headers);
            requestHeaders.set("x-pathname", request.nextUrl.pathname);
            return NextResponse.next({
                request: { headers: requestHeaders },
            });
        }

        // Allow all roles to access /api/token
        if (request.nextUrl.pathname.startsWith("/api/token")) {
            const requestHeaders = new Headers(request.headers);
            requestHeaders.set("x-pathname", request.nextUrl.pathname);
            return NextResponse.next({
                request: { headers: requestHeaders },
            });
        }

        // For all other pages, restrict to admin/manager/superadmin
        if (
            request.nextauth.token?.role !== "superadmin" &&
            request.nextauth.token?.role !== "admin" &&
            request.nextauth.token?.role !== "manager"
        ) {
            return NextResponse.rewrite(new URL("/denied", request.url));
        }

        // Default: allow
        const requestHeaders = new Headers(request.headers);
        requestHeaders.set("x-pathname", request.nextUrl.pathname);
        return NextResponse.next({
            request: { headers: requestHeaders },
        });
    },
    {
        pages: {
            signIn: '/login',
        },
        callbacks: {
            authorized: ({ token }) => !!token
        },
    }
)

// Applies next-auth only to matching routes - can be regex
// Ref: https://nextjs.org/docs/app/building-your-application/routing/middleware#matcher
// export const config = { matcher: ["/:path*"] }

// Public routes that must run without auth: NextAuth internals, the custom
// login/signup pages, the public signup API, /denied, static assets
// (public/images, favicon, Next build output), and api/ai-decision — a
// machine-to-machine endpoint (the CTE service) that authenticates itself via
// CTE_SHARED_SECRET, not a browser session, so withAuth's `authorized: !!token`
// check would otherwise redirect every call to /login before the route's own
// auth ever runs. Found live: the CTE could never have reached this endpoint
// at all until this exclusion was added, regardless of the shared-secret check
// already in the route handler.
export const config = { matcher: ['/((?!api/auth|api/signup|api/ai-decision|login|signup|denied|images|favicon.ico|theme-init.js|_next/static|_next/image).*)'] };
