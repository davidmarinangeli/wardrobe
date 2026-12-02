import path from "node:path";

// Private control directories inside the data folder: Google Drive OAuth and
// sync state, Cloudflare R2 sync and restore state, and the local backup
// working area (hard links of an export in progress, import staging). None is
// ever archive content, served statically or copied by a build.
const GOOGLE_DRIVE_COMPONENT = ".google-drive";
const PRIVATE_DIRECTORY_COMPONENTS = Object.freeze([GOOGLE_DRIVE_COMPONENT, ".cloudflare-r2", ".local-backup"]);

function components(value) {
  return path.resolve(value).split(path.sep).map((component) => component.toLowerCase());
}

/** True for lexical or real filesystem paths containing any reserved private state directory name (guards, audits). */
export function hasPrivateControlPathComponent(value) {
  return components(value).some((component) => PRIVATE_DIRECTORY_COMPONENTS.includes(component));
}

/**
 * True for paths containing `.google-drive` only. The Drive sync worker uses
 * it as a positive assertion ("this directory is Drive's private state"), so
 * it deliberately does not accept `.cloudflare-r2`.
 */
export function hasGoogleDrivePrivatePathComponent(value) {
  return components(value).includes(GOOGLE_DRIVE_COMPONENT);
}
