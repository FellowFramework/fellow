// <fellow-comments>: zero-dependency custom element for authenticated blog/article discussions backed by
// `@fellowframework/core/edge` (Google & GitHub OAuth with PKCE, HttpOnly sessions, CSRF and plain-text comments).
// Renders all user-supplied text via textContent (never innerHTML) to eliminate XSS.

export interface CommentsAuthor {
  id: string
  provider: 'google' | 'github'
  name: string
  handle?: string
  avatarUrl?: string
}

export interface CommentRecord {
  id: string
  slug: string
  body: string
  author: CommentsAuthor
  createdAt: string
  canDelete?: boolean
}

export interface AuthSessionState {
  authenticated: boolean
  user: { sub: string; provider: 'google' | 'github'; name: string; handle?: string; avatarUrl?: string } | null
  csrfToken: string | null
  providers: ('google' | 'github')[]
}

const STYLE = `
:host { display: block; font: inherit; color: inherit; margin-top: 2.5rem; }
.wrap { border-top: 1px solid var(--fellow-comments-border, color-mix(in srgb, currentColor 14%, transparent)); padding-top: 1.75rem; }
.head { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; margin-bottom: 1.25rem; }
h2 { margin: 0; font-size: 1.25rem; letter-spacing: -.01em; }
.count { font-size: .82rem; opacity: .68; font-family: ui-monospace, SFMono-Regular, monospace; }
.card { border: 1px solid var(--fellow-comments-border, color-mix(in srgb, currentColor 14%, transparent)); border-radius: var(--fellow-comments-radius, .85rem); padding: 1.1rem 1.2rem; background: var(--fellow-comments-surface, color-mix(in srgb, currentColor 4%, transparent)); margin-bottom: 1.25rem; }
.auth-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .75rem; }
.auth-copy { margin: 0; font-size: .92rem; opacity: .82; }
.auth-btns { display: flex; flex-wrap: wrap; gap: .55rem; }
.btn { display: inline-flex; align-items: center; gap: .45rem; font: inherit; font-size: .88rem; font-weight: 600; padding: .55em 1em; border-radius: .6rem; cursor: pointer; text-decoration: none; border: 1px solid var(--fellow-comments-border, color-mix(in srgb, currentColor 20%, transparent)); background: transparent; color: inherit; transition: border-color .15s ease, background .15s ease; }
.btn:hover { border-color: var(--fellow-comments-accent, #01B9E0); }
.btn-primary { background: var(--fellow-comments-accent, #01B9E0); color: var(--fellow-comments-accent-text, #101827); border-color: transparent; }
.btn-primary:disabled { opacity: .5; cursor: not-allowed; }
.btn-ghost { font-size: .8rem; padding: .35em .7em; opacity: .78; }
.btn-ghost:hover { opacity: 1; }
.btn-danger:hover { border-color: #FE682D; color: #FE682D; }
.user-row { display: flex; align-items: center; justify-content: space-between; gap: .75rem; margin-bottom: .75rem; flex-wrap: wrap; }
.who { display: inline-flex; align-items: center; gap: .55rem; font-size: .9rem; font-weight: 600; }
.avatar { width: 26px; height: 26px; border-radius: 999px; object-fit: cover; flex-shrink: 0; background: color-mix(in srgb, currentColor 14%, transparent); display: inline-flex; align-items: center; justify-content: center; font-size: .75rem; font-weight: 700; }
.pill { font-family: ui-monospace, SFMono-Regular, monospace; font-size: .72rem; padding: .15em .55em; border-radius: 999px; border: 1px solid var(--fellow-comments-border, color-mix(in srgb, currentColor 20%, transparent)); opacity: .8; text-transform: lowercase; }
textarea { width: 100%; box-sizing: border-box; min-height: 5.5rem; resize: vertical; font: inherit; font-size: .95rem; line-height: 1.5; color: inherit; background: var(--fellow-comments-field, color-mix(in srgb, currentColor 3%, transparent)); border: 1px solid var(--fellow-comments-border, color-mix(in srgb, currentColor 20%, transparent)); border-radius: .65rem; padding: .75rem .9rem; }
textarea:focus { outline: 2px solid var(--fellow-comments-accent, #01B9E0); outline-offset: 1px; }
.form-foot { display: flex; align-items: center; justify-content: space-between; gap: .75rem; margin-top: .65rem; flex-wrap: wrap; }
.meta { font-size: .8rem; opacity: .68; font-family: ui-monospace, SFMono-Regular, monospace; }
.error { margin: .65rem 0 0; font-size: .85rem; color: #FE682D; }
.list { list-style: none; margin: 0; padding: 0; display: grid; gap: .85rem; }
.item { border: 1px solid var(--fellow-comments-border, color-mix(in srgb, currentColor 12%, transparent)); border-radius: var(--fellow-comments-radius, .85rem); padding: 1rem 1.15rem; background: var(--fellow-comments-surface, color-mix(in srgb, currentColor 2%, transparent)); }
.item-head { display: flex; align-items: center; justify-content: space-between; gap: .6rem; margin-bottom: .55rem; flex-wrap: wrap; }
.item-body { margin: 0; line-height: 1.6; white-space: pre-wrap; word-break: break-word; font-size: .95rem; }
.empty { margin: 0; font-size: .92rem; opacity: .72; }
`

