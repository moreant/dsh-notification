// @vitest-environment jsdom
/**
 * Regression: DSH 0.2.2+ exposes the session status table as the separate
 * `uiSession.sessionStatus` service. Reading it as a member of the traceable
 * `uiSession` object without injecting it makes Cordis throw
 * `cannot get property "uiSession.sessionStatus" without inject`. The client
 * plugin resolves the service through the optional `ctx.get` lookup, so it
 * keeps loading without declaring a dependency older 0.1.x/0.2.x layouts
 * cannot satisfy.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as client from '../src/client/index.ts'

type StatusSnapshot = ReadonlyMap<string, { readonly pendingInteraction?: { readonly kind?: string } }>

class Sessions extends Service {
  readonly state = {
    ids: ['s1'],
    byId: { s1: { id: 's1', displayTitle: '部署任务', origin: 'user', retainedBy: {} } },
    projectionsBySession: {},
  }
  readonly list = {
    getSnapshot: () => this.state,
    subscribe: () => () => {},
  }
  constructor(ctx: Context) { super(ctx, 'sessions') }
}

class UiSession extends Service {
  readonly pendingInteractions = {
    getSnapshot: () => new Map<string, { kind: string }>(),
    subscribe: () => () => {},
  }
  constructor(ctx: Context) { super(ctx, 'uiSession') }
}

class SessionStatus extends Service {
  private snapshot: StatusSnapshot = new Map()
  private readonly listeners = new Set<() => void>()
  constructor(ctx: Context) { super(ctx, 'uiSession.sessionStatus') }
  getSnapshot = (): StatusSnapshot => this.snapshot
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  publish(next: StatusSnapshot): void {
    this.snapshot = next
    for (const listener of [...this.listeners]) listener()
  }
}

class Locale extends Service {
  constructor(ctx: Context) { super(ctx, 'locale') }
  register(): () => void { return () => {} }
  bind(): (key: string) => string { return key => key }
}

class Slots extends Service {
  constructor(ctx: Context) { super(ctx, 'slots') }
  inject(): void {}
  register(): void {}
}

function installNotificationFake(): Array<{ title: string; options: NotificationOptions }> {
  const constructed: Array<{ title: string; options: NotificationOptions }> = []
  class FakeNotification {
    static permission: NotificationPermission = 'granted'
    static requestPermission = async (): Promise<NotificationPermission> => 'granted'
    onclick: (() => void) | null = null
    onerror: (() => void) | null = null
    close = (): void => {}
    constructor(title: string, options: NotificationOptions) { constructed.push({ title, options }) }
  }
  vi.stubGlobal('Notification', FakeNotification)
  return constructed
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  try { globalThis.localStorage?.clear() } catch { /* this jsdom has no storage origin */ }
  document.getElementById('dsh-notification-style')?.remove()
})

