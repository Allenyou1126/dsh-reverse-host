import { isAbsolute, join } from 'node:path'
import { ReverseHub } from './hub.ts'
import { registerManagement } from './management.ts'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

export const name = 'allenyou-reverse-host'
export const inject = ['webServer', 'execHosts', 'profileContext']

type PluginContext = Parameters<typeof registerManagement>[0] & {
  profileContext: { readonly dir: string }
  effect(setup: () => () => void): unknown
  execHosts: ConstructorParameters<typeof ReverseHub>[0]
  webServer: {
    registerUpgrade(route: {
      path: string
      auth: 'anonymous'
      handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void
    }): () => void
  }
}
export function apply(ctx: PluginContext) {
  const profile = ctx.profileContext.dir
  if (!profile || !isAbsolute(profile)) throw Error('Expected an absolute DSH profile directory')
  ctx.effect(() => {
    const hub = new ReverseHub(ctx.execHosts, join(profile, 'state', 'dsh-reverse-host'))
    const disposers = [() => hub.dispose()]
    const dispose = () => {
      for (const fn of disposers.splice(0).reverse()) fn()
    }
    try {
      disposers.push(registerManagement(ctx, hub))
      for (const route of ['control', 'channel']) {
        disposers.push(
          ctx.webServer.registerUpgrade({
            path: `/reverse-host/${route}`,
            auth: 'anonymous',
            handler: (req, socket, head) => hub.upgrade(route === 'channel', req, socket, head),
          }),
        )
      }
      return dispose
    } catch (error) {
      dispose()
      throw error
    }
  })
}
