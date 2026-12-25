// Agent Flare's container control: a chip in Hermes's status bar. A plain Hermes desktop plugin, installed into
// HERMES_HOME at boot. It only talks to the Worker's /__af/lease routes, where the lease and its expiry live.
// Any failure means no chip, and Hermes carries on.
import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import * as pluginSdk from '@hermes/plugin-sdk'

const { host, queryClient, ROUTES_AREA, SIDEBAR_NAV_AREA } = pluginSdk

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

async function refreshHermesProfiles() {
  try {
    queryClient?.invalidateQueries?.()
  } catch {}
  try {
    await host?.request?.('profiles.list', { include_sessions: false })
  } catch {}
}

const POLL_MS = 60_000
const REPORT_MS = 60_000
const TICK_MS = 15_000
const BUSY_CHECK_MS = 15_000
// A full reload goes through the Worker's starting page to the new backend. Nothing here runs without a tap.
const restart = async state => {
  if (state === 'parked') await fetch('/__af/wake', { method: 'POST' }).catch(() => {})
  location.reload()
}
const time = at => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

async function send(path, body) {
  const response = await fetch(path, {
    body: body ? JSON.stringify(body) : undefined,
    headers: { 'content-type': 'application/json' },
    method: 'POST'
  })
  if (!response.ok) throw new Error(String(response.status))
}

// Idle is led by this chip. A person is here (a tap, a key, a page load) or an agent is mid-turn. At most once a minute.
// A tab's own traffic isn't reported, which is the point.
let lastReport = 0
let lastInput = Date.now()
function report(busy = false) {
  lastInput = Date.now()
  if (Date.now() - lastReport < REPORT_MS) return
  lastReport = Date.now()
  fetch('/__af/activity', {
    body: JSON.stringify({ busy }),
    headers: { 'content-type': 'application/json' },
    method: 'POST'
  }).catch(() => {})
}
const onInput = () => report()

function agentBusy() {
  try {
    return Object.values(host.state.busyBySession.get()).some(Boolean)
  } catch {
    return false
  }
}

const GREEN = '#22c55e'
const ORANGE = '#f6821f'
const RED = '#ef4444'
const ACTIVE_MS = 5 * 60_000

// Minutes until the next planned stop: the lease's end, or when idle runs out.
function stopTime(status) {
  return status.reason === 'lease' ? status.stopsAt : status.idleAt ?? (status.warn ? status.stopsAt : null)
}

function countdown(at, now) {
  const minutes = Math.ceil((at - now) / 60_000)
  if (minutes <= 0) return 'now'
  return minutes > 90 ? `${Math.round(minutes / 60)}h` : `${minutes}m`
}

// Colour is never the only signal: the text and the screen-reader label say the same thing.
function view(status, now) {
  if (status.state !== 'awake') return { color: RED, name: 'Stopped', text: 'Stopped, tap to restart' }
  const at = stopTime(status)
  const leased = status.reason === 'lease'
  const active = (leased && !status.warn) || (!status.warn && now - lastInput < ACTIVE_MS)
  return { color: active ? GREEN : ORANGE, name: active ? 'Active' : 'Idle', text: at ? countdown(at, now) : '\u2013' }
}

function detail(status) {
  if (status.reason === 'lease') return `Stays on until ${time(status.stopsAt)}, then saves and stops.`
  if (status.warn) return `Saves and stops at ${time(status.stopsAt)} unless you keep it awake.`
  return status.idleAt ? `Sleeps at ${time(status.idleAt)} unless you tap or type, or an agent is working.` : 'Sleeps when idle.'
}

const ROW = { background: 'none', border: 0, color: 'inherit', cursor: 'pointer', display: 'block', font: 'inherit',
  minHeight: 44, padding: '0 14px', textAlign: 'left', width: '100%' }