describe('notification client plugin over the separate session-status service', () => {
  it('loads without injecting uiSession.sessionStatus and notifies a pending question', async () => {
    const constructed = installNotificationFake()
    vi.spyOn(console, 'info').mockImplementation(() => {})

    const ctx = new Context()
    await ctx.plugin(Sessions)
    await ctx.plugin(UiSession)
    await ctx.plugin(SessionStatus)
    await ctx.plugin(Locale)
    await ctx.plugin(Slots)
    const fiber = ctx.plugin({ inject: client.inject, apply: client.apply })
    await fiber

    const status = ctx.get('uiSession.sessionStatus') as SessionStatus
    status.publish(new Map([['s1', { pendingInteraction: { kind: 'question' } }]]))

    expect(constructed).toHaveLength(1)
    expect(constructed[0]?.title).toBe('notify.titleQuestion')
    expect(constructed[0]?.options.tag).toMatch(/^dsh-notification-pending-s1-/)
    await fiber.dispose()
  })

  it('still falls back to the pre-0.2.2 plain uiSession.sessionStatus member', async () => {
    const constructed = installNotificationFake()
    vi.spyOn(console, 'info').mockImplementation(() => {})

    class LegacyUiSession extends Service {
      private snapshot: StatusSnapshot = new Map()
      private readonly listeners = new Set<() => void>()
      readonly sessionStatus = {
        getSnapshot: (): StatusSnapshot => this.snapshot,
        subscribe: (listener: () => void): (() => void) => {
          this.listeners.add(listener)
          return () => { this.listeners.delete(listener) }
        },
      }
      constructor(ctx: Context) { super(ctx, 'uiSession') }
      publish(next: StatusSnapshot): void {
        this.snapshot = next
        for (const listener of [...this.listeners]) listener()
      }
    }

    const ctx = new Context()
    await ctx.plugin(Sessions)
    await ctx.plugin(LegacyUiSession)
    await ctx.plugin(Locale)
    await ctx.plugin(Slots)
    const fiber = ctx.plugin({ inject: client.inject, apply: client.apply })
    await fiber

    const uiSession = ctx.get('uiSession') as LegacyUiSession
    uiSession.publish(new Map([['s1', { pendingInteraction: { kind: 'approval' } }]]))

    expect(constructed).toHaveLength(1)
    expect(constructed[0]?.title).toBe('notify.titleApproval')
    expect(constructed[0]?.options.tag).toMatch(/^dsh-notification-pending-s1-/)
    await fiber.dispose()
  })
})

interface MutableSessionListState {
  ids: string[]
  byId: Record<string, {
    id: string
    displayTitle: string
    origin: string
    retainedBy: Record<string, number>
    projectionValues?: { notification?: { turn: number; reason: string; body: string; tools: string[] } }
  }>
  projectionsBySession: Record<string, unknown>
}

class MutableSessions extends Service {
  state: MutableSessionListState = {
    ids: ['s1'],
    byId: { s1: { id: 's1', displayTitle: '部署任务', origin: 'user', retainedBy: { mainView: 1 } } },
    projectionsBySession: {},
  }
  private readonly listeners = new Set<() => void>()
  readonly list = {
    getSnapshot: () => this.state,
    subscribe: (listener: () => void): (() => void) => {
      this.listeners.add(listener)
      return () => { this.listeners.delete(listener) }
    },
  }
  constructor(ctx: Context) { super(ctx, 'sessions') }
  publish(next: MutableSessionListState): void {
    this.state = next
    for (const listener of [...this.listeners]) listener()
  }
}

describe('completion notifications when the desktop window loses focus', () => {
  it('notifies the viewed session once the window is no longer focused', async () => {
    const constructed = installNotificationFake()
    vi.spyOn(console, 'info').mockImplementation(() => {})
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)

    const ctx = new Context()
    await ctx.plugin(MutableSessions)
    await ctx.plugin(Locale)
    await ctx.plugin(Slots)
    const fiber = ctx.plugin({ inject: client.inject, apply: client.apply })
    await fiber

    expect(document.hidden).toBe(false)
    const sessions = ctx.get('sessions') as MutableSessions
    const baseline: MutableSessionListState = {
      ids: ['s1'],
      byId: {
        s1: {
          id: 's1', displayTitle: '部署任务', origin: 'user', retainedBy: { mainView: 1 },
          projectionValues: { notification: { turn: 0, reason: '', body: '', tools: [] } },
        },
      },
      projectionsBySession: {},
    }
    sessions.publish(baseline)
    sessions.publish({
      ...baseline,
      byId: {
        s1: {
          ...baseline.byId.s1!,
          projectionValues: { notification: { turn: 1, reason: 'completed', body: 'done', tools: [] } },
        },
      },
    })

    expect(constructed).toHaveLength(1)
    expect(constructed[0]?.title).toBe('notify.titleCompleted')
    expect(constructed[0]?.options.tag).toBe('dsh-notification-completion-s1-1')
    await fiber.dispose()
  })
})
