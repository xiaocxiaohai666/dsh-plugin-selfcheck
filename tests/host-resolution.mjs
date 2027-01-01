/**
 * Verify the plugin's tool definition against the real dsh SDK.
 *
 * The tool definition is the only part of this plugin that the host validates.
 * Since the plugin builds its registry-ready definition directly (no runtime
 * import of `@deepseek-ai/dsh-tools`), this test mounts the plugin with a stub
 * `tools` service, checks the registered definition works, and -- when an
 * installed dsh is visible -- compares the parameter and output schemas with
 * what the host's own `defineTool` compiles for the same declaration.
 *
 *   node tests/host-resolution.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-selfcheck-host-'))

const npxRoot = join(homedir(), 'AppData', 'Local', 'npm-cache', '_npx')
const toolsDir = findInstalledToolsDir(npxRoot)
let sdk
if (toolsDir !== undefined) {
  try {
    sdk = await import(pathToFileURL(join(toolsDir, 'lib', 'index.js')).href)
  } catch {
    sdk = undefined
  }
}

/**
 * Locate an installed `@deepseek-ai/dsh-tools` package in the npx cache.
 * @param {string} root - the npx cache directory.
 * @returns {string|undefined} the package directory, or undefined.
 */
function findInstalledToolsDir(root) {
  if (!existsSync(root)) return undefined
  for (const hash of readdirSync(root)) {
    const dir = join(root, hash, 'node_modules', '@deepseek-ai', 'dsh-tools')
    if (existsSync(join(dir, 'package.json'))) return dir
  }
  return undefined
}

// ------------------------------------------------------- mount with stub tools
const registered = []
const toolsCtx = {
  tools: {
    register: (definition) => { registered.push(definition); return () => {} },
    schemas: () => [{ name: 'existing_tool', description: '' }],
  },
}
const injected = []
const ctx = {
  get: (key) => (key === 'tools' ? toolsCtx.tools : undefined),
  inject: (services, callback) => {
    injected.push(services.join(','))
    if (services.includes('tools')) callback(toolsCtx)
  },
}

const mod = await import('../lib/index.js')
assert.doesNotThrow(() => mod.apply(ctx), 'apply must not throw')

assert.ok(injected.includes('tools'), 'the plugin asked the host for the tools service')
assert.equal(registered.length, 1, 'exactly one tool is registered')
const tool = registered[0]
assert.equal(tool.name, 'selfcheck_status')
assert.equal(typeof tool.execute, 'function')
assert.equal(typeof tool.description, 'string')
assert.deepEqual(tool.parameters, { type: 'object', properties: {} })
assert.equal(typeof tool.output.render, 'function')
assert.equal(typeof tool.output.schema, 'object')
console.log('registered tool:', tool.name, '(direct definition)')

// ------------------------------- schema shape matches the host's defineTool
if (sdk !== undefined && typeof sdk.defineTool === 'function') {
  const compiled = sdk.defineTool({
    name: tool.name,
    description: tool.description,
    parameters: {},
    output: { schema: tool.output.schema, render: () => [] },
    presentCall: () => ({ card: 'generic', title: 'Checking plugin health', kind: 'read' }),
    async execute() { return { ok: true } },
  })
  assert.deepEqual(compiled.parameters, tool.parameters, 'parameter schema matches host defineTool')
  assert.deepEqual(compiled.output.schema, tool.output.schema, 'output schema matches host defineTool')
  console.log('schema shape matches host defineTool')
} else {
  console.log('installed dsh-tools not found under %s -- schema cross-check skipped', npxRoot)
}

// ------------------------------------------------------------- run the tool
const value = await tool.execute({}, {})
assert.equal(typeof value.ok, 'boolean')
assert.ok(['ok', 'warn', 'fail'].includes(value.level))
assert.equal(typeof value.plugins, 'object')
assert.equal(typeof value.plugins.mounted, 'number')
assert.ok(Array.isArray(value.checks))
assert.equal(value.checks.length, 6, 'the tool reports all six install checks')
assert.ok(Array.isArray(value.plugins.failures))
console.log('tool returned: level=%s mounted=%s failed=%s', value.level, value.plugins.mounted, value.plugins.failed)

const blocks = tool.output.render({}, value)
assert.ok(Array.isArray(blocks) && blocks.length >= 1)
assert.equal(blocks[0].type, 'text')
assert.match(blocks[0].text, /Plugins: \d+ mounted/)
console.log('rendered blocks:', blocks.length)

console.log('\nhost resolution: all assertions passed')
