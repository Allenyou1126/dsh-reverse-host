import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

interface LoadedDefinition {
  id: string
  factory(require: (id: string) => unknown): ClientPlugin
}

interface ClientPlugin {
  inject: readonly string[]
  apply(ctx: ClientContext): void
}

interface SlotRegistration {
  options: { name: string; id: string; order?: number; label?: () => string; locale?: string }
  component: unknown
  disposed: boolean
}

interface ClientContext {
  slots: {
    inject(name: string, callback: () => () => void): () => void
    register(options: SlotRegistration['options'], component: unknown): () => void
  }
  locale: {
    register(ns: string, dictionaries: Record<string, Record<string, string>>): () => void
    bind(ns: string): (key: string, params?: Record<string, string | number>) => string
  }
  effect(callback: () => (() => void) | void, label?: string): (() => void) | void
}

test('client bundle exposes its plugin and registers the settings slots and locale with cleanup', async (t) => {
  let definition: LoadedDefinition | undefined
  const previousWindow = (globalThis as { window?: unknown }).window
  ;(globalThis as { window?: unknown }).window = {
    __ModuleLoader__: {
      load(value: LoadedDefinition) {
        definition = value
      },
    },
  }
  t.after(() => {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = previousWindow
  })

  const clientPath = join('packages', 'provider', 'dist', 'client.js')
  await import(`${pathToFileURL(clientPath).href}?client-test=${Date.now()}`)
  assert.ok(definition, 'client bundle must register a module definition')
  assert.equal(definition.id, '@allenyou/dsh-reverse-host')

  const nodeRequire = createRequire(import.meta.url)
  const plugin = definition.factory((id) => {
    if (id === 'react' || id === 'react/jsx-runtime') return nodeRequire(id)
    throw new Error(`unexpected client module request: ${id}`)
  })
  assert.deepEqual(plugin.inject, ['slots', 'locale'])

  const dictionaries = new Map<string, Record<string, Record<string, string>>>()
  const cleanups: Array<() => void> = []
  const slotNames: string[] = []
  const slotRegistrations: SlotRegistration[] = []
  const boundNamespaces: string[] = []

  const ctx: ClientContext = {
    slots: {
      inject(name, callback) {
        slotNames.push(name)
        const dispose = callback()
        cleanups.push(dispose)
        return dispose
      },
      register(options, component) {
        const registration: SlotRegistration = { options, component, disposed: false }
        slotRegistrations.push(registration)
        return () => {
          registration.disposed = true
        }
      },
    },
    locale: {
      register(ns, dicts) {
        dictionaries.set(ns, dicts)
        return () => {
          dictionaries.delete(ns)
        }
      },
      bind(ns) {
        boundNamespaces.push(ns)
        return (key) => key
      },
    },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
  }

  plugin.apply(ctx)

  assert.deepEqual(slotNames, ['settings.section', 'settings.section.icon'])
  assert.equal(slotRegistrations.length, 2)
  const section = slotRegistrations.find((entry) => entry.options.name === 'settings.section')
  const icon = slotRegistrations.find((entry) => entry.options.name === 'settings.section.icon')
  assert.ok(section && icon, 'both settings slots must be registered')
  assert.equal(section.options.id, 'reverse-host')
  assert.equal(section.options.locale, 'settings.reverse-host')
  assert.equal(section.options.label?.(), 'nav')
  assert.equal(icon.options.id, 'reverse-host')
  assert.equal(typeof section.component, 'function')
  assert.equal(typeof icon.component, 'function')
  assert.deepEqual(boundNamespaces, ['settings.reverse-host'])
  const copy = dictionaries.get('settings.reverse-host')
  assert.ok(copy?.en && copy.zh, 'English and Chinese dictionaries must be registered')
  assert.equal(copy.zh.nav, '反向执行主机')

  for (const dispose of cleanups) dispose()
  assert.ok(slotRegistrations.every((entry) => entry.disposed), 'slot registrations must be disposable')
  assert.equal(dictionaries.size, 0, 'locale dictionaries must be disposable')
})
