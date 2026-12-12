#!/usr/bin/env node
// Clean-install smoke test for the exact release tarballs.
// With --artifacts <dir> it installs the already-packed tarballs from that directory
// (the bytes the release build uploaded); otherwise it packs fresh ones for local use.
// Requires `pnpm build` first; CI runs `release.mjs pack` and then `pnpm smoke --artifacts ...`.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { EXPECTED, packRelease, verifyManifest } from './release.mjs'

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

function run(command, args, options = {}) {
  const res = spawnSync(command, args, { encoding: 'utf8', timeout: 180_000, ...options })
  return { status: res.status, out: String(res.stdout ?? ''), err: String(res.stderr ?? '') }
}

function installTarball(tarball, project) {
  const home = join(project, 'home')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(project, 'package.json'), `${JSON.stringify({ name: 'smoke-install', private: true, type: 'module' }, null, 2)}\n`)
  const res = run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', '--offline', tarball], {
    cwd: project,
    env: { ...process.env, HOME: home, npm_config_cache: join(home, '.npm'), npm_config_loglevel: 'error' },
  })
  if (res.status !== 0) throw new Error(`npm install failed for ${tarball}: ${(res.err || res.out).trim().split('\n').slice(-8).join('\n')}`)
}

const installedRoot = (project, name) => join(project, 'node_modules', ...name.split('/'))
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex')

export async function main(argv) {
  const options = parseArgs(argv)
  const repo = resolve(String(options.repo ?? process.cwd()))
  const artifactsDir = options.artifacts ? resolve(String(options.artifacts)) : null
  const packDir = mkdtempSync(join(tmpdir(), 'smoke-pack-'))
  const projects = []
  try {
    let manifest
    let baseDir
    if (artifactsDir) {
      const manifestPath = join(artifactsDir, 'release-manifest.json')
      if (!existsSync(manifestPath)) return fail([`no release manifest in ${artifactsDir}; run node scripts/release.mjs pack --out ${artifactsDir} first`])
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      const errors = verifyManifest(manifest, artifactsDir)
      if (errors.length > 0) return fail([...errors, 'the packed artifacts do not match their recorded checksums'])
      baseDir = artifactsDir
    } else {
      const packed = packRelease({ repo, outDir: packDir })
      if (!packed.ok) {
        const hint = packed.errors.some((error) => /dist\/|missing required file/.test(error)) ? ' — run `pnpm build` before `pnpm smoke`' : ''
        return fail([...packed.errors, `clean install cannot be tested${hint}`])
      }
      manifest = packed.manifest
      baseDir = packDir
    }
    const report = []
    for (const expected of EXPECTED) {
      const entry = manifest.packages.find((pkg) => pkg.name === expected.name)
      if (!entry) return fail([`release manifest is missing ${expected.name}`])
      const tarball = join(baseDir, entry.tarball)
      if (sha256(readFileSync(tarball)) !== entry.sha256) return fail([`${expected.name}: tarball sha256 does not match the manifest`])
      const project = mkdtempSync(join(tmpdir(), 'smoke-project-'))
      projects.push(project)
      installTarball(tarball, project)
      const root = installedRoot(project, entry.name)
      const installed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
      const checks = ['exact tarball sha256 matches the manifest']
      if (installed.version !== entry.version) throw new Error(`${entry.name}: installed version ${installed.version} is not ${entry.version}`)
      if (installed.contentPolicy?.class !== 'dual-use') throw new Error(`${entry.name}: installed package.json lost contentPolicy.class=dual-use`)
      if (!existsSync(join(root, 'DISCLOSURE')) || !existsSync(join(root, 'LICENSE'))) throw new Error(`${entry.name}: installed tarball is missing DISCLOSURE or LICENSE`)
      checks.push('dual-use metadata, DISCLOSURE and LICENSE present')
      if (expected.name === EXPECTED[0].name) {
        const cli = join(root, 'dist', 'cli.js')
        if (!existsSync(cli)) throw new Error(`${entry.name}: installed tarball has no dist/cli.js`)
        const versionRun = run(process.execPath, [cli, '--version'], { cwd: project, env: { ...process.env, HOME: join(project, 'home') } })
        if (versionRun.status !== 0) throw new Error(`${entry.name}: dist/cli.js --version failed: ${(versionRun.err || versionRun.out).trim()}`)
        if (!versionRun.out.includes(entry.version)) throw new Error(`${entry.name}: dist/cli.js --version output ${JSON.stringify(versionRun.out.trim())} does not include ${entry.version}`)
        if (!existsSync(join(project, 'node_modules', '.bin', 'dsh-reverse-agent'))) throw new Error(`${entry.name}: clean install did not create the dsh-reverse-agent bin link`)
        checks.push('dist/cli.js --version prints the package version', 'bin link created by clean install')
      } else {
        const probe = join(project, 'probe.mjs')
        writeFileSync(probe, `import * as mod from ${JSON.stringify(pathToFileURL(join(root, 'dist', 'index.js')).href)}\nif (Object.keys(mod).length === 0) throw new Error('module namespace is empty')\nconsole.log('import-ok')\n`)
        const probeRun = run(process.execPath, [probe], { cwd: project, env: { ...process.env, HOME: join(project, 'home') } })
        if (probeRun.status !== 0) throw new Error(`${entry.name}: ESM import of dist/index.js failed in isolation: ${(probeRun.err || probeRun.out).trim().split('\n').slice(-6).join('\n')}`)
        checks.push('dist/index.js imports as ESM in isolation')
      }
      report.push({ name: entry.name, version: entry.version, sha256: entry.sha256, checks })
    }
    if (options.json) console.log(JSON.stringify({ ok: true, mode: artifactsDir ? 'packed-artifact' : 'fresh-pack', packages: report }, null, 2))
    else for (const pkg of report) console.log(`smoke: ${pkg.name}@${pkg.version} ok (sha256 ${pkg.sha256.slice(0, 16)}…, ${pkg.checks.length} checks)`)
    return 0
  } catch (error) {
    return fail([error.message])
  } finally {
    rmSync(packDir, { recursive: true, force: true })
    for (const project of projects) rmSync(project, { recursive: true, force: true })
  }
}

function fail(errors) {
  for (const error of errors) console.error(`smoke: ${error}`)
  return 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }).catch((error) => { console.error(`smoke: ${error.message}`); process.exitCode = 1 })
}
