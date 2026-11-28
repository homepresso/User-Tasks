/**
 * Trial request constants with no imports, for the public trial pages: the
 * request module reaches the licence format module (node:crypto, zod, the
 * package zip format), which put ~900 KB of Node polyfills and zod into
 * /sharepoint/trial's client bundle for one string.
 */
export const TRIAL_REQUEST_PREFIX = 'UTTRIAL1-'
