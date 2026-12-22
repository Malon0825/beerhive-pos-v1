/**
 * Marks a 401 that came from the middleware's session check, never from a
 * route handler. The browser may safely repeat such a call after renewing the
 * session, because the handler never ran.
 */
export const SESSION_REQUIRED_HEADER = 'x-session-required';
