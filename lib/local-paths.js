/**
 * Optional machine-local override file, ignored by git.
 *
 * Public builds keep generic defaults. Local developers may place a
 * `local-paths.json` in the repository root (for example
 * `{ "sourceRoot": "D:\\\\dsh-plugins-src" }`) so the source-drift check can
 * scan their own checkout without hard-coding any path in tracked files.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const file = join(dirname(dirname(fileURLToPath(import.meta.url))), 'local-paths.json')

let parsed = {}
try {
  if (existsSync(file)) {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value
  }
} catch {
  parsed = {}
}

export function localString(key) {
  return typeof parsed[key] === 'string' ? parsed[key].trim() : ''
}