function safeAvatarUrl(raw: string | undefined): string | null {
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' ? parsed.href : null
  } catch {
    return null
  }
}

function makeAvatar(name: string, avatarUrl?: string): HTMLElement {
  const safe = safeAvatarUrl(avatarUrl)
  if (safe) {
    const img = document.createElement('img')
    img.className = 'avatar'
    img.src = safe
    img.alt = ''
    img.width = 26
    img.height = 26
    img.loading = 'lazy'
    img.referrerPolicy = 'no-referrer'
    return img
  }
  const badge = document.createElement('span')
  badge.className = 'avatar'
  badge.setAttribute('aria-hidden', 'true')
  badge.textContent = (name.trim()[0] ?? '?').toUpperCase()
  return badge
}

function formatDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat('en', { year: 'numeric', month: 'short', day: 'numeric' }).format(date)
}

export class FellowCommentsElement extends HTMLElement {
  static observedAttributes = ['slug', 'api', 'auth', 'heading']

  /** Injectable fetch function (defaults to globalThis.fetch). */
  fetcher: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = (input, init) => globalThis.fetch(input, init)

  #root: ShadowRoot
  #session: AuthSessionState | null = null
  #comments: CommentRecord[] = []
  #mounted = false
  #loading = true
  #submitting = false
  #error = ''
  #draft = ''

  constructor() {
    super()
    this.#root = this.attachShadow({ mode: 'open' })
  }

  get slug(): string {
    return (this.getAttribute('slug') ?? '').trim()
  }

  get apiBase(): string {
    return (this.getAttribute('api') ?? '/api/comments').replace(/\/+$/, '')
  }

  get authBase(): string {
    return (this.getAttribute('auth') ?? '/api/auth').replace(/\/+$/, '')
  }

  connectedCallback(): void {
    this.#mounted = true
    this.#render()
    void this.refresh()
  }

  disconnectedCallback(): void {
    this.#mounted = false
  }

