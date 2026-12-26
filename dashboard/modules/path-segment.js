/**
 * Validates one request-supplied path segment (a file or directory name).
 *
 * Returns the value only when it is a plain name: no path separators, no NUL,
 * and not '' / '.' / '..'. Otherwise returns null, so callers refuse the request
 * before any path is built from it. Callers still resolve the joined path and
 * check it stays inside their base directory.
 */
export function sanitizeSegment(value) {
  if (typeof value !== 'string') return null;
  if (value === '' || value === '.' || value === '..') return null;
  if (/[\\/\0]/.test(value)) return null;
  return value;
}
