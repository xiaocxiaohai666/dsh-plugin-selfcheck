/**
 * A small, dependency-free semver range evaluator.
 *
 * Kept in its own module so both the checks and the host-compatibility model
 * share one implementation, with no need to load the host's `semver` package
 * at runtime (which would require dynamic module loading from a discovered
 * `node_modules` path).
 *
 * Supports `||` alternatives of space-separated comparators using `>=`, `>`,
 * `<=`, `<`, `=`, `^`, `~`, and bare versions. Anything else returns null --
 * "cannot decide" is a useful answer, a wrong `true` is not.
 *
 * The evaluator is cross-checked against the real `semver` package in the
 * test suite, including the `includePrerelease` mode the host uses for its
 * peer gate.
 * @module dsh-plugin-selfcheck/version
 */

/**
 * Whether a version satisfies a range.
 * @param {string} version - the concrete version, e.g. `0.1.2-rc.1`.
 * @param {string} range - the declared range.
 * @param {object} [options] - evaluation options.
 * @param {boolean} [options.includePrerelease] - mirror semver's option of the same name.
 * @returns {boolean|null} true, false, or null when the range is unsupported.
 */
export function satisfies(version, range, { includePrerelease = false } = {}) {
  const target = parseVersion(version)
  if (target === null) return null
  const alternatives = String(range).split('||')
  let decided = false
  for (const alternative of alternatives) {
    const result = satisfiesAll(target, alternative.trim().split(/\s+/).filter(Boolean), includePrerelease)
    if (result === null) return null
    if (result) decided = true
  }
  return decided
}

/**
 * Whether a version satisfies every comparator in one alternative.
 *
 * This is where semver's prerelease rule lives: without `includePrerelease`, a
 * prerelease version only satisfies a comparator set if one of the comparators
 * carries a prerelease with the **same `[major, minor, patch]` tuple**. The
 * host's peer gate evaluates with `includePrerelease`, which skips that rule
 * and gives caret/tilde ceilings a `-0` prerelease bound.
 * @param {object} target - the parsed version.
 * @param {string[]} comparators - e.g. `['>=1.0.0', '<2.0.0']`.
 * @param {boolean} includePrerelease - whether prerelease versions are admitted freely.
 * @returns {boolean|null} true, false, or null when unsupported.
 */
function satisfiesAll(target, comparators, includePrerelease) {
  if (comparators.length === 0) return true

  if (target.pre.length > 0 && !includePrerelease) {
    let admitsPrerelease = false
    for (const comparator of comparators) {
      const bound = comparatorBound(comparator)
      if (bound === null) return null
      if (bound.pre.length > 0
        && bound.major === target.major
        && bound.minor === target.minor
        && bound.patch === target.patch) {
        admitsPrerelease = true
        break
      }
    }
    if (!admitsPrerelease) return false
  }

  for (const comparator of comparators) {
    const result = satisfiesOne(target, comparator, includePrerelease)
    if (result === null) return null
    if (!result) return false
  }
  return true
}

/**
 * Parse the version a comparator names.
 * @param {string} comparator - e.g. `>=1.2.3`, `^1.0.0`, `*`.
 * @returns {object|null} the parsed version, or null when there is none or it is unparseable.
 */
function comparatorBound(comparator) {
  const match = /^(\^|~|>=|<=|>|<|=)?\s*v?(.+)$/.exec(comparator)
  if (match === null) return null
  const raw = match[2]
  if (raw === '*' || raw.toLowerCase() === 'x') return null
  return parseVersion(raw)
}

/**
 * Whether a version satisfies one comparator.
 * @param {object} target - the parsed version.
 * @param {string} comparator - e.g. `^1.2.3`.
 * @param {boolean} includePrerelease - whether prerelease versions are admitted freely.
 * @returns {boolean|null} true, false, or null when unsupported.
 */
