/**
 * Which release the running app should move to. bootstrap.sh decides the same
 * at the start of the container and does the install; the two have to agree, or
 * the app keeps leaving for a release that the bootstrap does not take.
 */

export interface Release {
  tag_name?: string;
  assets?: { name?: string }[];
}

const versionOf = (release: Release) => (release.tag_name ?? "").replace(/^v/, "");

/** Whether `a` is older than `b`: by number, and a pre-release before its release. */
export function isOlder(a: string, b: string): boolean {
  const [coreA, preA] = split(a);
  const [coreB, preB] = split(b);
  const core = byNumber(coreA, coreB);
  if (core !== 0) return core < 0;
  if (!preA || !preB) return Boolean(preA) && !preB;
  return byNumber(preA, preB) < 0;
}

const split = (version: string): [string, string] => {
  const dash = version.indexOf("-");
  return dash < 0 ? [version, ""] : [version.slice(0, dash), version.slice(dash + 1)];
};

const byNumber = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

const isPublished = (release: Release) =>
  [".tar.gz", ".tar.gz.minisig"].every((end) => release.assets?.some((a) => a.name?.endsWith(end)));

/**
 * The version to leave `running` for, or null to stay. A list is the beta
 * channel's, and GitHub's order in it is not by version: it put 1.0.7-beta.9
 * above beta.10. A `pinned` tag is followed in either direction.
 */
export function versionToMoveTo(
  found: Release | Release[],
  running: string,
  pinned: boolean,
): string | null {
  const versions = (Array.isArray(found) ? found : [found])
    .filter(isPublished)
    .map(versionOf)
    .filter((version) => /^\d+(\.\d+)*(-[0-9A-Za-z.]+)?$/.test(version));
  if (versions.length === 0) return null;
  const highest = versions.reduce((best, version) => (isOlder(best, version) ? version : best));
  if (pinned) return highest === running ? null : highest;
  return isOlder(running, highest) ? highest : null;
}
