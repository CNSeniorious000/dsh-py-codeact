import * as session from '@deepseek-ai/dsh-session'

// DSH 0.2.3-alpha.4 split the live store from its data provider. Older hosts own both in dsh-session.
const { Session, SessionStore } = session.SessionStore ? session : await import('@deepseek-ai/dsh-session-store')
export { SessionStore }
export const SessionData = session.SessionStore ? undefined : (await import('@deepseek-ai/dsh-session-data-persisted')).default

export async function createSession(ctx, id, source, at) {
  const meta = { cwd: process.cwd() }
  if (!SessionData) return source ? ctx.sessions.fork(source, at, id) : ctx.sessions.create(id, { meta })
  const data = source ? await source.readonlyView().fork(id, { at }) : await ctx.sessionData.create(id, meta)
  const current = ctx.sessions.prepare(data, { mode: 'create' })
  // Store-owned sessions reject plugin records until their creation has been announced.
  ctx.effect(() => ctx.sessions.enter(current))
  ctx.sessions.announce(current)
  return current
}

export async function restoreSession(ctx, header, events) {
  if (!SessionData) return Session.create(header.id, events, header)
  return Session.fromData(await ctx.sessionData.create(header, { seed: events }), { mode: 'restore' })
}
