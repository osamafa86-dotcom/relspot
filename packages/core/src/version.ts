/**
 * The version a service reports: its package's version, and the commit its image was built
 * from when there is one (`RELSPOT_BUILD`). Two services of one stack report the same.
 */
export function buildVersion(base: string, env: Record<string, string | undefined>): string {
  const build = env.RELSPOT_BUILD?.trim();
  return build === undefined || build === "" ? base : `${base}+${build}`;
}
