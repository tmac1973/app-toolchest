import { ANON_CSRF_COOKIE, SESSION_COOKIE } from "../auth/session.js";

/**
 * Browsers don't keep cookies apart by port. With `appAddresses = "port"` an app
 * shares its host with the manager, and likely with haruspex-server, so the host
 * Caddy takes these cookies out of requests to apps, and out of what apps set.
 */
const OURS = [
  `__Host-tc_`,
  `__Secure-tc_`,
  SESSION_COOKIE,
  ANON_CSRF_COOKIE,
  `__Host-haruspex_`,
  `__Secure-haruspex_`,
  `haruspex_`,
].join("|");

/** In a `Cookie` header: each of ours, to be replaced with nothing. */
export const REQUEST_COOKIE = `(^|;)[ \\t]*(?:${OURS})[^=;]*(=[^;]*)?`;

/** A whole `Set-Cookie` header for one of ours. `=name=value` is a nameless cookie, which is sent back as `name=value`. */
export const RESPONSE_COOKIE = `^[ \\t]*=?[ \\t]*(?:${OURS}).*$`;
