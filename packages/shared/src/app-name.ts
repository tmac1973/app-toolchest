/** Names that would collide with manager or infrastructure hostnames. */
export const RESERVED_APP_NAMES: ReadonlySet<string> = new Set([
  "toolchest",
  "localhost",
  "www",
  "api",
]);

const APP_NAME_PATTERN = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/**
 * An app name is used as a hostname label (`<app>.localhost`,
 * `<app>-preview.localhost`), a container name and a directory name.
 * It must be 3–32 chars, lowercase letters, digits and dashes, start with a
 * letter, not end with a dash, not be reserved, and not end in `-preview`
 * (that suffix is the preview hostname of another app).
 */
export function isValidAppName(name: string): boolean {
  return (
    APP_NAME_PATTERN.test(name) &&
    !RESERVED_APP_NAMES.has(name) &&
    !name.endsWith("-preview")
  );
}
