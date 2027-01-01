/**
 * The six install-level checks, run alongside the roster.
 *
 * Each one answers a question the roster cannot: whether the installed pieces
 * still agree with each other (version drift, the host's peer gate, config
 * validity), whether the host is actually serving (port and route), and what the
 * install contributes to the model (registered tools).
 *
 * `deps.peer-gate` exists because the roster has a blind spot: a plugin the host
 * refuses to mount never reaches the tree, so a missing plugin and a healthy one
 * look identical there.
 *
 * Rules shared by every check here:
 *  - no network access beyond loopback, and no assumption that any optional
 *    service or library is present;
 *  - a check that cannot decide reports `warn` with the reason, never a silent
 *    pass and never a throw;
 *  - nothing is hard-coded to a particular machine: every path is derived from
 *    the running host, so the plugin reports the USER's install, not the
 *    author's.
 * @module dsh-plugin-selfcheck/checks
 */
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { createHash } from 'node:crypto'
import { declaredBundles, evaluatePluginCompatibility, hostAccepts, isExempted, readExemptions } from './compat.js'
import { findInstalledPackage, installedRoots, packageNameOf, profileDir } from './host.js'
import { message } from './log.js'
import { compareVersions, parseVersion, satisfies } from './version.js'
import { localString } from './local-paths.js'

export { compareVersions, parseVersion, satisfies }

/** Severity order used to pick a section's overall level. */
const LEVELS = ['ok', 'warn', 'fail']

/** How long a loopback probe may take. */
const PROBE_TIMEOUT_MS = 3000

/**
 * Run every check.
 * @param {object} ctx - cordis context.
 * @param {object} roster - the collected roster (used for the drift scan).
 * @returns {Promise<Array<object>>} the checks, each `{ id, level, detail, hint?, extra? }`.
 */
export async function runChecks(ctx, roster) {
  // Looked up through the guarded helper: `ctx.get` can THROW on a partially
  // torn-down container, not merely return undefined, and an unguarded call here
  // would take every check down with it.
  const roots = installedRoots(ctx, lookupService(ctx, 'loader'))
  const results = []
  // Sequential on purpose: these are diagnostics, they run once, and serialising
  // them keeps a slow probe from interleaving its output with a fast one.
  results.push(await guard('deps.version-drift', () => checkVersionDrift(ctx, roster, roots)))
  results.push(await guard('deps.peer-gate', () => checkPeerGate(ctx, roster, roots)))
  results.push(await guard('config.files', () => checkProfileConfig(ctx)))
  results.push(await guard('plugins.source-drift', () => checkSourceDrift(roots)))
  results.push(await guard('http.port', () => checkWebPort(ctx)))
  results.push(await guard('tools.registered', () => checkTools(ctx)))
  return results
}

/**
 * Run one check, converting any throw into a `warn`.
 *
 * A check that can fail the boot is worse than no check, so nothing thrown here
 * is ever propagated.
 * @param {string} id - the check id, for the failure message.
 * @param {Function} run - the check body.
 * @returns {Promise<object>} the check result.
 */
async function guard(id, run) {
  try {
    return await run()
  } catch (error) {
    return warn(id, `the check itself failed: ${message(error)}`, 'treat this install as unverified')
  }
}

// ---------------------------------------------------------------- source drift

/**
 * Root of the locally-developed plugin sources (L4).
 *
 * This tree lives outside the profile, so unlike every other path here it
 * cannot be derived from the running host. The public build leaves it disabled
 * instead of hard-coding a machine-specific path. Callers that know their local
 * source root (or tests) can pass it explicitly as `sourceRoot`; no environment
 * variable is read. When disabled the check reports a single ok line.
 */
const DEFAULT_SOURCE_ROOT = localString('sourceRoot') || null

/** Generated or vendored directories that never take part in the comparison. */
const DRIFT_SKIP = new Set(['node_modules', '.git', 'tests', 'test', 'dist', 'build', 'coverage'])

/**
 * Map every regular file under `dir` to its size and path, keyed by relative path.
 * @param {string} dir - directory to walk.
 * @param {string} base - the root the relative path is taken from.
 * @param {Map<string, {size: number, full: string}>} out - accumulator.
 * @returns {Map<string, {size: number, full: string}>} the file metadata.
 */
