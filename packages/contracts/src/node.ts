import { pathToFileURL } from 'node:url';

/**
 * True when `metaUrl` (a module's `import.meta.url`) is the script Node was
 * invoked with — the ESM equivalent of `require.main === module`. Built on
 * `pathToFileURL` so percent-encoded paths (spaces, non-ASCII) compare
 * correctly, unlike hand-concatenating `` `file://${process.argv[1]}` ``.
 *
 * Lives behind the `./node` subpath export so the browser bundle's import
 * graph (which uses only `.`) never touches `node:url`.
 */
export function isMainModule(metaUrl: string): boolean {
  if (!process.argv[1]) return false;
  return pathToFileURL(process.argv[1]).href === metaUrl;
}
