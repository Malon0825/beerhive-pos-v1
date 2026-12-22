/**
 * Signed staff session.
 *
 * Login issues an httpOnly cookie holding the user's id and roles, signed with
 * a server-only secret. The middleware and API helpers verify it locally, with
 * no database or network call, so the login check adds no waiting to a request.
 *
 * Uses Web Crypto only, so it runs in Node, edge middleware and Workers.
 */

export const SESSION_COOKIE = 'beerhive-session';

/** Matches the 24-hour staff session used by the other login cookies. */
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24;

export interface StaffSession {
  userId: string;
  roles: string[];
  /** Expiry, in seconds since the epoch. */
  expiresAt: number;
}

/** Thrown when the server has no secret to sign or verify sessions with. */
export class SessionConfigError extends Error {}

let cachedKey: { secret: string; key: Promise<CryptoKey> } | null = null;

function getKey(): Promise<CryptoKey> {
  // SESSION_SECRET is optional. The service role key is already required and
  // server-only, so existing deployments need no new setting.
  const secret = process.env.SESSION_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) {
    throw new SessionConfigError('SESSION_SECRET or SUPABASE_SERVICE_ROLE_KEY must be set');
  }

  if (cachedKey?.secret !== secret) {
    cachedKey = {
      secret,
      key: crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(`beerhive-session-v1:${secret}`),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign', 'verify']
      ),
    };
  }
  return cachedKey.key;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Create the signed value for the session cookie. */
export async function createSessionToken(
  userId: string,
  roles: string[],
  now: number = Date.now()
): Promise<string> {
  const session: StaffSession = {
    userId,
    roles,
    expiresAt: Math.floor(now / 1000) + SESSION_MAX_AGE_SECONDS,
  };
  const key = await getKey();
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify(session)));
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return `${payload}.${toBase64Url(new Uint8Array(signature))}`;
}

/**
 * Verify a session cookie.
 * @returns the session, or null if it is missing, altered or expired
 * @throws SessionConfigError if the server has no signing secret
 */
export async function verifySessionToken(
  token: string | undefined | null,
  now: number = Date.now()
): Promise<StaffSession | null> {
  const key = await getKey();
  if (!token) return null;

  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;

  try {
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      fromBase64Url(signature),
      new TextEncoder().encode(payload)
    );
    if (!valid) return null;

    const session = JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as StaffSession;
    if (typeof session.userId !== 'string' || !Array.isArray(session.roles)) return null;
    if (typeof session.expiresAt !== 'number' || session.expiresAt * 1000 <= now) return null;
    return session;
  } catch {
    return null;
  }
}

/** Cookie settings shared by every place that issues the session cookie. */
export function sessionCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    maxAge: SESSION_MAX_AGE_SECONDS,
    path: '/',
  };
}