function collectSizes(dir, base, out) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (DRIFT_SKIP.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) { collectSizes(full, base, out); continue }
    if (!entry.isFile()) continue
    try { out.set(relative(base, full).replaceAll('\\', '/').toLowerCase(), { size: statSync(full).size, full }) } catch { /* raced with the host */ }
  }
  return out
}

/**
 * Report whether each local plugin's installed copy still matches its source.
 *
 * A junction is the healthy shape: source and install are literally the same
 * bytes, so editing the source takes effect on the next restart. A real
 * directory is fine only while it stays byte-identical — once it drifts, every
 * edit to the source silently does nothing, and nothing else on this list can
 * see that. Compare hashes of common files to detect same-size edits; a declared literal npm files list identifies intended package content.
 * @param {string[]} roots - installed package roots, from `installedRoots`.
 * @param {string} sourceRoot - local source directory containing the plugin projects.
 * @returns {object} the check result.
 */
export function checkSourceDrift(roots, sourceRoot = DEFAULT_SOURCE_ROOT) {
  const id = 'plugins.source-drift'
  if (sourceRoot === null || sourceRoot === undefined || sourceRoot === '') {
    return ok(id, 'disabled (no local source root configured)')
  }
  if (!existsSync(sourceRoot)) {
    return ok(id, `no local plugin source tree at ${sourceRoot}`)
  }
  let dirs
  try {
    dirs = readdirSync(sourceRoot, { withFileTypes: true }).filter(entry => entry.isDirectory() && !/^_bak-/i.test(entry.name))
  } catch (error) {
    return warn(id, `cannot read ${sourceRoot}`, message(error))
  }

  const live = []
  const copied = []
  const drifted = []

  for (const dir of dirs) {
    const srcDir = join(sourceRoot, dir.name)
    let name, manifest
    try {
      manifest = JSON.parse(readFileSync(join(srcDir, 'package.json'), 'utf8'))
      name = manifest?.name
    } catch { continue }
    if (typeof name !== 'string' || name.length === 0) continue

    let installed
    for (const root of roots) {
      const candidate = join(root, name)
      if (existsSync(candidate)) { installed = candidate; break }
    }
    if (installed === undefined) { drifted.push(`${name}: not installed`); continue }

    let isLink = false
    try { isLink = lstatSync(installed).isSymbolicLink() } catch { /* raced */ }
    if (isLink) {
      let target = ''
      try { target = readlinkSync(installed) } catch { /* raced */ }
      if (target.length > 0 && relative(target, srcDir) === '') {
        live.push(`${name}: live from source`)
      } else {
        drifted.push(`${name}: junction points at ${target || '(unreadable)'}, not ${srcDir}`)
      }
      continue
    }

    const source = collectSizes(srcDir, srcDir, new Map())
    const install = collectSizes(installed, installed, new Map())
    // An npm-installed package may intentionally ship a literal files allowlist.
    // For other patterns, stay conservative and report source differences.
    const files = manifest.files
    const literal = Array.isArray(files) && files.length > 0 &&
      files.every(x => typeof x === 'string' && x.length && !/[!*?{}\[\]\\]/.test(x) && !x.startsWith('/') && !x.split('/').includes('..'))
    const included = literal ? files.map(x => x.replace(/^\.\//, '').replace(/\/$/, '').toLowerCase()) : []
    const expected = k => !literal || k === 'package.json' || /^(readme|license|licence|copying|notice)(\.|$)/i.test(k) ||
      included.some(x => (k === x || k.startsWith(x + '/')) && !/(^|\/)\.(npmignore|gitignore)$/.test(k))
    const onlySource = [...source.keys()].filter((k) => expected(k) && !install.has(k))
    const onlyInstall = [...install.keys()].filter((k) => !source.has(k))
    const hash = x => createHash('sha256').update(readFileSync(x.full)).digest('hex')
    const contentMismatch = [...source.keys()].filter(k => install.has(k) &&
      (source.get(k).size !== install.get(k).size || hash(source.get(k)) !== hash(install.get(k))))
    if (onlySource.length === 0 && onlyInstall.length === 0 && contentMismatch.length === 0) {
      copied.push(`${name}: ${literal ? 'published files match source (not live-linked)' : 'identical copy'}`)
    } else {
      drifted.push(
        `${name}: source and install differ (` +
          `${onlySource.length} only in source, ${onlyInstall.length} only in install, ` +
          `${contentMismatch.length} content-mismatched)`,
      )
    }
  }

  const extra = [
    ...live.map((line) => `  = ${line}`),
    ...copied.map((line) => `  ~ ${line}`),
    ...drifted.map((line) => `  ! ${line}`),
  ]
  if (drifted.length > 0) {
    return warn(
      id,
      `${drifted.length} of ${live.length + copied.length + drifted.length} local plugins drifted from source`,
      'verify the intended package contents before relinking; re-link only intended live links in the source tree — a drifted copy ignores source edits',
      extra,
    )
  }
  return ok(id, `${live.length} live, ${copied.length} matching copies`, extra)
}

// ---------------------------------------------------------------- version drift

// Resolve a row from its own loader tree. A profile can still have an older
// copy of a package the running host supplies from its installation.
function rowManifest(ctx, row, name, roots) {
  const packages = lookupService(ctx, 'pluginPackages')
  const parent = row.parentURL ?? read(() => ctx.baseUrl)
  const resolved = parent && packages?.packageOf?.(row.specifier, parent)
  return resolved?.manifest ?? findInstalledPackage(name, roots)?.manifest
}

/**
 * Compare each plugin's declared host range against the installed dsh version.
 *
 * This is the check that catches "the host was upgraded and a plugin's
 * assumption is now stale" before it shows up as a mysterious misbehaviour.
 *
 * Two things about `dsh.engines.dsh` shape the verdict. First, it is a
 * DECLARATION, not a gate: the host never reads this field, so a stale value is
 * harmless on its own. What the host does enforce is the peer gate, which
 * `deps.peer-gate` reports. Second, the range is evaluated here without
 * `includePrerelease`, which makes this scan stricter than the host: a plugin
 * declaring `>=0.1.7-rc.1` is flagged even though the host mounts it happily.
 *
 * So a plugin is only marked blocking when the host's own gate would ALSO refuse
 * it; a stale declaration the host still accepts is reported as an advisory. That
 * keeps a healthy install from being graded as failing.
 * @param {object} ctx - cordis context.
 * @param {object} roster - the collected roster.
 * @param {string[]} roots - installed package roots.
 * @returns {object} the check result.
 */
function checkVersionDrift(ctx, roster, roots) {
  const host = findInstalledPackage('@deepseek-ai/dsh', roots)
  const hostVersion = typeof host?.manifest?.version === 'string' ? host.manifest.version : null
  if (hostVersion === null) {
    return warn('deps.version-drift', 'could not read the installed dsh version', 'version drift cannot be evaluated on this install')
  }

  const undecidable = []
  const blocking = []
  const advisory = []
  let scanned = 0

  const seen = new Set()
  for (const row of roster.rows ?? []) {
    const name = packageNameOf(row.specifier)
    if (name === null || seen.has(name)) continue
    seen.add(name)
    const manifest = rowManifest(ctx, row, name, roots)
    const range = manifest?.dsh?.engines?.dsh
    if (typeof range !== 'string' || range.trim() === '') continue
    scanned += 1
    const accepted = satisfies(hostVersion, range)
    if (accepted === null) undecidable.push(`${name} declares "${range}" (unsupported syntax)`)
    else if (!accepted) {
      const line = `${name} declares "${range}" but the host is ${hostVersion}`
      if (hostAccepts(manifest, hostVersion)) advisory.push(line)
      else blocking.push(line)
    }
  }

  const extra = [
    ...blocking.map(t => `  ! ${t}`),
    ...advisory.map(t => `  ~ ${t} (stale declaration; the host still accepts it)`),
    ...undecidable.map(t => `  ? ${t}`),
  ]
  if (blocking.length > 0) {
    return fail(
      'deps.version-drift',
      `${blocking.length} of ${scanned} plugins declare a range the host would also refuse`,
      'upgrade or replace those plugins, or pin dsh back to a version they accept',
      extra,
    )
  }
  if (advisory.length > 0) {
    return warn(
      'deps.version-drift',
      `${advisory.length} of ${scanned} plugins declare a stale range the host still accepts`,
      'dsh.engines.dsh is a declaration, not a gate; widen the range to include the running host to silence this',
      extra,
    )
  }
  if (undecidable.length > 0) {
    return warn('deps.version-drift', `${undecidable.length} of ${scanned} plugins declare a range this check cannot parse`, 'verify those by hand', extra)
  }
  return ok('deps.version-drift', `all ${scanned} plugins declaring dsh.engines.dsh accept ${hostVersion}${host ? ` (${host.root})` : ''}`)
}

// ---------------------------------------------------------------- peer gate

/**
 * Name the plugins the host will refuse to mount.
 *
 * A refusal happens before mounting, so the plugin is missing from the loader
 * tree entirely and the roster reports zero failures. The candidates therefore
 * come from the profile's declared bundles as well as the roster rows: a
 * declared bundle that never mounted is exactly the case being hunted.
 *
 * Plugins the user explicitly exempted through `compatibility.json` are reported
 * separately, because those are mounted on purpose and are a risk to re-check
 * after every host upgrade rather than a problem to fix.
 * @param {object} ctx - cordis context.
 * @param {object} roster - the collected roster.
 * @param {string[]} roots - installed package roots.
 * @returns {object} the check result.
 */
function checkPeerGate(ctx, roster, roots) {
  const host = findInstalledPackage('@deepseek-ai/dsh', roots)
  const hostVersion = typeof host?.manifest?.version === 'string' ? host.manifest.version : null
  if (hostVersion === null) {
    return warn('deps.peer-gate', 'could not read the installed dsh version', 'the host gate cannot be evaluated on this install')
  }
  const dir = profileDir(ctx, ctx?.get?.('loader'))
  const { exemptions, warnings } = readExemptions(dir)

  const candidates = new Map()
  for (const specifier of declaredBundles(dir)) {
    const name = packageNameOf(specifier)
    if (name !== null) candidates.set(name, null)
  }
  for (const row of roster.rows ?? []) {
    const name = packageNameOf(row.specifier)
    if (name !== null && !candidates.has(name)) candidates.set(name, row)
  }

  const refused = []
  const overridden = []
  let scanned = 0

  // DSH resolves bundle declarations from the installation before the profile.
  const bundleRoots = [host.root, ...roots]
  for (const [name, row] of candidates) {
    const manifest = row ? rowManifest(ctx, row, name, roots) : findInstalledPackage(name, bundleRoots)?.manifest
    const issue = evaluatePluginCompatibility(manifest, hostVersion)
    if (issue === null) continue
    scanned += 1
    const key = `${issue.name ?? name}@${issue.version ?? 'unknown'}`
    const line = `${key} (${row ? 'loader row' : 'declared bundle'}) rejects ${Object.keys(issue.peers).join(', ')}`
    if (isExempted(exemptions, key, hostVersion)) overridden.push(line)
    else refused.push(line)
  }

  const extra = [
    ...refused.map(t => `  ! ${t}`),
    ...overridden.map(t => `  ~ ${t} (exempted for ${hostVersion})`),
    ...warnings.map(t => `  ? ${t}`),
  ]
  if (refused.length > 0) {
    return fail(
      'deps.peer-gate',
      `${refused.length} plugin(s) dsh ${hostVersion} refuses to mount under the declared peer requirements`,
      `remove them, upgrade them, or grant the exemption per plugin: dsh plugin --profile <profile> allow-version <pkg>@<version> --dsh-version ${hostVersion} --accept-risk`,
      extra,
    )
  }
  if (overridden.length > 0) {
    return warn(
      'deps.peer-gate',
      `${overridden.length} incompatible plugin(s) mounted on an exact-version exemption`,
      `the override is deliberate, but re-check it after every host upgrade`,
      extra,
    )
  }
  return ok('deps.peer-gate', `no plugin rejects dsh ${hostVersion} (${candidates.size} candidate(s) scanned, ${scanned} incompatible)`, extra)
}

// ------------------------------------------------------------------- config

/**
 * Validate the profile's own configuration files.
 *
 * A malformed patch file is the classic silent failure: the profile still boots,
 * minus the plugin you thought you had configured.
 * @param {object} ctx - cordis context.
 * @returns {Promise<object>} the check result.
 */
async function checkProfileConfig(ctx) {
  const dir = profileDir(ctx, ctx?.get?.('loader'))
  if (dir === null) {
    return warn('config.files', 'could not locate the profile directory', 'the loader context did not expose baseUrl')
  }

  const yaml = await loadYaml()
  const extra = []
  let problems = 0
  let checked = 0

  for (const name of ['cordis.yml', 'cordis.patch.yml']) {
    const path = join(dir, name)
    if (!existsSync(path)) {
      extra.push(`  ? ${name}: not present`)
      continue
    }
    checked += 1
    const text = readText(path)
    if (text === null) {
      problems += 1
      extra.push(`  ! ${name}: unreadable`)
      continue
    }
    if (text.trim() === '') {
      extra.push(`  ? ${name}: empty`)
      continue
    }
    if (yaml === null) {
      // Structural fallback: the loader requires a top-level array.
      if (!/^\s*(\[\]|-)/m.test(text)) {
        problems += 1
        extra.push(`  ! ${name}: does not look like a top-level array (no parser available to confirm)`)
      } else {
        extra.push(`  ~ ${name}: looks like an array (no YAML parser available for a full parse)`)
      }
      continue
    }
    // The parser throw is the single most likely real finding here, so it is
    // caught per file and reported as a problem WITH THAT FILE -- letting it
    // escape to the outer guard would collapse it into a useless "the check
    // itself failed".
    let parsed
    try {
      parsed = yaml.parse(text)
    } catch (error) {
      problems += 1
      extra.push(`  ! ${name}: does not parse -- ${message(error).split('\n')[0]}`)
      continue
    }
    if (parsed === undefined || parsed === null) {
      problems += 1
      extra.push(`  ! ${name}: parsed to nothing`)
    } else if (!Array.isArray(parsed)) {
      problems += 1
      extra.push(`  ! ${name}: top level is ${typeof parsed}, the loader requires an array`)
    } else {
      extra.push(`  + ${name}: valid array (${parsed.length} entries)`)
    }
  }

  const manifestPath = join(dir, 'package.json')
  if (existsSync(manifestPath)) {
    checked += 1
    const manifest = safeJson(readText(manifestPath))
    if (manifest === undefined) {
      problems += 1
      extra.push('  ! package.json: not valid JSON')
    } else {
      const bundles = manifest?.dsh?.profile?.bundles
      if (Array.isArray(bundles)) extra.push(`  + package.json: valid, ${bundles.length} bundles declared`)
      else {
        problems += 1
        extra.push('  ! package.json: dsh.profile.bundles is missing or not an array')
      }
    }
  }

  const base = `${dir} (${checked} files checked${yaml === null ? ', no YAML parser' : ''})`
  if (problems > 0) {
    return fail('config.files', `${problems} problem(s) in ${base}`, 'fix the listed file(s); a malformed patch silently drops plugins', extra)
  }
  return ok('config.files', base, extra)
}

/**
 * Load a YAML parser, if the host ships one.
 * @returns {Promise<{parse: Function}|null>} a `parse(text)` wrapper, or null.
 */
async function loadYaml() {
  for (const load of [() => import('yaml'), () => import('js-yaml')]) {
    let mod
    try {
      mod = await load()
    } catch {
      continue
    }
    const api = mod?.default ?? mod
    if (typeof api?.parse === 'function') return { parse: api.parse }
    if (typeof api?.load === 'function') return { parse: api.load }
  }
  return null
}

// --------------------------------------------------------------------- port

/**
 * Check that the host is actually serving on its configured port.
 *
 * Loopback only, and it answers a real question: the roster can say the web
 * server mounted, but not that anything is reachable through it. A bound port
 * that refuses connections is the signature of a stale process holding the
 * socket.
 * @param {object} ctx - cordis context.
 * @returns {Promise<object>} the check result.
 */
async function checkWebPort(ctx) {
  const server = lookupService(ctx, 'webServer')
  if (server === undefined) {
    return warn('http.port', 'the webServer service is not mounted', 'this profile has no HTTP surface to probe')
  }
  const port = Number(read(() => server.port))
  const host = String(read(() => server.host) ?? '127.0.0.1')
  if (!Number.isFinite(port) || port <= 0) {
    return warn('http.port', 'the web server did not report a listening port')
  }
  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/`
  const started = Date.now()
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: 'manual' })
    const ms = Date.now() - started
    if (response.status >= 500) {
      return warn('http.port', `${url} answered ${response.status} in ${ms}ms`, 'the port is served but the app is erroring')
    }
    return ok('http.port', `${url} answered ${response.status} in ${ms}ms (bound to ${host}:${port})`)
  } catch (error) {
    return warn(
      'http.port',
      `${url} is not answering: ${message(error)}`,
      'the port is bound but nothing usable is behind it -- a stale dsh process may still hold the socket',
    )
  }
}

// -------------------------------------------------------------------- tools

/**
 * Report what the install contributes to the model.
 *
 * Tool count is the cheapest proxy for "did the tool plugins really mount": the
 * roster shows the rows, this shows the payload.
 * @param {object} ctx - cordis context.
 * @returns {object} the check result.
 */
function checkTools(ctx) {
  const tools = lookupService(ctx, 'tools')
  if (tools === undefined) {
    return warn('tools.registered', 'the tools service is not mounted', 'no model-facing tools can be registered on this profile')
  }
  const method = typeof tools.getAll === 'function' ? 'getAll' : 'schemas'
  if (typeof tools[method] !== 'function') {
    return warn('tools.registered', 'the tools service exposes neither getAll() nor schemas()')
  }
  const schemas = tools[method]()
  if (!Array.isArray(schemas)) return warn('tools.registered', `${method}() did not return an array`)

  const names = schemas.map(schema => String(schema?.name ?? '')).filter(name => name !== '')
  const duplicates = names.filter((name, index) => names.indexOf(name) !== index)
  const extra = []
  if (names.length > 0) extra.push(`  + ${names.length} tools:`)
  for (const chunk of chunked([...new Set(names)].sort(), 6)) extra.push(`      ${chunk.join(', ')}`)

  if (duplicates.length > 0) {
    return warn('tools.registered', `duplicate tool name(s): ${[...new Set(duplicates)].join(', ')}`, 'two plugins claim the same tool name; the later registration wins', extra)
  }
  if (names.length === 0) {
    return warn('tools.registered', 'no tools are registered at all', 'every tool plugin either failed to mount or registered nothing', extra)
  }
  return ok('tools.registered', `${names.length} model-facing tools registered`, extra)
}

/**
 * Split a list into fixed-size chunks.
 * @param {string[]} items - the list.
 * @param {number} size - chunk size.
 * @returns {string[][]} the chunks.
 */
function chunked(items, size) {
  const chunks = []
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size))
  return chunks
}

// ------------------------------------------------------------------ helpers

/**
 * Look up an optional service without letting the lookup itself throw.
 * @param {object} ctx - cordis context.
 * @param {string} key - service name.
 * @returns {object|undefined} the service, or undefined.
 */
function lookupService(ctx, key) {
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get(key) : undefined
    return service ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Read a property that may throw on access.
 * @param {Function} read - the accessor.
 * @returns {unknown} the value, or undefined.
 */
function read(accessor) {
  try {
    return accessor()
  } catch {
    return undefined
  }
}

/**
 * Read a text file without throwing.
 * @param {string} path - absolute path.
 * @returns {string|null} the contents, or null.
 */
function readText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/**
 * Parse JSON without throwing.
 * @param {string|null} text - the JSON text.
 * @returns {object|undefined} the parsed value, or undefined.
 */
function safeJson(text) {
  if (text === null) return undefined
  try {
    const parsed = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? parsed : undefined
  } catch {
    return undefined
  }
}

/** @param {string} id - check id. @param {string} detail - what was seen. @param {string[]} [extra] - extra lines. @returns {object} an ok check. */
function ok(id, detail, extra) {
  return extraLine({ id, level: 'ok', detail }, extra)
}

/** @param {string} id - check id. @param {string} detail - what was seen. @param {string} [hint] - what to do. @param {string[]} [extra] - extra lines. @returns {object} a warn check. */
function warn(id, detail, hint, extra) {
  return extraLine(hint === undefined ? { id, level: 'warn', detail } : { id, level: 'warn', detail, hint }, extra)
}

/** @param {string} id - check id. @param {string} detail - what was seen. @param {string} [hint] - what to do. @param {string[]} [extra] - extra lines. @returns {object} a fail check. */
function fail(id, detail, hint, extra) {
  return extraLine(hint === undefined ? { id, level: 'fail', detail } : { id, level: 'fail', detail, hint }, extra)
}

/**
 * Attach optional extra lines to a check.
 * @param {object} check - the check.
 * @param {string[]} [extra] - extra indented lines.
 * @returns {object} the check.
 */
function extraLine(check, extra) {
  return extra === undefined || extra.length === 0 ? check : { ...check, extra }
}

/**
 * The worst level in a set of checks.
 * @param {Array<object>} checks - the checks.
 * @returns {string} `ok` | `warn` | `fail`.
 */
export function worstLevel(checks) {
  let worst = 'ok'
  for (const check of checks) {
    if (LEVELS.indexOf(check.level) > LEVELS.indexOf(worst)) worst = check.level
  }
  return worst
}
