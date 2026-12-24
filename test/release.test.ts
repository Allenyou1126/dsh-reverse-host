import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const RELEASE = join(ROOT, 'scripts', 'release.mjs')
const SMOKE = join(ROOT, 'scripts', 'smoke.mjs')
const CI = join(ROOT, '.github', 'workflows', 'ci.yml')
const RELEASE_WORKFLOW = join(ROOT, '.github', 'workflows', 'release.yml')
const DOC = join(ROOT, 'docs', 'releasing.md')
const AGENT = '@allenyou/dsh-reverse-agent'
const PROVIDER = '@allenyou/dsh-reverse-host'
const REPO_URL = 'git+https://github.com/Allenyou1126/dsh-reverse-host.git'
const dirs: string[] = []

function tmp(prefix = 'release-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
test.after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })

function env(extra: Record<string, string> = {}): Record<string, string> {
  const result: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? tmpdir() }
  for (const key of ['TMPDIR', 'LANG']) if (process.env[key]) result[key] = process.env[key] as string
  return { ...result, ...extra }
}

function run(script: string, args: string[], options: { cwd?: string, env?: Record<string, string> } = {}) {
  const res = spawnSync(process.execPath, [script, ...args], { cwd: options.cwd ?? ROOT, env: env(options.env), encoding: 'utf8', timeout: 180_000 })
  return { code: res.status, out: String(res.stdout ?? ''), err: String(res.stderr ?? '') }
}

function writeFile(path: string, content: string, mode?: number): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
  if (mode) chmodSync(path, mode)
}
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

function manifest(name: string, directory: string, extra: Record<string, unknown> = {}) {
  const agent = name === AGENT
  return {
    name, version: '0.1.0', type: 'module', license: 'LicenseRef-MITNC-1.0', author: 'Allenyou1126',
    repository: { type: 'git', url: REPO_URL, directory },
    engines: { node: '^24.22.3 || >=26.13.1' }, publishConfig: { access: 'public' },
    contentPolicy: { class: 'dual-use' },
    ...(agent
      ? { bin: { 'dsh-reverse-agent': 'dist/cli.js' }, files: ['dist', 'vendor', 'DISCLOSURE', 'LICENSE'] }
      : {
          engines: { node: '^24.22.3 || >=26.13.1', dsh: '^0.4.0-alpha.1' },
          main: './dist/index.js',
          exports: { '.': './dist/index.js', './package.json': './package.json', './client': './dist/client.js', './icon': './icon.svg', './locale/*.json': './locale/*.json', './cordis.patch.yml': './cordis.patch.yml' },
          dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-renderer'] } },
          files: ['dist', 'cordis.patch.yml', 'icon.svg', 'locale', 'DISCLOSURE', 'LICENSE'],
        }),
    ...extra,
  }
}

function fixture(options: { omit?: string[], extra?: Record<string, string>, agent?: Record<string, unknown>, provider?: Record<string, unknown>, cli?: string, index?: string, client?: string } = {}) {
  const repo = tmp('release-repo-')
  const files: Record<string, string> = {
    'packages/agent/package.json': `${JSON.stringify(manifest(AGENT, 'packages/agent', options.agent), null, 2)}\n`,
    'packages/agent/dist/cli.js': options.cli ?? "#!/usr/bin/env node\nconsole.log('0.1.0')\n",
    'packages/agent/vendor/daemon.js': 'export const daemon = true\n',
    'packages/agent/DISCLOSURE': 'Dual-use software. Use only on systems you own or are authorized to test.\n',
    'packages/agent/LICENSE': 'MIT + NO CLAUDE License (MITNC-1.0)\n\nCopyright (c) 2026 Allenyou1126\n',
    'packages/provider/package.json': `${JSON.stringify(manifest(PROVIDER, 'packages/provider', options.provider), null, 2)}\n`,
    'packages/provider/dist/index.js': options.index ?? "export const name = '@allenyou/dsh-reverse-host'\nexport default { name }\n",
    'packages/provider/dist/client.js': options.client ?? "export const platform = 'web'\n",
    'packages/provider/cordis.patch.yml': "- insert:\n    - id: dsh-reverse-host\n      name: '@allenyou/dsh-reverse-host'\n",
    'packages/provider/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n',
    'packages/provider/locale/en.json': '{"title":"Reverse Host"}\n',
    'packages/provider/DISCLOSURE': 'Dual-use software. Use only on systems you own or are authorized to test.\n',
    'packages/provider/LICENSE': 'MIT + NO CLAUDE License (MITNC-1.0)\n\nCopyright (c) 2026 Allenyou1126\n',
    'packages/protocol/package.json': `${JSON.stringify({ name: '@allenyou/dsh-reverse-protocol', version: '0.1.0', private: true }, null, 2)}\n`,
    ...options.extra,
  }
  for (const rel of options.omit ?? []) delete files[rel]
  for (const [rel, content] of Object.entries(files)) writeFile(join(repo, rel), content)
  if (existsSync(join(repo, 'packages/agent/dist/cli.js'))) chmodSync(join(repo, 'packages/agent/dist/cli.js'), 0o755)
  return repo
}

