/** Match full running or declared names. The caller must resolve competing processes. */
export function matchingRunningApps<T extends { appName: string; bundleId?: string; pid: number; appNames?: string[] }>(
  apps: readonly T[], name: string,
): T[] {
  const wanted = name.toLowerCase();
  if (!wanted.trim()) return [];
  return apps.filter(app => app.appName.toLowerCase() === wanted ||
    app.appNames?.some(alias => alias.toLowerCase() === wanted));
}