  attributeChangedCallback(_name: string, oldValue: string | null, newValue: string | null): void {
    if (this.#mounted && oldValue !== newValue) void this.refresh()
  }

  async refresh(): Promise<void> {
    if (!this.slug) return
    this.#loading = true
    this.#error = ''
    this.#render()
    try {
      const [sessionRes, commentsRes] = await Promise.all([
        this.fetcher(`${this.authBase}/session`, { credentials: 'same-origin' }),
        this.fetcher(`${this.apiBase}?slug=${encodeURIComponent(this.slug)}`, { credentials: 'same-origin' }),
      ])
      if (sessionRes.ok) this.#session = (await sessionRes.json()) as AuthSessionState
      else this.#session = { authenticated: false, user: null, csrfToken: null, providers: [] }
      if (commentsRes.ok) {
        const data = (await commentsRes.json()) as { comments?: CommentRecord[] }
        this.#comments = Array.isArray(data.comments) ? data.comments : []
      } else if (commentsRes.status === 503) {
        this.#error = 'Comments storage is not connected on this environment yet.'
      }
    } catch {
      this.#session ??= { authenticated: false, user: null, csrfToken: null, providers: [] }
      this.#error = 'Could not load comments right now.'
    } finally {
      this.#loading = false
      this.#render()
    }
  }

  async #submit(body: string): Promise<void> {
    if (!this.#session?.authenticated || !this.#session.csrfToken) return
    this.#submitting = true
    this.#error = ''
    this.#render()
    try {
      const res = await this.fetcher(this.apiBase, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-csrf-token': this.#session.csrfToken },
        body: JSON.stringify({ slug: this.slug, body }),
      })
      const payload = (await res.json().catch(() => ({}))) as { comment?: CommentRecord; error?: { message?: string } }
      if (!res.ok) {
        this.#error = payload.error?.message ?? 'Could not post comment.'
      } else if (payload.comment) {
        this.#comments = [...this.#comments, payload.comment]
        this.#draft = ''
      }
    } catch {
      this.#error = 'Network error while posting your comment.'
    } finally {
      this.#submitting = false
      this.#render()
    }
  }