function Control() {
  const [status, setStatus] = useState(null)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now())

  const refresh = async () => {
    try {
      const response = await fetch('/__af/lease', { cache: 'no-store' })
      setStatus(response.ok ? await response.json() : null)
    } catch {
      setStatus(null)
    }
  }

  useEffect(() => {
    report()
    refresh()
    const timer = setInterval(refresh, POLL_MS)
    const busyTimer = setInterval(() => agentBusy() && report(true), BUSY_CHECK_MS)
    const ticker = setInterval(() => setNow(Date.now()), TICK_MS)
    document.addEventListener('pointerdown', onInput, { capture: true, passive: true })
    document.addEventListener('keydown', onInput, { capture: true, passive: true })
    const onVisible = () => document.visibilityState === 'visible' && refresh()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      clearInterval(busyTimer)
      clearInterval(ticker)
      document.removeEventListener('visibilitychange', onVisible)
      document.removeEventListener('pointerdown', onInput, { capture: true })
      document.removeEventListener('keydown', onInput, { capture: true })
    }
  }, [])

  if (!status) return null

  const shown = view(status, now)

  const act = (path, body, after) => async () => {
    setError('')
    try {
      await send(path, body)
      setOpen(false)
      after ? after() : refresh()
    } catch {
      setError("That didn't work. Your agent is still running.")
    }
  }

  const row = (text, onClick) => jsx('button', { children: text, onClick, style: ROW, type: 'button' })

  return jsxs('span', {
    style: { alignItems: 'stretch', display: 'inline-flex', flexShrink: 0 },
    children: [
      jsxs('button', {
        'aria-label': `${shown.name}: ${shown.text}`,
        // The bar is 20px tall, so an invisible extension makes the tap target taller than the row.
        children: [
          jsx('span', { 'aria-hidden': true, children: '\u25cf ', style: { color: shown.color } }),
          shown.text,
          jsx('span', { 'aria-hidden': true, style: { bottom: 0, left: 0, position: 'absolute', right: 0, top: -16 } })
        ],
        onClick: () => (status.state === 'awake' ? setOpen(!open) : restart(status.state)),
        style: { background: 'none', border: 0, color: 'inherit', cursor: 'pointer', font: 'inherit', fontSize: '0.6875rem',
          padding: '0 12px', position: 'relative', touchAction: 'manipulation', whiteSpace: 'nowrap' },
        type: 'button'
      }),
      // A tap anywhere else closes the menu.
      open && jsx('div', { onClick: () => setOpen(false), style: { inset: 0, position: 'fixed', zIndex: 999 } }),
      open && jsxs('div', {
        style: { background: 'var(--ui-sidebar-surface-background, #111)', border: '1px solid rgba(128,128,128,.4)',
          borderRadius: 8, bottom: 28, color: 'var(--ui-text-primary, inherit)', fontSize: 14, maxWidth: 'calc(100vw - 16px)',
          padding: '6px 0', position: 'fixed', right: 8, width: 240, zIndex: 1000 },
        children: [
          jsx('div', { children: error || detail(status), style: { fontSize: 12, opacity: 0.75, padding: '6px 14px' } }),
          row('Keep awake 1 hour', act('/__af/lease', { hours: 1 })),
          row('Keep awake 2 hours', act('/__af/lease', { hours: 2 })),
          row('Stop', act('/__af/lease/stop', null))
        ]
      })
    ]
  })
}

const CARD = {
  background: 'var(--ui-sidebar-surface-background, rgba(128,128,128,.08))',
  border: '1px solid rgba(128,128,128,.25)',
  borderRadius: 10,
  padding: 18,
  marginBottom: 16
}

const INPUT = {
  background: 'var(--ui-surface-background, rgba(0,0,0,.15))',
  border: '1px solid rgba(128,128,128,.35)',
  borderRadius: 6,
  color: 'var(--ui-text-primary, inherit)',
  font: 'inherit',
  fontSize: 13,
  padding: '8px 10px',
  width: '100%',
  boxSizing: 'border-box'
}

const BTN_PRIMARY = {
  background: '#f6821f',
  border: 0,
  borderRadius: 6,
  color: '#fff',
  cursor: 'pointer',
  font: 'inherit',
  fontSize: 13,
  fontWeight: 600,
  padding: '8px 14px'
}

const BTN_SECONDARY = {
  background: 'transparent',
  border: '1px solid rgba(128,128,128,.4)',
  borderRadius: 6,
  color: 'var(--ui-text-primary, inherit)',
  cursor: 'pointer',
  font: 'inherit',
  fontSize: 12,
  padding: '5px 10px'
}

