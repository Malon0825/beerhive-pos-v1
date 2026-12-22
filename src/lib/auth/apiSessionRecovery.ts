import { supabase } from '@/data/supabase/client';
import { SESSION_REQUIRED_HEADER } from '@/lib/auth/sessionHeader';

/**
 * Keeps long-open screens working.
 *
 * Kitchen, bar and till screens stay open for days, longer than the 24-hour
 * session cookie. When the middleware rejects an API call because the session
 * is missing or expired, this renews it from the browser's Supabase login and
 * sends the call once more. The rejected call never reached its handler, so
 * repeating it cannot create a duplicate order or payment.
 */

let renewal: Promise<boolean> | null = null;
let installed = false;

async function renewSession(originalFetch: typeof fetch): Promise<boolean> {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return false;
    const response = await originalFetch('/api/auth/session', {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** Wrap window.fetch once. Must run before any screen makes an API call. */
export function installApiSessionRecovery(): void {
  if (typeof window === 'undefined' || installed) return;
  installed = true;

  const originalFetch = window.fetch.bind(window);

  window.fetch = async (input, init) => {
    // A Request's body can only be read once, so keep a copy for the retry.
    const retryInput = input instanceof Request ? input.clone() : input;
    const response = await originalFetch(input, init);
    if (response.status !== 401 || !response.headers.has(SESSION_REQUIRED_HEADER)) {
      return response;
    }

    // Screens fire several calls at once: they all share one renewal.
    renewal ??= renewSession(originalFetch).finally(() => {
      renewal = null;
    });

    if (await renewal) return originalFetch(retryInput, init);

    if (window.location.pathname !== '/login') {
      window.location.assign('/login?reason=session_expired');
    }
    return response;
  };
}
