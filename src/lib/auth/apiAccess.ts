/**
 * Who may call which API route.
 *
 * Every /api route needs a signed-in staff member unless it is listed as
 * public here. Routes that only management screens use also need a manager or
 * admin. A new route is therefore protected by default.
 */

const MANAGERS = ['admin', 'manager'];
const ADMINS = ['admin'];

/** Routes that work without a staff session. */
const PUBLIC_API: RegExp[] = [
  /^\/api\/auth\/(login|logout|session)$/, // session checks its own bearer token
  /^\/api\/health$/,
  /^\/api\/cron\//, // checks CRON_SECRET
];

interface RoleRule {
  path: RegExp;
  /** Applies to every method when omitted. */
  methods?: string[];
  /** Exceptions that any signed-in staff member may call. */
  except?: RegExp;
  roles: string[];
}

const WRITES = ['POST', 'PUT', 'PATCH', 'DELETE'];

const ROLE_RULES: RoleRule[] = [
  { path: /^\/api\/(audit-logs|seed|test-db)(\/|$)/, roles: ADMINS },
  { path: /^\/api\/packages\/debug$/, roles: ADMINS },
  { path: /^\/api\/(users|reports|suppliers|purchase-orders)(\/|$)/, roles: MANAGERS },
  {
    path: /^\/api\/inventory\/(movements|notifications|reorder-recommendations)(\/|$)/,
    roles: MANAGERS,
  },
  {
    path: /^\/api\/(products|categories|packages|happy-hours|settings|events)(\/|$)/,
    methods: WRITES,
    except: /^\/api\/events\/[^/]+\/redeem$/, // cashiers redeem offers at the till
    roles: MANAGERS,
  },
];

/**
 * Put a request path in one canonical form before matching it, so an encoded
 * or differently written path cannot slip past a rule.
 */
export function normalizePath(pathname: string): string {
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    // Not valid encoding: match on the path as it was sent.
  }
  path = path.replace(/\/{2,}/g, '/').toLowerCase();
  return path.length > 1 ? path.replace(/\/$/, '') : path;
}

export function isApiPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/');
}

export function isPublicApi(path: string): boolean {
  return PUBLIC_API.some((rule) => rule.test(path));
}

/** Whether someone with these roles may call this route. */
export function canCallApi(path: string, method: string, roles: string[]): boolean {
  const userRoles = roles.map((role) => String(role).toLowerCase());
  return ROLE_RULES.every(
    (rule) =>
      !rule.path.test(path) ||
      (rule.methods && !rule.methods.includes(method.toUpperCase())) ||
      rule.except?.test(path) ||
      rule.roles.some((role) => userRoles.includes(role))
  );
}