function ProfilesPage() {
  const [profiles, setProfiles] = useState([])
  const [loading, setLoading] = useState(true)
  const [name, setName] = useState('')
  const [cwd, setCwd] = useState('/workspace')
  const [cwdTouched, setCwdTouched] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [wiring, setWiring] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [createdProfile, setCreatedProfile] = useState('')

  const loadProfiles = async () => {
    setLoading(true)
    try {
      const res = await fetch('/__af/profiles', { cache: 'no-store' })
      const data = await res.json().catch(() => null)
      if (res.ok && data && Array.isArray(data.profiles)) {
        setProfiles(data.profiles)
      } else {
        setError((data && data.error) || 'Could not load profiles.')
      }
    } catch {
      setError('Could not load profiles.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadProfiles()
  }, [])

  const onNameChange = e => {
    const next = e.target.value
    setName(next)
    if (!cwdTouched) {
      const clean = next.trim().toLowerCase()
      setCwd(clean ? `/workspace/${clean}` : '/workspace')
    }
  }

  const onSubmit = async e => {
    e.preventDefault()
    setError('')
    setNotice('')
    setCreatedProfile('')
    const trimmedName = name.trim().toLowerCase()
    const trimmedCwd = cwd.trim()
    if (!trimmedName || trimmedName === 'default' || !PROFILE_NAME_RE.test(trimmedName)) {
      setError("Enter a lowercase profile name (letters, numbers, dashes, or underscores; not 'default').")
      return
    }
    setSubmitting(true)
    try {
      const hermesRes = await fetch('/api/profiles', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
        body: JSON.stringify({
          name: trimmedName,
          mirror_credentials: true,
          share_auth: true
        })
      })
      const hermesData = await hermesRes.json().catch(() => null)
      if (!hermesRes.ok) {
        setError(
          (hermesData && (hermesData.detail || hermesData.error)) ||
            `Failed to register profile in Hermes (${hermesRes.status}).`
        )
        return
      }
      const res = await fetch('/__af/profiles', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: trimmedName,
          ...(trimmedCwd ? { cwd: trimmedCwd } : {})
        })
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data || !data.ok) {
        setError((data && data.error) || `Failed to wire profile to sandbox (${res.status}).`)
        return
      }
      setCreatedProfile(trimmedName)
      setNotice(`Profile "${trimmedName}" is ready and wired to your shared dev sandbox.`)
      setName('')
      setCwd('/workspace')
      setCwdTouched(false)
      await refreshHermesProfiles()
      await loadProfiles()
    } catch {
      setError('Request failed. Check that your container is awake.')
    } finally {
      setSubmitting(false)
    }
  }

  const wireExisting = async profileName => {
    setError('')
    setNotice('')
    setWiring(profileName)
    try {
      const res = await fetch('/__af/profiles', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: profileName })
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data || !data.ok) {
        setError((data && data.error) || `Failed to wire "${profileName}".`)
        return
      }
      setNotice(`Profile "${profileName}" is now wired to your shared dev sandbox.`)
      await refreshHermesProfiles()
      await loadProfiles()
    } catch {
      setError(`Could not wire "${profileName}".`)
    } finally {
      setWiring('')
    }
  }

  return jsxs('div', {
    style: {
      color: 'var(--ui-text-primary, inherit)',
      height: '100%',
      overflowY: 'auto',
      padding: '28px 32px',
      boxSizing: 'border-box'
    },
    children: [
      jsxs('div', {
        style: { maxWidth: 680, margin: '0 auto' },
        children: [
          jsx('h1', {
            children: 'Sandbox Profiles',
            style: { fontSize: 20, fontWeight: 600, margin: '0 0 6px' }
          }),
          jsx('p', {
            children:
              'Create a Hermes profile pre-wired to your shared dev sandbox and default AI proxy providers.',
            style: { fontSize: 13, margin: '0 0 20px', opacity: 0.75 }
          }),
          error &&
            jsx('div', {
              children: error,
              style: {
                background: 'rgba(239,68,68,.12)',
                border: '1px solid rgba(239,68,68,.4)',
                borderRadius: 8,
                color: RED,
                fontSize: 13,
                marginBottom: 16,
                padding: '10px 12px'
              }
            }),
          notice &&
            jsxs('div', {
              style: {
                alignItems: 'center',
                background: 'rgba(34,197,94,.12)',
                border: '1px solid rgba(34,197,94,.4)',
                borderRadius: 8,
                display: 'flex',
                fontSize: 13,
                gap: 12,
                justifyContent: 'space-between',
                marginBottom: 16,
                padding: '10px 12px'
              },
              children: [
                jsx('span', { children: notice }),
                jsxs('div', {
                  style: { display: 'flex', gap: 8, flexShrink: 0 },
                  children: [
                    createdProfile &&
                      typeof host?.newChat === 'function' &&
                      jsx('button', {
                        children: 'Open Chat',
                        onClick: () => host.newChat(createdProfile),
                        style: BTN_SECONDARY,
                        type: 'button'
                      }),
                    jsx('button', {
                      children: 'Reload Hermes',
                      onClick: () => location.reload(),
                      style: BTN_SECONDARY,
                      type: 'button'
                    })
                  ]
                })
              ]
            }),
          jsxs('form', {
            onSubmit,
            style: CARD,
            children: [
              jsx('h2', {
                children: 'New Sandbox Profile',
                style: { fontSize: 15, fontWeight: 600, margin: '0 0 14px' }
              }),
              jsxs('div', {
                style: { marginBottom: 12 },
                children: [
                  jsx('label', {
                    children: 'Profile name',
                    htmlFor: 'af-profile-name',
                    style: { display: 'block', fontSize: 12, marginBottom: 4, opacity: 0.85 }
                  }),
                  jsx('input', {
                    autoComplete: 'off',
                    id: 'af-profile-name',
                    onChange: onNameChange,
                    placeholder: 'e.g. client-api',
                    style: INPUT,
                    type: 'text',
                    value: name
                  })
                ]
              }),
              jsxs('div', {
                style: { marginBottom: 16 },
                children: [
                  jsx('label', {
                    children: 'Workspace folder (optional, under /workspace)',
                    htmlFor: 'af-profile-cwd',
                    style: { display: 'block', fontSize: 12, marginBottom: 4, opacity: 0.85 }
                  }),
                  jsx('input', {
                    autoComplete: 'off',
                    id: 'af-profile-cwd',
                    onChange: e => {
                      setCwdTouched(true)
                      setCwd(e.target.value)
                    },
                    placeholder: '/workspace',
                    style: INPUT,
                    type: 'text',
                    value: cwd
                  })
                ]
              }),
              jsx('button', {
                children: submitting ? 'Creating…' : 'Create Profile',
                disabled: submitting,
                style: { ...BTN_PRIMARY, opacity: submitting ? 0.65 : 1 },
                type: 'submit'
              })
            ]
          }),
          jsxs('div', {
            style: CARD,
            children: [
              jsxs('div', {
                style: { alignItems: 'center', display: 'flex', justifyContent: 'space-between', marginBottom: 12 },
                children: [
                  jsx('h2', {
                    children: 'Existing Profiles',
                    style: { fontSize: 15, fontWeight: 600, margin: 0 }
                  }),
                  jsx('button', {
                    children: 'Refresh',
                    onClick: loadProfiles,
                    style: BTN_SECONDARY,
                    type: 'button'
                  })
                ]
              }),
              loading
                ? jsx('div', { children: 'Loading…', style: { fontSize: 13, opacity: 0.7 } })
                : profiles.length === 0
                  ? jsx('div', {
                      children: 'No extra profiles yet (only the default profile exists).',
                      style: { fontSize: 13, opacity: 0.7 }
                    })
                  : jsx('div', {
                      style: { display: 'flex', flexDirection: 'column', gap: 8 },
                      children: profiles.map(p =>
                        jsxs(
                          'div',
                          {
                            style: {
                              alignItems: 'center',
                              border: '1px solid rgba(128,128,128,.2)',
                              borderRadius: 8,
                              display: 'flex',
                              gap: 12,
                              justifyContent: 'space-between',
                              padding: '10px 12px'
                            },
                            children: [
                              jsxs('div', {
                                children: [
                                  jsx('div', { children: p.name, style: { fontSize: 14, fontWeight: 600 } }),
                                  jsx('div', {
                                    children: p.cwd || '/workspace',
                                    style: { fontFamily: 'monospace', fontSize: 12, opacity: 0.7 }
                                  })
                                ]
                              }),
                              p.sandbox_enabled
                                ? jsx('span', {
                                    children: '● Sandbox ready',
                                    style: { color: GREEN, fontSize: 12, fontWeight: 500 }
                                  })
                                : jsx('button', {
                                    children: wiring === p.name ? 'Wiring…' : 'Wire to Sandbox',
                                    disabled: wiring === p.name,
                                    onClick: () => wireExisting(p.name),
                                    style: BTN_SECONDARY,
                                    type: 'button'
                                  })
                            ]
                          },
                          p.name
                        )
                      )
                    })
            ]
          })
        ]
      })
    ]
  })
}

export default {
  id: 'agent-flare',
  name: 'Agent Flare',
  register(ctx) {
    ctx.register({ area: 'statusBar.right', id: 'container', order: -100, render: () => jsx(Control, {}) })
    if (SIDEBAR_NAV_AREA && ROUTES_AREA) {
      ctx.register({
        area: ROUTES_AREA,
        id: 'profiles-page',
        data: { path: '/af-profiles' },
        render: () => jsx(ProfilesPage, {})
      })
      ctx.register({
        area: SIDEBAR_NAV_AREA,
        id: 'profiles-nav',
        order: 60,
        data: { codicon: 'layers', label: 'Sandbox Profiles', path: '/af-profiles' }
      })
    }
  }
}