function satisfiesOne(target, comparator, includePrerelease) {
  const match = /^(\^|~|>=|<=|>|<|=)?\s*v?(.+)$/.exec(comparator)
  if (match === null) return null
  const operator = match[1] ?? '='
  const raw = match[2]

  if (raw === '*' || raw.toLowerCase() === 'x') return true

  const bound = parseVersion(raw)
  if (bound === null) return null
  const cmp = compareVersions(target, bound)

  if (operator === '=') {
    // A partial version (`=1.2`) is a range, not an exact pin.
    if (bound.partial === 0) return cmp === 0
    if (bound.partial === 1) return target.major === bound.major
    if (bound.partial === 2) return target.major === bound.major && target.minor === bound.minor
    return cmp === 0
  }
  if (operator === '>=') return cmp >= 0
  if (operator === '>') return cmp > 0
  if (operator === '<=') return cmp <= 0
  if (operator === '<') return cmp < 0

  // ^x.y.z -> >=x.y.z <(x+1).0.0 ; ~x.y.z -> >=x.y.z <x.(y+1).0
  if (cmp < 0) return false
  const ceiling = operator === '^' ? caretCeiling(bound) : { major: bound.major, minor: bound.minor + 1, patch: 0 }
  // semver's includePrerelease mode bounds caret/tilde ceilings with `-0`, so
  // 0.2.0-rc.2 does NOT satisfy ^0.1.2 even though it sorts below 0.2.0.
  return compareVersions(target, { ...ceiling, pre: includePrerelease ? ['0'] : [], partial: 3 }) < 0
}

/**
 * The exclusive upper bound a caret range implies.
 *
 * Caret tightens below 1.0.0, and getting this wrong is a silent
 * false-compatible: `^0.1.2` means `<0.2.0`, NOT `<1.0.0`, so treating it as the
 * latter would call a 0.2.0 host compatible with a plugin that never tested
 * against it. How far it tightens depends on how many segments were written:
 * `^0` is `<1.0.0`, `^0.1` is `<0.2.0`, `^0.1.2` is `<0.2.0`, `^0.0.3` is `<0.0.4`.
 * Matches the real `semver` package across the cross-check suite.
 * @param {object} bound - the parsed version the caret was written against.
 * @returns {{major: number, minor: number, patch: number}} the exclusive ceiling.
 */
function caretCeiling(bound) {
  if (bound.partial === 1) return { major: bound.major + 1, minor: 0, patch: 0 }
  if (bound.partial === 2) {
    return bound.major === 0
      ? { major: 0, minor: bound.minor + 1, patch: 0 }
      : { major: bound.major + 1, minor: 0, patch: 0 }
  }
  if (bound.major > 0) return { major: bound.major + 1, minor: 0, patch: 0 }
  if (bound.minor > 0) return { major: 0, minor: bound.minor + 1, patch: 0 }
  return { major: 0, minor: 0, patch: bound.patch + 1 }
}

/**
 * Parse a version string into comparable parts.
 * @param {string} value - e.g. `0.1.2-rc.1`.
 * @returns {{major: number, minor: number, patch: number, pre: string[], partial: number}|null} the parsed version.
 */
export function parseVersion(value) {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/.exec(String(value).trim())
  if (match === null) return null
  const parts = [match[1], match[2], match[3]].filter(part => part !== undefined)
  return {
    major: Number(match[1]),
    minor: match[2] === undefined ? 0 : Number(match[2]),
    patch: match[3] === undefined ? 0 : Number(match[3]),
    pre: match[4] === undefined ? [] : match[4].split('.'),
    partial: parts.length,
  }
}

/**
 * Compare two parsed versions.
 * @param {object} a - left version.
 * @param {object} b - right version.
 * @returns {number} -1, 0, or 1.
 */
export function compareVersions(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  // A prerelease sorts before the release it precedes: 1.0.0-rc.1 < 1.0.0.
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const length = Math.max(a.pre.length, b.pre.length)
  for (let index = 0; index < length; index++) {
    const left = a.pre[index]
    const right = b.pre[index]
    if (left === undefined) return -1
    if (right === undefined) return 1
    if (left === right) continue
    const leftNumeric = /^\d+$/.test(left)
    const rightNumeric = /^\d+$/.test(right)
    if (leftNumeric && rightNumeric) return Number(left) < Number(right) ? -1 : 1
    if (leftNumeric) return -1
    if (rightNumeric) return 1
    return left < right ? -1 : 1
  }
  return 0
}