  async #delete(id: string): Promise<void> {
    if (!this.#session?.authenticated || !this.#session.csrfToken) return
    this.#error = ''
    try {
      const res = await this.fetcher(`${this.apiBase}/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: { 'x-csrf-token': this.#session.csrfToken },
      })
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { error?: { message?: string } }
        this.#error = payload.error?.message ?? 'Could not delete comment.'
      } else {
        this.#comments = this.#comments.filter((item) => item.id !== id)
      }
    } catch {
      this.#error = 'Network error while deleting comment.'
    }
    this.#render()
  }

  async #logout(): Promise<void> {
    if (!this.#session?.csrfToken) return
    try {
      await this.fetcher(`${this.authBase}/logout`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'x-csrf-token': this.#session.csrfToken },
      })
    } finally {
      await this.refresh()
    }
  }

  #render(): void {
    const style = document.createElement('style')
    style.textContent = STYLE

    const wrap = document.createElement('section')
    wrap.className = 'wrap'
    wrap.setAttribute('aria-label', this.getAttribute('heading') ?? 'Discussion')

    const head = document.createElement('div')
    head.className = 'head'
    const h2 = document.createElement('h2')
    h2.textContent = this.getAttribute('heading') ?? 'Discussion'
    const count = document.createElement('span')
    count.className = 'count'
    count.textContent = this.#loading ? 'loading…' : `${this.#comments.length} comment${this.#comments.length === 1 ? '' : 's'}`
    head.append(h2, count)
    wrap.append(head)

    // Auth / composer card
    const card = document.createElement('div')
    card.className = 'card'

    if (this.#session?.authenticated && this.#session.user) {
      const user = this.#session.user
      const userRow = document.createElement('div')
      userRow.className = 'user-row'

      const who = document.createElement('div')
      who.className = 'who'
      who.append(makeAvatar(user.name, user.avatarUrl))
      const nameEl = document.createElement('span')
      nameEl.textContent = user.handle ? `${user.name} (@${user.handle})` : user.name
      const pill = document.createElement('span')
      pill.className = 'pill'
      pill.textContent = user.provider
      who.append(nameEl, pill)

      const signOut = document.createElement('button')
      signOut.type = 'button'
      signOut.className = 'btn btn-ghost'
      signOut.textContent = 'Sign out'
      signOut.addEventListener('click', () => void this.#logout())

      userRow.append(who, signOut)
      card.append(userRow)

      const form = document.createElement('form')
      const area = document.createElement('textarea')
      area.name = 'body'
      area.maxLength = 2000
      area.required = true
      area.placeholder = 'Share feedback, questions or trade-offs on this concept…'
      area.value = this.#draft
      area.disabled = this.#submitting

      const counter = document.createElement('span')
      counter.className = 'meta'
      counter.textContent = `${this.#draft.length} / 2000 · plain text`

      area.addEventListener('input', () => {
        this.#draft = area.value
        counter.textContent = `${this.#draft.length} / 2000 · plain text`
      })

      const foot = document.createElement('div')
      foot.className = 'form-foot'
      const submit = document.createElement('button')
      submit.type = 'submit'
      submit.className = 'btn btn-primary'
      submit.disabled = this.#submitting
      submit.textContent = this.#submitting ? 'Posting…' : 'Post comment'
      foot.append(counter, submit)

      form.append(area, foot)
      form.addEventListener('submit', (event) => {
        event.preventDefault()
        const trimmed = area.value.trim()
        if (trimmed.length < 2) {
          this.#error = 'Comment must be at least 2 characters.'
          this.#render()
          return
        }
        void this.#submit(trimmed)
      })
      card.append(form)
    } else {
      const authBar = document.createElement('div')
      authBar.className = 'auth-bar'
      const copy = document.createElement('p')
      copy.className = 'auth-copy'
      const providers = this.#session?.providers ?? []
      if (this.#loading) {
        copy.textContent = 'Checking sign-in status…'
        authBar.append(copy)
      } else if (providers.length === 0) {
        copy.textContent = 'Sign-in with Google or GitHub is being configured for this deployment.'
        authBar.append(copy)
      } else {
        copy.textContent = 'Sign in to join the discussion (powered by Fellow auth, no third-party widgets).'
        const btns = document.createElement('div')
        btns.className = 'auth-btns'
        const redirect = encodeURIComponent(location.pathname + location.search)
        if (providers.includes('github')) {
          const a = document.createElement('a')
          a.className = 'btn'
          a.href = `${this.authBase}/login/github?redirect=${redirect}`
          a.textContent = 'Continue with GitHub'
          btns.append(a)
        }
        if (providers.includes('google')) {
          const a = document.createElement('a')
          a.className = 'btn'
          a.href = `${this.authBase}/login/google?redirect=${redirect}`
          a.textContent = 'Continue with Google'
          btns.append(a)
        }
        authBar.append(copy, btns)
      }
      card.append(authBar)
    }

    if (this.#error) {
      const err = document.createElement('p')
      err.className = 'error'
      err.setAttribute('role', 'alert')
      err.textContent = this.#error
      card.append(err)
    }

    wrap.append(card)

    // Comments list
    if (!this.#loading && this.#comments.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'empty'
      empty.textContent = 'No comments yet. Be the first to weigh in.'
      wrap.append(empty)
    } else if (this.#comments.length > 0) {
      const list = document.createElement('ol')
      list.className = 'list'
      for (const item of this.#comments) {
        const li = document.createElement('li')
        li.className = 'item'

        const itemHead = document.createElement('div')
        itemHead.className = 'item-head'

        const who = document.createElement('div')
        who.className = 'who'
        who.append(makeAvatar(item.author.name, item.author.avatarUrl))
        const authorName = document.createElement('span')
        authorName.textContent = item.author.handle ? `${item.author.name} (@${item.author.handle})` : item.author.name
        const providerPill = document.createElement('span')
        providerPill.className = 'pill'
        providerPill.textContent = item.author.provider
        who.append(authorName, providerPill)

        const right = document.createElement('div')
        right.style.display = 'inline-flex'
        right.style.alignItems = 'center'
        right.style.gap = '.5rem'
        const time = document.createElement('time')
        time.className = 'meta'
        time.dateTime = item.createdAt
        time.textContent = formatDate(item.createdAt)
        right.append(time)

        if (item.canDelete) {
          const del = document.createElement('button')
          del.type = 'button'
          del.className = 'btn btn-ghost btn-danger'
          del.textContent = 'Delete'
          del.addEventListener('click', () => void this.#delete(item.id))
          right.append(del)
        }

        itemHead.append(who, right)

        const body = document.createElement('p')
        body.className = 'item-body'
        body.textContent = item.body

        li.append(itemHead, body)
        list.append(li)
      }
      wrap.append(list)
    }

    this.#root.replaceChildren(style, wrap)
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('fellow-comments')) {
  customElements.define('fellow-comments', FellowCommentsElement)
}
