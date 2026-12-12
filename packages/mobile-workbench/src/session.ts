import type { Api, User, WorkbenchTransport } from './transport'

export type WorkbenchSession = { user: User; api: Api; logout: () => Promise<void> }
type Credentials = { email: string; password: string } | { code: string }
type Mode = 'password' | 'code'
type FormState = { mode: Mode; challenge?: string; busy?: 'request' | 'login'; error?: string; autoRestore?: boolean }
export type LoginForm = FormState & {
  edit: () => void
  switchMode: (mode: Mode) => void
  open: () => Promise<void>
  submit: (values: Credentials) => Promise<void>
  retry?: () => void
}

const unauthorized = (e: unknown) => (e as {status?:number})?.status === 401
const reason = (e: unknown) => e instanceof Error ? e.message : '连接失败，请重试'

export function createWorkbenchSession(transport: WorkbenchTransport,
  render: (view: LoginForm | WorkbenchSession) => void, clearDrafts: (userId: string) => void) {
  let current: LoginForm | WorkbenchSession | undefined
  let closed = false
  let restoring = false

  // Both transports may already be replaying this GET when they signal reconnection.
  async function restore() {
    const previous = current
    if (closed || restoring || (previous && ('user' in previous || !previous.autoRestore))) return
    restoring = true
    try {
      const user = await transport.api<User>('auth/me')
      if (!closed && current === previous) signedIn(user)
    } catch (e) {
      if (!closed && current === previous) {
        showForm({mode:'password', autoRestore:true, error:unauthorized(e) ? undefined : reason(e)})
      }
    } finally { restoring = false }
  }

  // Each render owns its actions. Replacing it invalidates old callbacks synchronously,
  // even before React has committed the new disabled buttons.
  function showForm(state: FormState) {
    const {mode, challenge, busy, error, autoRestore} = state
    const ready = () => !closed && current === form && !busy
    async function request(open: boolean) {
      const auth = transport.authorization
      if (!ready() || !auth) return
      let fresh = challenge
      showForm({mode:'code', challenge, busy:'request'})
      try {
        fresh = await auth.request()
        if (open && !closed) await auth.open(fresh)
        if (!closed) showForm({mode:'code', challenge:fresh})
      } catch (e) {
        if (!closed) showForm({mode:'code', challenge:fresh, error:reason(e)})
      }
    }
    const form: LoginForm = {
      ...state, open: () => request(true),
      retry: !error ? undefined : autoRestore ? restore : mode === 'code' && !challenge ? () => void request(false) : undefined,
      edit() {
        if (ready() && (autoRestore || (error && !form.retry))) showForm({mode, challenge})
      },
      switchMode(next) {
        if (!ready() || mode === next) return
        if (next === 'code' && !challenge) void request(false)
        else showForm({mode:next, challenge})
      },
      async submit(values) {
        if (!ready() || ('code' in values) !== (mode === 'code')) return
        const auth = transport.authorization
        const login = 'code' in values
          ? auth && challenge && (() => auth.redeem(values.code.trim(), challenge))
          : () => transport.login(values.email.trim(), values.password)
        if (!login) return
        showForm({mode, challenge, busy:'login'})
        try {
          const user = await login()
          if (!closed) signedIn(user)
        } catch (e) {
          if (!closed) showForm({mode, challenge, error:mode === 'code' && unauthorized(e)
            ? '授权码无效、已使用或已过期，请重新打开授权页。' : reason(e)})
        }
      },
    }
    current = form
    render(form)
  }

  function signedIn(user: User) {
    let leaving: Promise<void> | undefined
    let expired = false
    const active = () => !closed && current === session
    async function logout() {
      let error: string | undefined
      try { await transport.logout() }
      catch (e) {
        // Only Android also clears its local credentials on a network failure.
        if (transport.platform !== 'android') throw e
        error = reason(e)
      }
      clearDrafts(user.id)
      if (active()) showForm({mode:'password', error})
    }
    const session: WorkbenchSession = {
      user,
      async api<T>(path: string, method?: string, body?: object) {
        if (!active()) throw Error('会话已失效')
        try { return await transport.api<T>(path, method, body) }
        catch (e) {
          if (active() && unauthorized(e)) {
            // Do not offer another login while logout can still clear its credentials.
            expired = true
            if (!leaving) showForm({mode:'password', autoRestore:true})
          }
          throw e
        }
      },
      logout() {
        if (!active()) return Promise.resolve()
        return leaving ??= logout().finally(() => {
          leaving = undefined
          if (active() && expired) showForm({mode:'password'})
        })
      },
    }
    current = session
    render(session)
  }

  return { restore, close() { closed = true } }
}
