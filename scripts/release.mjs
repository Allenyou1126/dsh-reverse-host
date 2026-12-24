#!/usr/bin/env node
// Release pipeline: toolchain/tag verification, deterministic packing, staged publishing.
// Invoked from .github/workflows/{ci,release}.yml; see docs/releasing.md.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const REPOSITORY_URL = 'git+https://github.com/Allenyou1126/dsh-reverse-host.git'
export const EXPECTED = [
  { name: '@allenyou/dsh-reverse-agent', directory: 'packages/agent' },
  { name: '@allenyou/dsh-reverse-host', directory: 'packages/provider' },
]
const TOOLCHAIN = { node: '24.22.3', pnpm: '12.22.0', npm: '12.2.3' }
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/
const FORBIDDEN = [/^node_modules\//, /^src\//, /^tests?\//, /^scripts\//, /^\.github\//, /^\.artideck\//, /(^|\/)\.env(\.|$)/, /(^|\/)\.npmrc$/, /^pnpm-lock\.yaml$/, /^tsconfig\.json$/, /^\.git/, /(^|\/)\.DS_Store$/, /\.(pem|key|p12|pfx)$/i, /\.log$/, /^identity/i]

export function parseTag(tag) {
  if (typeof tag !== 'string' || !tag.startsWith('v')) return { ok: false, reason: `tag "${tag}" must look like vMAJOR.MINOR.PATCH` }
  const version = tag.slice(1)
  return SEMVER.test(version) ? { ok: true, version } : { ok: false, reason: `tag "${tag}" is not vMAJOR.MINOR.PATCH (optional prerelease)` }
}
export const isSemver = (value) => typeof value === 'string' && SEMVER.test(value)
export const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const norm = (value) => (typeof value === 'string' ? value.replace(/^\.\//, '') : null)
const has = (value) => Boolean(value) && (Array.isArray(value) ? value.length > 0 : Object.keys(value).length > 0)

export function discover(repo) {
  const dir = join(repo, 'packages')
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { throw new Error(`no packages/ directory in ${repo}`) }
  const packages = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const pkgDir = join(dir, entry.name)
    try { packages.push({ dir: pkgDir, directory: `packages/${entry.name}`, manifest: readJson(join(pkgDir, 'package.json')) }) } catch { /* not a package */ }
  }
  return packages
}

export function validateSet(repo) {
  const errors = []
  let found
  try { found = discover(repo).filter((pkg) => pkg.manifest.private !== true) } catch (error) { return { errors: [error.message], packages: [] } }
  for (const expected of EXPECTED) {
    const match = found.find((pkg) => pkg.manifest.name === expected.name)
    if (!match) errors.push(`missing publishable package ${expected.name}`)
    else if (match.directory !== expected.directory) errors.push(`${expected.name} must live at ${expected.directory}`)
  }
  for (const pkg of found) {
    if (!EXPECTED.some((expected) => expected.name === pkg.manifest.name)) errors.push(`unexpected publishable package ${pkg.manifest.name}: only ${EXPECTED.map((p) => p.name).join(' and ')} may be published`)
  }
  const versions = new Set(found.map((pkg) => pkg.manifest.version))
  if (versions.size > 1) errors.push(`release packages must share one version, found ${[...versions].join(', ')}`)
  return { errors, packages: found }
}

export function manifestErrors(pkg) {
  const { manifest: m, directory } = pkg
  const agent = m.name === EXPECTED[0].name
  const expected = EXPECTED.find((p) => p.name === m.name)
  const errors = []
  const need = (condition, message) => { if (!condition) errors.push(`${m.name}: ${message}`) }
  if (!expected) return [`${m.name}: unexpected package`]
  need(isSemver(m.version), 'version must be semver')
  need(m.type === 'module', 'type must be "module"')
  need(m.license === 'LicenseRef-MITNC-1.0', 'license must be LicenseRef-MITNC-1.0')
  need(m.repository?.url === REPOSITORY_URL, `repository.url must be ${REPOSITORY_URL}`)
  need(m.repository?.directory === directory, `repository.directory must be ${directory}`)
  need(m.publishConfig?.access === 'public', 'publishConfig.access must be "public"')
  need(m.contentPolicy?.class === 'dual-use', 'contentPolicy.class must be "dual-use"')
  need(String(m.engines?.node ?? '').includes(TOOLCHAIN.node), `engines.node must support ${TOOLCHAIN.node}`)
  need(!has(m.scripts), 'package scripts are forbidden (consumers must never execute package code on install)')
  need(!has(m.dependencies) && !has(m.optionalDependencies) && !has(m.bundleDependencies), 'dependencies must be empty: the tarball is self-contained')
  const files = Array.isArray(m.files) ? m.files : []
  need(files.length > 0, 'files must be a non-empty array')
  if (agent) {
    need(m.bin?.['dsh-reverse-agent'] === 'dist/cli.js', 'bin["dsh-reverse-agent"] must be dist/cli.js')
    for (const file of ['dist', 'vendor', 'DISCLOSURE', 'LICENSE']) need(files.includes(file), `files must include "${file}"`)
  } else {
    need(Boolean(m.engines?.dsh), 'engines.dsh is required')
    need(norm(m.main) === 'dist/index.js', 'main must be dist/index.js')
    need(norm(m.exports?.['.']) === 'dist/index.js', 'exports["."] must be ./dist/index.js')
    need(m.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch must be ./cordis.patch.yml')
    need(m.dsh?.client?.platform === 'web', 'dsh.client.platform must be "web"')
    need(Array.isArray(m.dsh?.client?.inject) && m.dsh.client.inject.length > 0, 'dsh.client.inject must list injected client modules')
    for (const file of ['dist', 'cordis.patch.yml', 'icon.svg', 'locale', 'DISCLOSURE', 'LICENSE']) need(files.includes(file), `files must include "${file}"`)
  }
  return errors
}

export function npmPack(pkgDir) {
  const temp = mkdtempSync(join(tmpdir(), 'release-pack-'))
  try {
    const res = spawnSync(process.env.RELEASE_NPM_BIN ?? 'npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', temp, pkgDir], { encoding: 'utf8', timeout: 180_000 })
    if (res.status !== 0) throw new Error(`npm pack failed for ${pkgDir}: ${(res.stderr || res.stdout || '').trim()}`)
    const info = Object.values(JSON.parse(res.stdout))[0]
    if (!info?.filename) throw new Error(`npm pack reported no tarball for ${pkgDir}`)
    return { info, raw: readFileSync(join(temp, info.filename)) }
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

export function collectImports(source) {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
  const specifiers = new Set()
  for (const re of [/\bimport\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g, /\bexport\s+[^'";]*?\s+from\s+['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g, /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g]) {
    for (const match of text.matchAll(re)) specifiers.add(match[1])
  }
  return [...specifiers]
}

const BUILTINS = new Set(builtinModules)
const isBare = (spec) => !spec.startsWith('.') && !spec.startsWith('/') && !spec.startsWith('#') && !spec.startsWith('node:') && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(spec) && !BUILTINS.has(spec)

export function packErrors(pkg, packed) {
  const m = pkg.manifest
  const errors = []
  const files = new Set(packed.info.files.map((file) => file.path))
  const required = ['package.json', 'DISCLOSURE', 'LICENSE']
  if (m.name === EXPECTED[0].name) required.push('dist/cli.js', 'vendor/daemon.js')
  else required.push(norm(m.main), norm(m.exports?.['./client']), norm(m.dsh?.bundle?.patch))
  for (const file of required.filter(Boolean)) if (!files.has(file)) errors.push(`${m.name}: tarball is missing required file ${file}`)
  for (const file of files) for (const pattern of FORBIDDEN) {
    if (pattern.test(file)) { errors.push(`${m.name}: tarball contains forbidden path ${file}`); break }
  }
  if (m.name !== EXPECTED[0].name && ![...files].some((file) => /^locale\/[^/]+\.json$/.test(file))) {
    errors.push(`${m.name}: tarball has no locale/*.json file`)
  }
  // The agent CLI must run anywhere, so it may only use node: builtins and bundled code.
  // The provider's host/client entries may import modules the DSH runtime or web client
  // module table provides (cordis, react, react/jsx-runtime, injected client modules):
  // those are host-provided and are deliberately not checked against dependencies.
  const runtime = m.name === EXPECTED[0].name
    ? [...files].filter((file) => (file.startsWith('dist/') || file.startsWith('vendor/')) && file.endsWith('.js'))
    : []
  for (const file of runtime) {
    let source
    try { source = readFileSync(join(pkg.dir, file), 'utf8') } catch { continue }
    for (const spec of collectImports(source)) {
      if (isBare(spec)) errors.push(`${m.name}: ${file} imports bare module "${spec}"; the agent CLI must be self-contained (node: builtins and bundled code only)`)
    }
  }
  if (m.name === EXPECTED[0].name) {
    const cli = packed.info.files.find((file) => file.path === 'dist/cli.js')
    if (cli && (cli.mode & 0o111) === 0) errors.push(`${m.name}: dist/cli.js must be executable in the tarball`)
    if (files.has('dist/cli.js')) {
      const firstLine = readFileSync(join(pkg.dir, 'dist/cli.js'), 'utf8').split('\n')[0]
      if (!firstLine.startsWith('#!/usr/bin/env node')) errors.push(`${m.name}: dist/cli.js must start with #!/usr/bin/env node`)
    }
  }
  return errors
}

const sha = (algo, buffer, encoding = 'hex') => createHash(algo).update(buffer).digest(encoding)

export function packRelease({ repo = process.cwd(), outDir, tag = null } = {}) {
  const set = validateSet(repo)
  const errors = [...set.errors]
  if (tag !== null) {
    const parsed = parseTag(tag)
    if (!parsed.ok) return { ok: false, errors: [parsed.reason] }
    for (const pkg of set.packages) if (pkg.manifest.version !== parsed.version) errors.push(`${pkg.manifest.name}: version ${pkg.manifest.version} does not match tag ${tag}`)
  }
  for (const pkg of set.packages) errors.push(...manifestErrors(pkg))
  if (errors.length > 0) return { ok: false, errors }
  const built = []
  for (const expected of EXPECTED) {
    const pkg = set.packages.find((candidate) => candidate.manifest.name === expected.name)
    let packed
    try { packed = npmPack(pkg.dir) } catch (error) { errors.push(error.message); continue }
    const pkgErrors = packErrors(pkg, packed)
    if (pkgErrors.length > 0) { errors.push(...pkgErrors); continue }
    built.push({ pkg, raw: packed.raw, files: packed.info.files.map((file) => file.path).sort() })
  }
  if (errors.length > 0) return { ok: false, errors }
  const manifest = {
    schemaVersion: 1,
    repository: REPOSITORY_URL,
    tag,
    packages: built.map(({ pkg, raw, files }) => ({
      name: pkg.manifest.name,
      version: pkg.manifest.version,
      directory: pkg.directory,
      tarball: `${pkg.manifest.name.replace(/^@/, '').replace(/\//g, '-')}-${pkg.manifest.version}.tgz`,
      size: raw.length,
      sha256: sha('sha256', raw),
      shasum: sha('sha1', raw),
      integrity: `sha512-${sha('sha512', raw, 'base64')}`,
      files,
    })),
  }
  if (outDir) {
    mkdirSync(outDir, { recursive: true })
    for (const [index, entry] of built.entries()) writeFileSync(join(outDir, manifest.packages[index].tarball), entry.raw)
    writeFileSync(join(outDir, 'release-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  }
  return { ok: true, manifest, errors: [] }
}

export function verifyManifest(manifest, baseDir) {
  const errors = []
  if (manifest?.schemaVersion !== 1) errors.push('manifest schemaVersion must be 1')
  const names = (manifest?.packages ?? []).map((pkg) => pkg.name)
  for (const expected of EXPECTED) if (!names.includes(expected.name)) errors.push(`manifest is missing ${expected.name}`)
  for (const name of names) if (!EXPECTED.some((expected) => expected.name === name)) errors.push(`manifest contains unexpected package ${name}`)
  const versions = new Set((manifest?.packages ?? []).map((pkg) => pkg.version))
  if (versions.size !== 1) errors.push('both packages must share one version')
  for (const pkg of manifest?.packages ?? []) {
    if (!isSemver(pkg.version)) errors.push(`${pkg.name}: invalid version`)
    let raw
    try { raw = readFileSync(join(baseDir, pkg.tarball)) } catch { errors.push(`${pkg.name}: missing tarball ${pkg.tarball}`); continue }
    if (sha('sha256', raw) !== pkg.sha256) errors.push(`${pkg.name}: tarball sha256 does not match the manifest`)
    if (sha('sha1', raw) !== pkg.shasum) errors.push(`${pkg.name}: tarball shasum does not match the manifest`)
    if (`sha512-${sha('sha512', raw, 'base64')}` !== pkg.integrity) errors.push(`${pkg.name}: tarball integrity does not match the manifest`)
  }
  return errors
}

function tail(text, lines = 12) {
  return String(text ?? '').trim().split('\n').slice(-lines).join('\n')
}

function runNpm(args, env) {
  const res = spawnSync(process.env.RELEASE_NPM_BIN ?? 'npm', args, { encoding: 'utf8', env, timeout: 180_000 })
  return { status: res.status, out: String(res.stdout ?? ''), err: String(res.stderr ?? '') }
}

function registryHost(registry) {
  try { return new URL(registry).host } catch { return 'registry.npmjs.org' }
}

export function reconcile(manifest, published, staged) {
  return manifest.packages.map((pkg) => {
    const pub = published[pkg.name]
    if (pub && pub.version === pkg.version) {
      const integritySame = !pub.dist?.integrity || pub.dist.integrity === pkg.integrity
      const shasumSame = !pub.dist?.shasum || pub.dist.shasum === pkg.shasum
      const same = (pub.dist?.integrity || pub.dist?.shasum) && integritySame && shasumSame
      return same
        ? { ...pkg, state: 'published-identical' }
        : { ...pkg, state: 'conflict', reason: `${pkg.name}@${pkg.version} is already published with different bytes; refusing to overwrite it` }
    }
    const matches = staged.filter((item) => item.packageName === pkg.name && item.version === pkg.version)
    if (matches.length > 0) {
      const same = matches.every((item) => item.shasum === pkg.shasum)
      return same
        ? { ...pkg, state: 'staged-identical', stageId: matches[0].id ?? null }
        : { ...pkg, state: 'conflict', reason: `${pkg.name}@${pkg.version} is already staged with different bytes; refusing to overwrite the duplicate` }
    }
    return { ...pkg, state: 'stage' }
  })
}

export function publish({ manifestPath, baseDir = process.cwd(), tag = null, registry = 'https://registry.npmjs.org', dryRun = false, env = process.env } = {}) {
  // npm treats a bare dir/name.tgz as GitHub shorthand. Use the same absolute
  // directory for the digest checks and for the npm package spec.
  baseDir = resolve(baseDir)
  let manifest
  try { manifest = readJson(manifestPath) } catch (error) { return { ok: false, errors: [`cannot read manifest ${manifestPath}: ${error.message}`] } }
  const errors = verifyManifest(manifest, baseDir)
  if (tag !== null) {
    const parsed = parseTag(tag)
    if (!parsed.ok) errors.push(parsed.reason)
    else for (const pkg of manifest.packages) if (pkg.version !== parsed.version) errors.push(`${pkg.name}: version ${pkg.version} does not match tag ${tag}`)
    if (manifest.tag && manifest.tag !== tag) errors.push(`manifest tag ${manifest.tag} does not match ${tag}`)
  }
  if (errors.length > 0) return { ok: false, errors }

  const token = String(env.NODE_AUTH_TOKEN ?? '').trim()
  const oidc = Boolean(env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)
  const mode = token ? 'token' : oidc ? 'oidc' : 'none'
  const commandFor = (pkg) => ['npm', 'stage', 'publish', join(baseDir, pkg.tarball), '--access', 'public', '--ignore-scripts', '--registry', registry, ...(mode === 'oidc' ? ['--provenance'] : [])]
  if (dryRun) return { ok: true, mode: 'dry-run', tag, packages: manifest.packages.map((pkg) => ({ ...pkg, state: 'unverified', command: commandFor(pkg) })) }
  if (mode === 'none') return { ok: false, errors: ['no auth: export the NPM_STAGE_TOKEN environment secret (first release) or run with OIDC (id-token: write) so npm stage publish can authenticate'] }

  const npmEnv = { ...env }
  let tempNpmrc = null
  if (mode === 'token') {
    tempNpmrc = mkdtempSync(join(tmpdir(), 'release-npmrc-'))
    writeFileSync(join(tempNpmrc, '.npmrc'), `//${registryHost(registry)}/:_authToken=\${NODE_AUTH_TOKEN}\n`, { mode: 0o600 })
    npmEnv.NPM_CONFIG_USERCONFIG = join(tempNpmrc, '.npmrc')
  }
  const clean = (text) => (token ? String(text).split(token).join('<redacted>') : String(text))
  try {
    const published = {}
    for (const pkg of manifest.packages) {
      const res = runNpm(['view', `${pkg.name}@${pkg.version}`, '--json', '--registry', registry], npmEnv)
      if (res.status !== 0) {
        if (!/E404|404 Not Found/.test(`${res.out}${res.err}`)) return { ok: false, errors: [`npm view failed for ${pkg.name}: ${clean(tail(res.err || res.out))}`] }
        published[pkg.name] = null
      } else {
        const parsed = JSON.parse(res.out)
        published[pkg.name] = Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed
      }
    }
    const readStaged = () => {
      const items = []
      let known = true
      for (const pkg of manifest.packages) {
        const res = runNpm(['stage', 'list', pkg.name, '--json', '--registry', registry], npmEnv)
        if (res.status !== 0) { known = false; continue }
        try { items.push(...JSON.parse(res.out || '[]')) } catch { known = false }
      }
      return { items, known }
    }
    const stagedListing = readStaged()
    let states = reconcile(manifest, published, stagedListing.items)
    const conflicts = states.filter((state) => state.state === 'conflict')
    if (conflicts.length > 0) return { ok: false, errors: conflicts.map((c) => c.reason) }
    const results = states.map((state) => ({ ...state }))
    for (const pkg of manifest.packages) {
      const state = states.find((entry) => entry.name === pkg.name)
      if (!state || state.state !== 'stage') continue
      const command = commandFor(state)
      const res = runNpm(command.slice(1), npmEnv)
      if (res.status === 0) {
        const stageId = /staged with id ([0-9a-f-]{36})/i.exec(res.out)?.[1] ?? null
        Object.assign(results.find((entry) => entry.name === state.name), { state: 'staged', stageId })
        continue
      }
      if (!/\bE409\b|\b409 Conflict\b/i.test(`${res.err}\n${res.out}`)) {
        return { ok: false, errors: [`staging ${state.name} failed: ${clean(tail(res.err || res.out))}`] }
      }
      // A conflict can mean a concurrent run staged the same bytes: re-check before failing.
      const afterPublished = {}
      for (const pkg of manifest.packages) {
        const view = runNpm(['view', `${pkg.name}@${pkg.version}`, '--json', '--registry', registry], npmEnv)
        const parsed = view.status === 0 ? JSON.parse(view.out) : null
        afterPublished[pkg.name] = Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed
      }
      const recheck = readStaged()
      states = reconcile(manifest, afterPublished, recheck.items)
      const recovered = states.find((entry) => entry.name === state.name)
      Object.assign(results.find((entry) => entry.name === state.name), recovered)
      if (recovered.state === 'conflict' || recovered.state === 'stage' || !recheck.known) {
        return { ok: false, errors: [`staging ${state.name} failed and the duplicate could not be verified${recheck.known ? '' : ' (npm stage list is unavailable under this auth, e.g. OIDC; inspect with an interactive 2FA session)'}: ${clean(tail(res.err || res.out))}`] }
      }
    }
    const report = { ok: true, mode, tag, stagedListing: stagedListing.known ? 'read' : 'unavailable', packages: results }
    const summaryPath = env.GITHUB_STEP_SUMMARY
    if (summaryPath) appendFileSync(summaryPath, summaryMarkdown(report))
    return report
  } finally {
    if (tempNpmrc) rmSync(tempNpmrc, { recursive: true, force: true })
  }
}

function summaryMarkdown(report) {
  const lines = [
    `## npm staging${report.tag ? ` — ${report.tag}` : ''}`, '',
    '| package | version | state | stage id | sha256 |',
    '| --- | --- | --- | --- | --- |',
    ...report.packages.map((pkg) => `| \`${pkg.name}\` | ${pkg.version} | ${pkg.state} | ${pkg.stageId ?? ''} | \`${pkg.sha256.slice(0, 16)}…\` |`),
    '',
  ]
  const staged = report.packages.filter((pkg) => pkg.state === 'staged' && pkg.stageId)
  if (staged.length > 0) {
    lines.push('Owner approval (npm 2FA, never automated):', '')
    for (const pkg of staged) lines.push(`- \`npm stage approve ${pkg.stageId}\` — ${pkg.name}@${pkg.version}`)
    lines.push('', 'Inspect with `npm stage view <id>` or `npm stage download <id>`; reject with `npm stage reject <id>`.', '')
  }
  return `${lines.join('\n')}\n`
}

export function verifyTag({ tag, sha, repo = process.cwd(), mainRef = 'origin/main' }) {
  const parsed = parseTag(tag)
  if (!parsed.ok) return { ok: false, errors: [parsed.reason] }
  const set = validateSet(repo)
  const errors = [...set.errors]
  for (const pkg of set.packages) {
    errors.push(...manifestErrors(pkg))
    if (pkg.manifest.version !== parsed.version) errors.push(`${pkg.manifest.name}: version ${pkg.manifest.version} does not match tag ${tag}`)
  }
  if (errors.length > 0) return { ok: false, errors }
  const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  const tagCommit = git('rev-parse', '--verify', '--quiet', `${tag}^{commit}`)
  if (tagCommit.status !== 0) return { ok: false, errors: [`missing tag ${tag}`] }
  const commit = tagCommit.stdout.trim()
  if (sha && !(commit.startsWith(sha) || sha.startsWith(commit))) {
    return { ok: false, errors: [`checked-out commit ${sha} does not match tag ${tag} commit ${commit}`] }
  }
  if (!sha) {
    const head = git('rev-parse', 'HEAD')
    if (head.status !== 0 || head.stdout.trim() !== commit) return { ok: false, errors: [`HEAD does not point at tag ${tag} commit ${commit}; check out the tag`] }
  }
  const main = git('rev-parse', '--verify', '--quiet', mainRef)
  if (main.status !== 0) return { ok: false, errors: [`main ref ${mainRef} is missing; fetch it first (git fetch origin main)`] }
  const ancestor = git('merge-base', '--is-ancestor', commit, mainRef)
  if (ancestor.status !== 0) return { ok: false, errors: [`tag ${tag} commit ${commit} is not on ${mainRef}: releases must be merged to main`] }
  return { ok: true, tag, version: parsed.version, commit, mainRef, packages: set.packages.map((pkg) => ({ name: pkg.manifest.name, version: pkg.manifest.version })) }
}

export function verifyToolchain({ check = ['node', 'pnpm', 'npm'], expected = TOOLCHAIN } = {}) {
  const actual = { node: process.versions.node }
  for (const tool of ['pnpm', 'npm']) {
    if (!check.includes(tool)) continue
    const res = spawnSync(tool, ['--version'], { encoding: 'utf8' })
    actual[tool] = res.status === 0 ? res.stdout.trim() : null
  }
  const errors = []
  for (const tool of check) {
    if (actual[tool] !== expected[tool]) errors.push(`${tool} ${actual[tool] ?? '(missing)'} does not match pinned ${expected[tool]}`)
  }
  return { ok: errors.length === 0, errors, expected, checked: check, ...actual }
}

function parseArgs(argv) {
  const options = { _: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) { options._.push(arg); continue }
    const key = arg.slice(2)
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith('--')) { options[key] = next; index += 1 } else options[key] = true
  }
  return options
}

export async function main(argv) {
  const options = parseArgs(argv)
  const command = options._[0]
  const json = (value) => console.log(JSON.stringify(value, null, 2))
  const fail = (result) => {
    for (const error of result.errors ?? []) console.error(`release: ${error}`)
    return 1
  }
  if (command === 'toolchain') {
    const check = options.check ? String(options.check).split(',').map((tool) => tool.trim()) : ['node', 'pnpm', 'npm']
    const expected = {
      node: options['expect-node'] ? String(options['expect-node']) : TOOLCHAIN.node,
      pnpm: options['expect-pnpm'] ? String(options['expect-pnpm']) : TOOLCHAIN.pnpm,
      npm: options['expect-npm'] ? String(options['expect-npm']) : TOOLCHAIN.npm,
    }
    const result = verifyToolchain({ check, expected })
    if (json) json(result)
    return result.ok ? 0 : fail(result)
  }
  if (command === 'tag') {
    const result = verifyTag({ tag: String(options.tag ?? ''), sha: options.sha ? String(options.sha) : undefined, repo: String(options.repo ?? process.cwd()), mainRef: String(options['main-ref'] ?? 'origin/main') })
    if (result.ok) { json(result); return 0 }
    return fail(result)
  }
  if (command === 'pack') {
    const result = packRelease({ repo: String(options.repo ?? process.cwd()), outDir: String(options.out ?? 'release-artifacts'), tag: options.tag ? String(options.tag) : null })
    if (!result.ok) return fail(result)
    const summaryPath = process.env.GITHUB_STEP_SUMMARY
    if (summaryPath) {
      const rows = result.manifest.packages.map((pkg) => `| \`${pkg.name}\` | ${pkg.version} | \`${pkg.tarball}\` | \`${pkg.sha256}\` | \`${pkg.integrity}\` |`)
      appendFileSync(summaryPath, ['## Release tarballs', '', '| package | version | tarball | sha256 | integrity |', '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n'))
    }
    json(result.manifest)
    return 0
  }
  if (command === 'publish') {
    const manifestPath = String(options.manifest ?? '')
    const result = publish({ manifestPath, baseDir: dirname(manifestPath), tag: options.tag ? String(options.tag) : null, registry: String(options.registry ?? 'https://registry.npmjs.org'), dryRun: options['dry-run'] === true })
    if (!result.ok) return fail(result)
    json(result)
    return 0
  }
  console.error('usage: release.mjs <toolchain|tag|pack|publish> [options]')
  return 2
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }).catch((error) => { console.error(`release: ${error.message}`); process.exitCode = 1 })
}