function packRepo(repo = fixture()): { out: string, manifest: any } {
  const out = tmp('release-out-')
  const res = run(RELEASE, ['pack', '--repo', repo, '--out', out])
  assert.equal(res.code, 0, `${res.err}${res.out}`)
  return { out, manifest: readJson(join(out, 'release-manifest.json')) }
}

interface FakeNpm { dir: string, bin: string, log: string, config: (value: Record<string, unknown>) => void, calls: () => any[] }

function fakeNpm(): FakeNpm {
  const dir = tmp('fake-npm-')
  const bin = join(dir, 'bin')
  writeFile(join(bin, 'npm'), `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path')
const cfgPath = path.join(process.env.FAKE_NPM_DIR, 'config.json')
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
const args = process.argv.slice(2)
const userconfig = process.env.NPM_CONFIG_USERCONFIG ? fs.readFileSync(process.env.NPM_CONFIG_USERCONFIG, 'utf8') : null
fs.appendFileSync(path.join(process.env.FAKE_NPM_DIR, 'npm.log'), JSON.stringify({ args, hasToken: Boolean(process.env.NODE_AUTH_TOKEN), userconfig }) + '\\n')
if (args[0] === 'view') {
  const hit = (cfg.views || {})[args[1]]
  if (hit) { process.stdout.write(JSON.stringify(hit)); process.exit(0) }
  process.stderr.write('npm error code E404\\nnpm error 404 Not Found\\n'); process.exit(1)
}
if (args[0] === 'stage' && args[1] === 'list') { if (cfg.stageListFails) { process.stderr.write('npm error code E401\\n'); process.exit(1) } process.stdout.write(JSON.stringify(cfg.stageItems || [])); process.exit(0) }
if (args[0] === 'stage' && args[1] === 'publish') {
  if (cfg.publishFails) { process.stderr.write('npm error code ' + (cfg.errorCode || 'E409') + '\\n'); process.exit(1) }
  const id = (cfg.stageIds || []).shift() || '00000000-0000-4000-8000-000000000000'
  fs.writeFileSync(cfgPath, JSON.stringify(cfg))
  process.stdout.write('+ staged (staged with id ' + id + ')\\n'); process.exit(0)
}
process.stderr.write('fake npm: unexpected ' + args.join(' ')); process.exit(64)
`, 0o755)
  const config = (value: Record<string, unknown>) => writeFileSync(join(dir, 'config.json'), JSON.stringify(value))
  return { dir, bin, log: join(dir, 'npm.log'), config, calls: () => existsSync(join(dir, 'npm.log')) ? readFileSync(join(dir, 'npm.log'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [] }
}

function publishArgs(manifestPath: string, fake: FakeNpm, extra: string[] = [], extraEnv: Record<string, string> = {}) {
  return run(RELEASE, ['publish', '--manifest', manifestPath, '--registry', 'https://registry.npmjs.org', ...extra], {
    env: { PATH: `${fake.bin}:${process.env.PATH ?? ''}`, FAKE_NPM_DIR: fake.dir, NODE_AUTH_TOKEN: 'test-stage-token', ...extraEnv },
  })
}
const stageItemsFor = (manifest: any) => manifest.packages.map((pkg: any, index: number) => ({ id: `11111111-1111-4111-8111-${String(index + 1).padStart(12, '0')}`, packageName: pkg.name, version: pkg.version, shasum: pkg.shasum, status: 'staged' }))
const viewsFor = (manifest: any) => Object.fromEntries(manifest.packages.map((pkg: any) => [`${pkg.name}@${pkg.version}`, { name: pkg.name, version: pkg.version, dist: { integrity: pkg.integrity, shasum: pkg.shasum } }]))
const workflow = (path: string) => parseYaml(readFileSync(path, 'utf8'))
const steps = (job: any): any[] => job?.steps ?? []
const runText = (job: any) => steps(job).map((step) => String(step.run ?? '')).join('\n')
const uses = (job: any) => steps(job).map((step) => String(step.uses ?? '')).filter(Boolean)

// --- workflows --------------------------------------------------------------

test('ci.yml: pinned toolchain, locked install, integration tools and the full gate on main and PRs', () => {
  assert.ok(existsSync(CI), 'ci workflow must exist')
  const wf = workflow(CI)
  assert.deepEqual(wf.on.push.branches, ['main'])
  assert.ok(wf.on.pull_request, 'must run on pull requests')
  assert.equal(wf.on.pull_request_target, undefined)
  assert.deepEqual(wf.permissions, { contents: 'read' })
  assert.ok(wf.concurrency?.group)
  assert.equal(String(wf.env.NODE_VERSION), '24.22.3')
  assert.equal(String(wf.env.PNPM_VERSION), '12.22.0')
  assert.equal(String(wf.env.NPM_VERSION), '12.2.3')
  const job = wf.jobs.verify
  assert.ok(Number(job['timeout-minutes']) > 0)
  const checkout = steps(job).find((step) => String(step.uses).startsWith('actions/checkout@'))
  assert.equal(checkout.with['persist-credentials'], false)
  assert.ok(uses(job).some((line) => line.startsWith('pnpm/action-setup@')))
  assert.ok(uses(job).some((line) => line.startsWith('actions/setup-node@')))
  const run = runText(job)
  assert.match(run, /apt-get install[^\n]*ripgrep[^\n]*openssl|apt-get install[^\n]*openssl[^\n]*ripgrep/, 'ci must install ripgrep and openssl')
  assert.match(run, /npm install --global "npm@\$NPM_VERSION"/)
  assert.match(run, /pnpm install --frozen-lockfile/)
  assert.match(run, /release\.mjs toolchain/)
  for (const command of ['pnpm build', 'pnpm check', 'pnpm test', 'pnpm smoke']) assert.ok(run.includes(command), `ci must run ${command}`)
  assert.ok(run.indexOf('pnpm build') < run.indexOf('pnpm check') && run.indexOf('pnpm check') < run.indexOf('pnpm test') && run.indexOf('pnpm test') < run.indexOf('release.mjs pack'))
  assert.ok(run.indexOf('release.mjs pack') < run.indexOf('pnpm smoke --artifacts release-artifacts'), 'ci must smoke the exact packed tarballs')
  assert.doesNotMatch(JSON.stringify(wf), /secrets\.|write-all|permissions:\s*write/)
})

test('CI and release pin shared actions to the same immutable revisions', () => {
  const {build, publish} = workflow(RELEASE_WORKFLOW).jobs
  const revisions = new Map<string, string>()
  for (const job of [workflow(CI).jobs.verify, build, publish]) {
    for (const ref of uses(job)) {
      assert.match(ref, /^[\w-]+\/[\w-]+@[a-f0-9]{40}$/, 'pin each reviewed action to a full commit SHA')
      const [action, revision] = ref.split('@')
      if (revisions.has(action)) assert.equal(revisions.get(action), revision, action)
      revisions.set(action, revision)
    }
  }
})

test('release.yml: tag-only build verification then minimal-permission staging, no package code in publish', () => {
  assert.ok(existsSync(RELEASE_WORKFLOW), 'release workflow must exist')
  const wf = workflow(RELEASE_WORKFLOW)
  assert.deepEqual(Object.keys(wf.on), ['push'])
  assert.ok(wf.on.push.tags.includes('v*.*.*'))
  assert.equal(wf.on.push.branches, undefined)
  assert.deepEqual(wf.permissions, { contents: 'read' })
  assert.equal(String(wf.concurrency['cancel-in-progress']), 'false')

  const build = wf.jobs.build
  assert.match(String(build.if), /refs\/tags\/v/)
  assert.match(String(build.if), /ref_type/)
  const buildRun = runText(build)
  const checkout = steps(build).find((step) => String(step.uses).startsWith('actions/checkout@'))
  assert.equal(Number(checkout.with['fetch-depth']), 0)
  assert.equal(checkout.with['persist-credentials'], false)
  assert.match(buildRun, /git fetch --no-tags origin main:refs\/remotes\/origin\/main/)
  assert.match(buildRun, /release\.mjs tag --tag "\$GITHUB_REF_NAME" --sha "\$GITHUB_SHA" --main-ref origin\/main/)
  assert.match(buildRun, /apt-get install[^\n]*ripgrep[^\n]*openssl|apt-get install[^\n]*openssl[^\n]*ripgrep/)
  assert.match(buildRun, /pnpm install --frozen-lockfile/)
  for (const command of ['pnpm build', 'pnpm check', 'pnpm test', 'pnpm smoke']) assert.ok(buildRun.includes(command), `build must run ${command}`)
  assert.ok(buildRun.indexOf('release.mjs tag') < buildRun.indexOf('pnpm install'))
  assert.match(buildRun, /release\.mjs pack --tag "\$GITHUB_REF_NAME" --out release-artifacts/)
  assert.match(buildRun, /pnpm smoke --artifacts release-artifacts/)
  assert.ok(buildRun.indexOf('release.mjs pack') < buildRun.indexOf('pnpm smoke --artifacts'), 'build must smoke the exact packed tarballs')
  const upload = steps(build).find((step) => String(step.uses).startsWith('actions/upload-artifact@'))
  assert.equal(upload.with.name, 'release-tarballs')
  assert.equal(upload.with['if-no-files-found'], 'error')
  assert.equal(build.permissions?.['id-token'], undefined)
  assert.doesNotMatch(buildRun, /npm publish|npm stage publish|secrets\./)

  const publish = wf.jobs.publish
  assert.equal(publish.needs, 'build')
  assert.equal(publish.environment?.name ?? publish.environment, 'npm-release')
  assert.deepEqual(publish.permissions, { contents: 'read', 'id-token': 'write' })
  const publishRun = runText(publish)
  assert.match(publishRun, /release\.mjs publish --manifest release-artifacts\/release-manifest\.json --tag "\$GITHUB_REF_NAME"/)
  assert.match(publishRun, /npm install --global "npm@\$NPM_VERSION"/)
  assert.doesNotMatch(publishRun, /\bpnpm (build|check|test|smoke)\b|\bnode [^\n]*dist\/|dist\/cli\.js|--version/)
  assert.doesNotMatch(publishRun, /git push|npm (publish|adduser|login|token)/)
  const download = steps(publish).find((step) => String(step.uses).startsWith('actions/download-artifact@'))
  assert.equal(download.with.name, 'release-tarballs')
  const env = { ...(publish.env ?? {}), ...Object.assign({}, ...steps(publish).map((step) => step.env ?? {})) }
  assert.equal(String(env.NODE_AUTH_TOKEN), '${{ secrets.NPM_STAGE_TOKEN }}')
  assert.doesNotMatch(publishRun, /NPM_STAGE_TOKEN/)
  assert.equal(String(env.NPM_CONFIG_IGNORE_SCRIPTS), 'true')
  assert.equal(String(env.NPM_CONFIG_AUDIT), 'false')
  assert.ok(!uses(publish).some((line) => line.startsWith('pnpm/action-setup@')))
})

test('docs/releasing.md covers owner setup, staged approval, OIDC handoff and retry rules', () => {
  assert.ok(existsSync(DOC), 'docs/releasing.md must exist')
  const text = readFileSync(DOC, 'utf8')
  const lower = text.toLowerCase()
  for (const needle of ['npm-release', 'npm_stage_token', '2fa', 'trusted publisher', 'environment secret', 'required reviewer']) assert.ok(lower.includes(needle), `releasing.md must document "${needle}"`)
  for (const needle of ['24.22.3', '12.22.0', '12.2.3', '--frozen-lockfile', 'pnpm@12.22.0']) assert.ok(text.includes(needle), `releasing.md must pin "${needle}"`)
  for (const needle of ['npm stage publish', 'npm stage list', 'npm stage view', 'npm stage approve', 'npm stage reject', '--access public']) assert.ok(text.includes(needle), `releasing.md must document "${needle}"`)
  for (const needle of ['retry', 'partial', 'mismatch', 'deterministic', 'sha256', 'oidc', 'id-token', 'provenance', 'github release', 'handoff']) assert.ok(lower.includes(needle), `releasing.md must document "${needle}"`)
  assert.ok(lower.includes('never') && lower.includes('direct publish'), 'releasing.md must forbid direct publishing')
})

// --- toolchain / tag --------------------------------------------------------

test('release toolchain checks the exact pinned node, pnpm and npm versions', () => {
  const ok = run(RELEASE, ['toolchain', '--json'])
  assert.equal(ok.code, 0, ok.err)
  assert.deepEqual([JSON.parse(ok.out).node, JSON.parse(ok.out).pnpm, JSON.parse(ok.out).npm], ['24.22.3', '12.22.0', '12.2.3'])
  const bad = run(RELEASE, ['toolchain', '--expect-node', '0.0.1'])
  assert.notEqual(bad.code, 0)
  assert.match(`${bad.out}${bad.err}`, /node/i)
  assert.match(`${bad.out}${bad.err}`, /0\.0\.1/)
})

function gitRepo(): string {
  const repo = fixture()
  const git = (...args: string[]) => {
    const res = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
    assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`)
    return res.stdout.trim()
  }
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'release@example.com')
  git('config', 'user.name', 'Release Test')
  git('add', '-A')
  git('commit', '-q', '-m', 'initial')
  return repo
}

test('release tag verifies main ancestry and both exact scoped names/versions', () => {
  const repo = gitRepo()
  const commit = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
  spawnSync('git', ['-C', repo, 'tag', '-a', 'v0.1.0', '-m', 'release', commit])
  const ok = run(RELEASE, ['tag', '--tag', 'v0.1.0', '--sha', commit, '--main-ref', 'main', '--repo', repo])
  assert.equal(ok.code, 0, `${ok.err}${ok.out}`)
  const report = JSON.parse(ok.out)
  assert.deepEqual(report.packages.map((pkg: any) => pkg.name).sort(), [AGENT, PROVIDER].sort())
  for (const tag of ['1.2.3', 'v1.2', 'v01.2.3']) {
    const bad = run(RELEASE, ['tag', '--tag', tag, '--sha', commit, '--main-ref', 'main', '--repo', repo])
    assert.notEqual(bad.code, 0, `${tag} must be rejected`)
  }
  spawnSync('git', ['-C', repo, 'checkout', '-q', '-b', 'feature'])
  for (const dir of ['packages/agent', 'packages/provider']) {
    const path = join(repo, dir, 'package.json')
    const manifest = readJson(path)
    manifest.version = '0.2.0'
    writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
  }
  writeFile(join(repo, 'feature.txt'), 'x\n')
  spawnSync('git', ['-C', repo, 'add', '-A'])
  spawnSync('git', ['-C', repo, 'commit', '-q', '-m', 'feature'])
  const feature = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
  spawnSync('git', ['-C', repo, 'tag', '-a', 'v0.2.0', '-m', 'feature', feature])
  const offMain = run(RELEASE, ['tag', '--tag', 'v0.2.0', '--sha', feature, '--main-ref', 'main', '--repo', repo])
  assert.notEqual(offMain.code, 0)
  assert.match(`${offMain.out}${offMain.err}`, /main|ancestor/i)
  const mismatch = run(RELEASE, ['tag', '--tag', 'v0.1.0', '--sha', commit, '--main-ref', 'main', '--repo', repo])
  assert.notEqual(mismatch.code, 0)
})

// --- pack -------------------------------------------------------------------

test('release pack produces reproducible exact tarballs with sha256/integrity and a step summary', () => {
  const repo = fixture()
  const out = tmp('release-out-')
  const summary = join(tmp('summary-'), 'summary.md')
  const res = run(RELEASE, ['pack', '--repo', repo, '--out', out], { env: { GITHUB_STEP_SUMMARY: summary } })
  assert.equal(res.code, 0, `${res.err}${res.out}`)
  const manifest = readJson(join(out, 'release-manifest.json'))
  assert.deepEqual(manifest.packages.map((pkg: any) => pkg.name), [AGENT, PROVIDER])
  for (const pkg of manifest.packages) {
    assert.match(pkg.sha256, /^[0-9a-f]{64}$/)
    assert.match(pkg.integrity, /^sha512-/)
    assert.ok(existsSync(join(out, pkg.tarball)))
    assert.ok(pkg.files.includes('DISCLOSURE') && pkg.files.includes('LICENSE'))
  }
  assert.ok(manifest.packages[0].files.includes('dist/cli.js') && manifest.packages[0].files.includes('vendor/daemon.js'))
  assert.ok(manifest.packages[1].files.includes('dist/index.js') && manifest.packages[1].files.includes('cordis.patch.yml'))
  assert.ok(readFileSync(summary, 'utf8').includes(manifest.packages[0].sha256))
  const later = new Date('2001-02-03T04:05:06Z')
  utimesSync(join(repo, 'packages/agent/dist/cli.js'), later, later)
  const second = packRepo(repo)
  assert.equal(second.manifest.packages[0].sha256, manifest.packages[0].sha256, 'packing must be reproducible')
  assert.equal(second.manifest.packages[1].sha256, manifest.packages[1].sha256)
})

test('release pack rejects missing runtime files, non-self-contained CLI and version/tag mismatch', () => {
  const missing = run(RELEASE, ['pack', '--repo', fixture({ omit: ['packages/agent/vendor/daemon.js'] }), '--out', tmp('release-out-')])
  assert.notEqual(missing.code, 0)
  assert.match(`${missing.err}${missing.out}`, /vendor\/daemon\.js/)
  const bare = run(RELEASE, ['pack', '--repo', fixture({ cli: "import { Service } from '@deepseek-ai/cordis'\nconsole.log(Service)\n" }), '--out', tmp('release-out-')])
  assert.notEqual(bare.code, 0)
  assert.match(`${bare.err}${bare.out}`, /self-contained|bare module|@deepseek-ai\/cordis/i)
  const tagged = run(RELEASE, ['pack', '--repo', fixture(), '--out', tmp('release-out-'), '--tag', 'v0.2.0'])
  assert.notEqual(tagged.code, 0)
  assert.match(`${tagged.err}${tagged.out}`, /tag|version/i)
  const hostProvided = run(RELEASE, ['pack', '--repo', fixture({ client: "import react from 'react'\nimport { jsx } from 'react/jsx-runtime'\nexport { react, jsx }\n" }), '--out', tmp('release-out-')])
  assert.equal(hostProvided.code, 0, `provider client modules come from the DSH client module table: ${hostProvided.err}${hostProvided.out}`)
  const oldLicense = run(RELEASE, ['pack', '--repo', fixture({ provider: { license: 'MIT' } }), '--out', tmp('release-out-')])
  assert.notEqual(oldLicense.code, 0)
  assert.match(`${oldLicense.err}${oldLicense.out}`, /LicenseRef-MITNC-1\.0/)
})

// --- publish ----------------------------------------------------------------

test('npm resolves the workflow’s relative manifest to the verified local tarballs, not GitHub shorthand', () => {
  const repo = fixture()
  const pack = run(RELEASE, ['pack', '--out', 'release-artifacts'], { cwd: repo })
  assert.equal(pack.code, 0, pack.err)
  const preview = run(RELEASE, ['publish', '--dry-run', '--manifest', 'release-artifacts/release-manifest.json'], { cwd: repo })
  assert.equal(preview.code, 0, preview.err)
  const { packages } = JSON.parse(preview.out)
  assert.equal(packages.length, 2)
  for (const { command, name, tarball } of packages) {
    // Exercise npm's actual package-spec parser without credentials or network.
    const result = spawnSync('npm', ['stage', 'publish', command[3], '--dry-run', '--offline', '--ignore-scripts', '--access', 'public', '--allow-git=none'], {
      cwd: repo, encoding: 'utf8', env: env({ HOME: repo }), timeout: 15_000,
    })
    assert.equal(result.status, 0, result.stderr)
    assert.ok((result.stdout + result.stderr).includes(`${name}@0.1.0`))
    assert.equal(command[3], join(repo, 'release-artifacts', tarball))
  }
})

test('release publish stages both packages through npm stage publish only, with public access and no scripts', () => {
  const { out } = packRepo()
  const fake = fakeNpm()
  fake.config({ stageIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'] })
  const res = publishArgs(join(out, 'release-manifest.json'), fake)
  assert.equal(res.code, 0, `${res.err}${res.out}`)
  const staged = fake.calls().filter((call) => call.args[0] === 'stage' && call.args[1] === 'publish')
  assert.equal(staged.length, 2)
  for (const call of staged) assert.ok(call.args.includes('--access') && call.args.includes('public') && call.args.includes('--ignore-scripts'))
  assert.equal(fake.calls().some((call) => call.args[0] === 'publish'), false)
  const report = JSON.parse(res.out)
  assert.equal(report.ok, true)
  assert.deepEqual(report.packages.map((pkg: any) => pkg.state), ['staged', 'staged'])
  assert.deepEqual(report.packages.map((pkg: any) => pkg.stageId), ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'])
})

test('staging does not misdiagnose a package spec failure as a duplicate', () => {
  const { out } = packRepo()
  const fake = fakeNpm()
  fake.config({ publishFails: true, errorCode: 'EALLOWGIT' })
  const result = publishArgs(join(out, 'release-manifest.json'), fake)
  assert.notEqual(result.code, 0)
  assert.match(result.err, /EALLOWGIT/)
  assert.doesNotMatch(result.err, /duplicate/)
})

test('release publish skips identical versions and refuses mismatched duplicates or published bytes', () => {
  const { out, manifest } = packRepo()
  const identical = fakeNpm()
  identical.config({ stageItems: stageItemsFor(manifest) })
  const skipped = publishArgs(join(out, 'release-manifest.json'), identical)
  assert.equal(skipped.code, 0, `${skipped.err}${skipped.out}`)
  assert.equal(identical.calls().some((call) => call.args[1] === 'publish'), false)
  assert.deepEqual(JSON.parse(skipped.out).packages.map((pkg: any) => pkg.state), ['staged-identical', 'staged-identical'])

  const mismatched = fakeNpm()
  const items = stageItemsFor(manifest)
  items[0].shasum = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
  mismatched.config({ stageItems: items })
  const refused = publishArgs(join(out, 'release-manifest.json'), mismatched)
  assert.notEqual(refused.code, 0)
  assert.match(`${refused.err}${refused.out}`, /different bytes|mismatch/i)
  assert.equal(mismatched.calls().some((call) => call.args[1] === 'publish'), false)

  const published = fakeNpm()
  const views = viewsFor(manifest)
  views[`${AGENT}@0.1.0`].dist.integrity = 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  published.config({ views })
  const conflict = publishArgs(join(out, 'release-manifest.json'), published)
  assert.notEqual(conflict.code, 0)
  assert.equal(published.calls().some((call) => call.args[1] === 'publish'), false)
})

test('release publish stages without a readable stage list (OIDC-style auth)', () => {
  const { out } = packRepo()
  const fake = fakeNpm()
  fake.config({ stageListFails: true, stageIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'] })
  const res = publishArgs(join(out, 'release-manifest.json'), fake, [], { NODE_AUTH_TOKEN: '', ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.invalid/oidc', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token' })
  assert.equal(res.code, 0, `${res.err}${res.out}`)
  const report = JSON.parse(res.out)
  assert.equal(report.stagedListing, 'unavailable')
  assert.deepEqual(report.packages.map((pkg: any) => pkg.state), ['staged', 'staged'])
})

test('release publish stages only the missing package on a partial retry', () => {
  const { out, manifest } = packRepo()
  const fake = fakeNpm()
  fake.config({ stageItems: [stageItemsFor(manifest)[0]], stageIds: ['cccccccc-cccc-4ccc-8ccc-cccccccccccc'] })
  const res = publishArgs(join(out, 'release-manifest.json'), fake)
  assert.equal(res.code, 0, `${res.err}${res.out}`)
  assert.equal(fake.calls().filter((call) => call.args[0] === 'stage' && call.args[1] === 'publish').length, 1)
  assert.deepEqual(JSON.parse(res.out).packages.map((pkg: any) => pkg.state), ['staged-identical', 'staged'])
})

test('release publish dry-run prints staging commands without touching the registry', () => {
  const { out } = packRepo()
  const fake = fakeNpm()
  fake.config({})
  const res = publishArgs(join(out, 'release-manifest.json'), fake, ['--dry-run'])
  assert.equal(res.code, 0, `${res.err}${res.out}`)
  assert.deepEqual(fake.calls(), [])
  const report = JSON.parse(res.out)
  assert.equal(report.mode, 'dry-run')
  for (const pkg of report.packages) assert.deepEqual(pkg.command.slice(0, 3), ['npm', 'stage', 'publish'])
})

test('release publish keeps the staging token in the environment and never in files, logs or summaries', () => {
  const { out } = packRepo()
  const fake = fakeNpm()
  fake.config({ stageIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'] })
  const token = 'npm_sekret_first_release_token'
  const summary = join(tmp('summary-'), 'summary.md')
  const res = publishArgs(join(out, 'release-manifest.json'), fake, [], { NODE_AUTH_TOKEN: token, GITHUB_STEP_SUMMARY: summary })
  assert.equal(res.code, 0, `${res.err}${res.out}`)
  assert.equal(`${res.out}${res.err}`.includes(token), false)
  assert.equal(JSON.parse(res.out).mode, 'token')
  for (const call of fake.calls().filter((entry) => entry.args[1] === 'publish')) {
    assert.equal(call.hasToken, true)
    assert.ok(call.userconfig.includes('${NODE_AUTH_TOKEN}'))
    assert.equal(call.userconfig.includes(token), false)
  }
  assert.equal(readFileSync(summary, 'utf8').includes(token), false)

  const oidc = fakeNpm()
  oidc.config({ stageIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'] })
  const oidcRes = publishArgs(join(out, 'release-manifest.json'), oidc, [], { NODE_AUTH_TOKEN: '', ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.invalid/oidc', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token' })
  assert.equal(oidcRes.code, 0, `${oidcRes.err}${oidcRes.out}`)
  assert.equal(JSON.parse(oidcRes.out).mode, 'oidc')
  for (const call of oidc.calls().filter((entry) => entry.args[1] === 'publish')) assert.ok(call.args.includes('--provenance'))

  const none = fakeNpm()
  none.config({})
  const noAuth = publishArgs(join(out, 'release-manifest.json'), none, [], { NODE_AUTH_TOKEN: '' })
  assert.notEqual(noAuth.code, 0)
  assert.match(`${noAuth.err}${noAuth.out}`, /no auth|NPM_STAGE_TOKEN|OIDC|id-token/i)
  assert.equal(none.calls().some((call) => call.args[1] === 'publish'), false)
})

// --- smoke ------------------------------------------------------------------

test('smoke clean-installs both exact tarballs, runs the CLI --version and imports the provider entry', () => {
  const repo = fixture()
  const res = run(SMOKE, ['--repo', repo, '--json'])
  assert.equal(res.code, 0, `${res.err}${res.out}`)
  const report = JSON.parse(res.out)
  assert.deepEqual(report.packages.map((pkg: any) => pkg.name), [AGENT, PROVIDER])
  for (const pkg of report.packages) assert.ok(pkg.checks.length > 0)
})

test('smoke installs the exact packed artifacts and rejects tampered bytes', () => {
  const { out, manifest } = packRepo()
  const ok = run(SMOKE, ['--artifacts', out, '--json'])
  assert.equal(ok.code, 0, `${ok.err}${ok.out}`)
  assert.equal(JSON.parse(ok.out).mode, 'packed-artifact')
  const tarball = join(out, manifest.packages[0].tarball)
  writeFileSync(tarball, Buffer.concat([readFileSync(tarball), Buffer.from('tamper')]))
  const tampered = run(SMOKE, ['--artifacts', out])
  assert.notEqual(tampered.code, 0)
  assert.match(`${tampered.err}${tampered.out}`, /sha256|checksum/i)
})

test('smoke fails when the CLI version or the provider import or dist is wrong', () => {
  const badVersion = run(SMOKE, ['--repo', fixture({ cli: "#!/usr/bin/env node\nconsole.log('not a version')\n" })])
  assert.notEqual(badVersion.code, 0)
  assert.match(`${badVersion.err}${badVersion.out}`, /version/i)
  const badImport = run(SMOKE, ['--repo', fixture({
    index: "import { Service } from '@deepseek-ai/cordis'\nexport { Service }\n",
    provider: { peerDependencies: { '@deepseek-ai/cordis': '4.2.0' } },
  })])
  assert.notEqual(badImport.code, 0)
  assert.match(`${badImport.err}${badImport.out}`, /import|cordis|resolve/i)
  const missing = run(SMOKE, ['--repo', fixture({ omit: ['packages/agent/dist/cli.js'] })])
  assert.notEqual(missing.code, 0)
  assert.match(`${missing.err}${missing.out}`, /pnpm build|dist\/cli\.js|not built/i)
})

test('root package.json still wires pnpm smoke to scripts/smoke.mjs', () => {
  assert.equal(readJson(join(ROOT, 'package.json')).scripts.smoke, 'node scripts/smoke.mjs')
  assert.ok(existsSync(SMOKE))
})
