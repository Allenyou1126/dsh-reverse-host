import { build } from 'esbuild'
import { readFile, mkdir, writeFile, chmod } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { strict as assert } from 'node:assert'

process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const read = (file) => readFile(file, 'utf8')
const agent = JSON.parse(await read('packages/agent/package.json'))
const provider = JSON.parse(await read('packages/provider/package.json'))
const artifact = await readFile(new URL(import.meta.resolve('@deepseek-ai/dsh-exec-host/daemon.js')))
const banner = JSON.parse(
  artifact
    .subarray(0, artifact.indexOf(10))
    .toString()
    .replace(/^\/\/ dsh-exec-host-daemon /, ''),
)
assert.equal(
  createHash('sha256').update(artifact).digest('hex'),
  '711124cb9fbf2303f0887250426bea5c5f36f1284214f672d6797e2229920654',
  'Review the daemon before changing the pinned digest',
)
assert.equal(banner.version, '0.4.1-alpha.1')
assert.equal(banner.protocol?.major, 2)
assert.equal(banner.protocol?.minor, 0)
assert.equal(agent.engines.node, banner.node)
await mkdir('packages/agent/vendor', { recursive: true })
await writeFile('packages/agent/vendor/daemon.js', artifact)
for (const [dir, dependencies] of [
  ['provider', ['ws']],
  ['agent', ['ws', 'yaml', '@deepseek-ai/dsh-exec-host']],
]) {
  const licenses = [await read('LICENSE')]
  for (const dep of dependencies) licenses.push(`${dep}\n${await read(`node_modules/${dep}/LICENSE`)}`)
  await writeFile(`packages/${dir}/LICENSE`, licenses.join('\n'))
}

// ws and yaml include CommonJS modules. Keep node builtins external and
// disable optional native extensions so runtime installs need no builds.
const common = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
}
const prelude = `import {createRequire as createNativeRequire} from 'node:module';const require=createNativeRequire(import.meta.url);`
await build({
  ...common,
  entryPoints: ['packages/agent/src/cli.ts'],
  outfile: 'packages/agent/dist/cli.js',
  define: { ...common.define, AGENT_VERSION: JSON.stringify(agent.version) },
  banner: { js: `#!/usr/bin/env node\n${prelude}` },
})
await chmod('packages/agent/dist/cli.js', 0o755)
await build({
  ...common,
  entryPoints: ['packages/provider/src/index.ts'],
  outfile: 'packages/provider/dist/index.js',
  banner: { js: prelude },
})
await build({
  entryPoints: ['packages/provider/src/client.tsx'],
  outfile: 'packages/provider/dist/client.js',
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  jsx: 'automatic',
  target: 'es2022',
  external: ['react', 'react/jsx-runtime'],
  banner: {
    js: `window.__ModuleLoader__.load({id:${JSON.stringify(provider.name)},factory(require){const module={exports:{}};`,
  },
  footer: { js: 'return module.exports; }});' },
})
