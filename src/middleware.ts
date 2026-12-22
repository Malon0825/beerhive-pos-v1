import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { ROUTE_ACCESS_RULES, getDefaultRouteForRole } from '@/lib/utils/roleBasedAccess';
import { SESSION_COOKIE, verifySessionToken, type StaffSession } from '@/lib/auth/sessionToken';
import { canCallApi, isApiPath, isPublicApi, normalizePath } from '@/lib/auth/apiAccess';
import { SESSION_REQUIRED_HEADER } from '@/lib/auth/sessionHeader';

/**
 * Public routes that don't require authentication
 */
const publicRoutes = ['/login'];

/**
 * Check the signed staff session on an API request before its handler runs.
 * The check is local (no database call), so it adds no waiting.
 */
async function guardApi(request: NextRequest, path: string): Promise<NextResponse> {
  // Only this middleware may say who the user is; drop whatever the caller sent.
  const headers = new Headers(request.headers);
  headers.delete('x-user-id');

  if (isPublicApi(path)) {
    return NextResponse.next({ request: { headers } });
  }

  let session: StaffSession | null;
  try {
    session = await verifySessionToken(request.cookies.get(SESSION_COOKIE)?.value);
  } catch (error) {
    // No signing secret on the server: refuse rather than run unprotected.
    console.error('Middleware: cannot verify sessions:', error);
    return NextResponse.json(
      { success: false, error: 'Server login check is not configured', code: 'AUTH_NOT_CONFIGURED' },
      { status: 503 }
    );
  }

  if (!session) {
    return NextResponse.json(
      { success: false, error: 'Please sign in again', code: 'AUTH_REQUIRED' },
      { status: 401, headers: { [SESSION_REQUIRED_HEADER]: '1' } }
    );
  }

  if (!canCallApi(path, request.method, session.roles)) {
    return NextResponse.json(
      { success: false, error: 'You do not have permission to do this', code: 'FORBIDDEN' },
      { status: 403 }
    );
  }

  headers.set('x-user-id', session.userId);
  return NextResponse.next({ request: { headers } });
}

/**
 * Middleware for authentication and route protection
 * Checks if user is authenticated and has permission to access the requested route
 */
export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // API routes use the signed staff session
  const path = normalizePath(pathname);
  if (isApiPath(path)) {
    return guardApi(request, path);
  }

  // Allow public routes
  if (publicRoutes.some(route => pathname.startsWith(route))) {
    return NextResponse.next();
  }

  // Check if user is authenticated by checking for auth token cookie
  const authToken = request.cookies.get('auth-token')?.value;
  
  if (!authToken) {
    // No auth token, redirect to login
    const loginUrl = new URL('/login', request.url);
    return NextResponse.redirect(loginUrl);
  }

  // Get user roles from cookie (set during login)
  // Cookie stores roles as JSON array string: '["bartender","kitchen"]'
  const userRolesString = request.cookies.get('user-roles')?.value;

  if (!userRolesString) {
    // No roles found, redirect to login
    const loginUrl = new URL('/login', request.url);
    return NextResponse.redirect(loginUrl);
  }

  // Parse roles array from cookie
  let userRoles: string[];
  try {
    userRoles = JSON.parse(userRolesString);
    if (!Array.isArray(userRoles) || userRoles.length === 0) {
      throw new Error('Invalid roles format');
    }
  } catch (error) {
    console.error('Failed to parse user roles from cookie:', error);
    const loginUrl = new URL('/login', request.url);
    return NextResponse.redirect(loginUrl);
  }

  // Check route access rules
  const matchingRule = ROUTE_ACCESS_RULES.find(
    (rule) => pathname === rule.path || pathname.startsWith(rule.path + '/')
  );

  if (matchingRule) {
    // Check if ANY of user's roles is allowed to access this route
    const hasAccess = userRoles.some((userRole) =>
      matchingRule.allowedRoles.some(
        (allowedRole) => allowedRole.toLowerCase() === userRole.toLowerCase()
      )
    );

    if (!hasAccess) {
      // Access denied, redirect to user's default route
      const defaultRoute = getDefaultRouteForRole(userRoles as any);
      console.warn(`⛔ Middleware: Access denied to ${pathname} for roles ${userRoles.join(', ')}`);
      console.log(`↪️  Redirecting to: ${defaultRoute}`);
      
      const redirectUrl = new URL(defaultRoute, request.url);
      return NextResponse.redirect(redirectUrl);
    }
  }

  // User is authenticated and authorized
  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
