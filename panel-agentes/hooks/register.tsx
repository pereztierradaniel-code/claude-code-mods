import { atom, read, update } from 'claude-code'
import type { EngineInterface, ModelUsage, Register } from 'claude-code'

import type { AgentRow, FeedItem, RouterTotals, UsageInfo } from '../types'

// Panel con lo que hace cada agente: tarjetas tipo dashboard con estado, modelo, coste y ahorro,
// cabecera con el uso del plan y del contexto, y un pie con alertas del guardián y del enrutador.

const PANE = 'panel-agentes'
const TITLE = 'Agentes'
const MAIN = 'principal'
const MAX_ROWS = 20
const MAX_DONE = 3
const MAX_FEED = 8
const USAGE_EVERY = 10_000
const BAR = 10

// USD por millón de tokens (entrada, salida), según mis-mods/CONTRATO.md (2026-10).
type Tier = 'haiku' | 'sonnet' | 'opus' | 'fable'
const TIERS: Tier[] = ['haiku', 'sonnet', 'opus', 'fable']
const PRICE: Record<Tier, [number, number]> = {
  haiku: [0.1, 0.5],
  sonnet: [2, 10],
  opus: [4, 20],
  fable: [10, 50],
}
const MODEL_COLOR: Record<Tier, string> = { haiku: 'green', sonnet: 'blue', opus: 'magenta', fable: 'yellow' }

const rows = atom({ plugin: 'panel-agentes', key: 'rows' } as const, [])
const now = atom({ plugin: 'panel-agentes', key: 'now' } as const, 0)
const usage = atom({ plugin: 'panel-agentes', key: 'usage' } as const, { at: 0 }, { shape: 'usage-1' })
const feed = atom({ plugin: 'panel-agentes', key: 'feed' } as const, [], { shape: 'feed-1' })
const showDone = atom({ plugin: 'panel-agentes', key: 'showDone' } as const, false)
const modeAtom = atom({ plugin: 'panel-agentes', key: 'modo' } as const, 'auto')
const compactHint = atom({ plugin: 'panel-agentes', key: 'compactHint' } as const, false)
const routes = atom({ plugin: 'panel-agentes', key: 'routes' } as const, {}, { shape: 'routes-1' })

// Botones de modo del bot de Telegram: escriben el mismo archivo "modo" que lee el puente.
const MODES: Array<[string, string, string]> = [
  ['auto', 'auto', 'green'], ['pc', 'pc', 'cyan'], ['movil', 'movil', 'yellow'], ['movil-pro', 'pro', 'magenta'],
]
const COMPACT_AT = 60 // % de contexto desde el que se recomienda /compact

const LIVE = ['pending', 'running', 'waiting', 'trabajando']
const STATUS: Record<string, string> = {
  pending: 'arrancando', running: 'trabajando', waiting: 'esperando', idle: 'en espera',
  completed: 'terminado', failed: 'falló', killed: 'parado', trabajando: 'trabajando',
}

const tierOf = (model: string): Tier | undefined => TIERS.find(t => model.toLowerCase().includes(t))

const cost = (model: string, u: ModelUsage) => {
  const [inp, out] = PRICE[tierOf(model) ?? 'opus']
  const tokensIn = u.input_tokens + u.cache_read_input_tokens * 0.1 + u.cache_creation_input_tokens * 1.25

  return (tokensIn * inp + u.output_tokens * out) / 1e6
}

const toolSummary = (e: Record<string, unknown>) => {
  const arg = [e.command, e.file_path, e.pattern, e.url, e.query, e.description, e.prompt]
    .find(v => typeof v === 'string') as string | undefined
  const tail = arg ? ` ${arg.replace(/\s+/g, ' ').slice(0, 60)}` : ''

  return `${String(e.tool)}${tail}`
}

const elapsed = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))

  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
}

const tokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))
const usd = (n: number) => `$${n.toFixed(n < 1 ? 3 : 2)}`
const cut = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`)
const hhmm = (ts: number) => {
  const d = new Date(ts)

  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// Verde < 70 %, amarillo 70-89 %, rojo ≥ 90 %.
const levelColor = (p: number) => (p >= 90 ? 'red' : p >= 70 ? 'yellow' : 'green')

const borderOf = (r: AgentRow) =>
  LIVE.includes(r.status) ? 'yellow' : r.status === 'completed' ? 'green' : r.status === 'failed' ? 'red' : 'gray'

const patch = ($: EngineInterface, id: string, fn: (r: AgentRow) => AgentRow) =>
  update($, rows, list => list.map(r => (r.id === id ? fn(r) : r)))

const ensureMain = async ($: EngineInterface, model: string) => {
  const list = await read($, rows)
  if (!list.some(r => r.id === MAIN)) {
    const t = await $.clock.now()
    await update($, rows, l => [{
      id: MAIN, description: 'Conversación principal', type: 'principal', model, parentModel: model,
      status: 'en espera', startedAt: t, lastTool: '', tools: 0, tokensIn: 0, tokensOut: 0, costUsd: 0, baselineUsd: 0,
    }, ...l])
  }
}

// --- Datos de otros mods (CONTRATO.md): se toleran archivos ausentes, vacíos o rotos. ---

const readJson = async ($: EngineInterface, path: string): Promise<unknown> => {
  try {
    const text = await $.fs.read(path)

    return typeof text === 'string' && text.trim() !== '' ? JSON.parse(text) : undefined
  } catch {
    return undefined
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown) => (typeof v === 'string' ? v : '')
const NIVELES = ['bloqueo', 'pregunta', 'tapado', 'aviso'] as const

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

// Id de sesión apto para un nombre de archivo, igual que lo escriben guardian y enrutador (CONTRATO.md).
const fileId = (sid: string) => sid.replace(/[^\w-]/g, '_') || 'sin-sesion'

const dataDir = async ($: EngineInterface) =>
  `${(await $.env.get('USERPROFILE').catch(() => undefined)) || 'C:\\Users\\usuario'}\\.claude\\mis-mods-datos`

// Totales acumulados del enrutador (enrutador-stats.json); undefined si no hay archivo válido.
const loadTotals = async ($: EngineInterface): Promise<RouterTotals | undefined> => {
  const stats = await readJson($, `${await dataDir($)}\\enrutador-stats.json`)
  const t = isObj(stats) && isObj(stats.total) ? stats.total : undefined
  if (!t) return undefined

  return { haiku: num(t.haiku), sonnet: num(t.sonnet), opus: num(t.opus), sinTocar: num(t.sinTocar) }
}

// Solo los archivos de esta sesión: guardian-alertas-<sesion>.json y enrutador-decisiones-<sesion>.json.
const loadFeed = async ($: EngineInterface, sid: string): Promise<FeedItem[]> => {
  const dir = await dataDir($)
  const out: FeedItem[] = []

  const alerts = await readJson($, `${dir}\\guardian-alertas-${fileId(sid)}.json`)
  if (Array.isArray(alerts)) {
    for (const a of alerts) {
      if (!isObj(a) || a.sesion !== sid || typeof a.ts !== 'number') continue
      const kind = NIVELES.find(n => n === a.nivel) ?? 'aviso'
      out.push({ ts: a.ts, kind, title: str(a.titulo) || 'Alerta', text: str(a.explicacion) || str(a.detalle) })
    }
  }

  const mine = await readJson($, `${dir}\\enrutador-decisiones-${fileId(sid)}.json`)
  const decisions = isObj(mine) && Array.isArray(mine.decisiones) ? mine.decisiones : []
  for (const d of decisions) {
    if (!isObj(d) || d.sesion !== sid || typeof d.ts !== 'number') continue
    out.push({
      ts: d.ts, kind: 'enrutador', title: 'enrutador',
      text: `«${str(d.descripcion) || 'agente'}» ${str(d.de) || '?'} → ${str(d.a) || '?'}`,
    })
  }

  return out.sort((x, y) => x.ts - y.ts).slice(-MAX_FEED)
}

const homeDir = async ($: EngineInterface) => (await $.env.get('USERPROFILE').catch(() => undefined)) || 'C:\\Users\\usuario'
const modePath = async ($: EngineInterface) => `${await homeDir($)}\\.claude\\channels\\telegram\\puente\\modo`
const hintPath = async ($: EngineInterface) => `${await dataDir($)}\\compactar-recomendado.txt`

const setMode = async ($: EngineInterface, value: string) => {
  await $.fs.write(await modePath($), value)
  await update($, modeAtom, () => value)
}

// Compacta la conversación (lo mismo que /compact). Solo entre turnos: si hay uno en marcha, avisa y no hace nada.
const doCompact = async ($: EngineInterface) => {
  try {
    await $.session.compact()
    await $.fs.write(await hintPath($), '')
    $.ui.status('Conversación compactada')
  } catch {
    $.ui.status('No se puede compactar mientras Claude trabaja: espera a que termine')
  }
}

const refreshUsage = async ($: EngineInterface, t: number) => {
  const prev = await read($, usage)
  if (prev.at !== 0 && t - prev.at < USAGE_EVERY) return
  try {
    const u = await $.session.usage()
    const pct = (kind: string) => u.rateLimits.find(l => l.kind === kind)?.percentUsed
    const next: UsageInfo = { fiveHour: pct('five_hour'), week: pct('seven_day'), context: u.context.percent, contextTokens: u.context.tokens, at: t }
    await update($, usage, () => next)
  } catch {
    await update($, usage, v => ({ ...v, at: t }))
  }
}

// Cada 2 s: estados de los agentes vivos, alertas y decisiones; el uso, como mucho cada 10 s.
const poll = async ($: EngineInterface) => {
  const list = await read($, rows)
  const t = await $.clock.now()
  const anyLive = list.some(r => LIVE.includes(r.status))
  if (anyLive) await update($, now, () => t)

  await refreshUsage($, t).catch(() => undefined)

  const sid = await $.session.id().catch(() => '')
  const m = String(await $.fs.read(await modePath($)).catch(() => 'auto')).trim()
  if (m !== (await read($, modeAtom))) await update($, modeAtom, () => m)
  // /compact: lo pide el contexto alto o un archivo con el id de esta sesión (lo escribe Claude al recomendarlo).
  const flag = sid !== '' && String(await $.fs.read(await hintPath($)).catch(() => '')).trim() === sid
  const wantCompact = ((await read($, usage)).context ?? 0) >= COMPACT_AT || flag
  if (wantCompact !== (await read($, compactHint))) await update($, compactHint, () => wantCompact)
  const items = await loadFeed($, sid).catch(() => [] as FeedItem[])
  const old = await read($, feed)
  if (JSON.stringify(old) !== JSON.stringify(items)) await update($, feed, () => items)
  const total = await loadTotals($).catch(() => undefined)
  const oldRoutes = await read($, routes)
  if (JSON.stringify(oldRoutes.total) !== JSON.stringify(total)) await update($, routes, () => (total ? { total } : {}))

  if (!list.some(r => r.id !== MAIN && LIVE.includes(r.status))) return
  const agents = await $.agent.list()
  for (const a of agents) {
    const row = list.find(r => r.id === a.id)
    if (row && row.status !== a.status) {
      const isEnded = !LIVE.includes(a.status)
      await patch($, a.id, r => ({ ...r, status: a.status, endedAt: isEnded ? (r.endedAt ?? t) : undefined }))
    }
  }
}

const FEED_ICON: Record<FeedItem['kind'], [string, string | undefined]> = {
  bloqueo: ['⛔', 'red'], pregunta: ['⚠', 'yellow'], tapado: ['🔒', undefined], aviso: ['ℹ', undefined], enrutador: ['→', 'gray'],
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'agentes', description: 'Abre el panel de agentes de Claude' })
    $.clock.every(2000, () => void poll($).catch(() => undefined))
    void $.ui.open({ id: PANE, title: TITLE })

    return next(e)
  })

  on('command.run', { command: 'agentes' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })

    return { text: 'Panel de agentes abierto.' }
  })

  on('agent.spawn', async ($, e, next) => {
    const res = await next(e)
    if (res.deny === undefined && res.agentId !== undefined && e.resume === undefined) {
      const t = await $.clock.now()
      const row: AgentRow = {
        id: res.agentId, description: e.description || e.prompt.slice(0, 60), type: e.subagentType,
        model: res.model, parentModel: e.parentModel, status: 'pending', startedAt: t,
        lastTool: '', tools: 0, tokensIn: 0, tokensOut: 0, costUsd: 0, baselineUsd: 0,
      }
      await update($, rows, list => [...list.filter(r => r.id !== row.id), row].slice(-MAX_ROWS))
      await update($, now, () => t)
    } else if (res.agentId !== undefined && e.resume !== undefined) {
      await patch($, res.agentId, r => ({ ...r, status: 'running', endedAt: undefined }))
    }

    return res
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const id = e.agentId ?? MAIN
    const summary = toolSummary(e as unknown as Record<string, unknown>)
    await patch($, id, r => ({
      ...r, lastTool: summary, tools: r.tools + 1,
      status: id === MAIN ? 'trabajando' : (r.status === 'pending' ? 'running' : r.status),
    }))

    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      await ensureMain($, '')
      await patch($, MAIN, r => ({ ...r, status: 'trabajando' }))
    }

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const id = e.agentId ?? MAIN
    const u = e.usage
    const t = await $.clock.now()
    if (id === MAIN && u) await ensureMain($, u.model)
    await patch($, id, r => {
      const model = u?.model || r.model
      const spent = u ? cost(model, u) : 0
      const baseline = u ? cost(r.parentModel || model, u) : 0

      return {
        ...r,
        model,
        status: id === MAIN ? 'en espera' : (e.reason === 'answer' ? 'completed' : e.reason === 'aborted' ? 'killed' : 'failed'),
        endedAt: id === MAIN ? undefined : t,
        tokensIn: r.tokensIn + (u ? u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens : 0),
        tokensOut: r.tokensOut + (u?.output_tokens ?? 0),
        costUsd: r.costUsd + spent,
        baselineUsd: r.baselineUsd + (id === MAIN ? spent : baseline),
      }
    })
    await update($, now, () => t)

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const list = await read($, rows)
    const t = (await read($, now)) || (await $.clock.now())
    const use = await read($, usage)
    const items = await read($, feed)
    const isOpen = await read($, showDone)
    const routed = (await read($, routes)).total
    const mode = await read($, modeAtom)
    const wantCompact = await read($, compactHint)

    // Ancho útil: el panel lateral suele tener 50-60 columnas; dentro de una tarjeta quedan 4 menos.
    const cols = Math.max(30, Math.min(e.props.bodyColumns || 56, 100))
    const inner = cols - 4
    // En el terminal los bordes son caracteres; en las demás superficies el borde lo pinta la propia app.
    const isNarrow = e.surface === 'mobile' || cols < 44

    const agents = list.filter(r => r.id !== MAIN)
    const live = agents.filter(r => LIVE.includes(r.status))
    const done = agents.filter(r => !LIVE.includes(r.status)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
    const main = list.find(r => r.id === MAIN)
    const spent = list.reduce((s, r) => s + r.costUsd, 0)
    const saved = list.reduce((s, r) => s + Math.max(0, r.baselineUsd - r.costUsd), 0)
    const shownDone = isOpen ? done : done.slice(0, MAX_DONE)
    const hidden = done.length - shownDone.length
    const cards = [
      ...(main ? [main] : []),
      ...[...live].sort((a, b) => b.startedAt - a.startedAt),
      ...shownDone,
    ]

    const bar = (label: string, p: number | undefined) => {
      if (p === undefined) return <Text dimColor>{label} sin datos todavía</Text>
      const filled = Math.max(0, Math.min(BAR, Math.round(p / 10)))

      return (
        <Text>
          {label} <Text color={levelColor(p)}>{'█'.repeat(filled)}</Text>
          <Text dimColor>{'░'.repeat(BAR - filled)}</Text> {Math.round(p)}%
        </Text>
      )
    }

    const title = cut(
      `${TITLE} · ${live.length} trabajando · ${agents.length} subagentes · ${usd(spent)}${saved > 0.0005 ? ` · ahorro ${usd(saved)}` : ''}`,
      inner,
    )
    const noPlan = use.fiveHour === undefined && use.week === undefined
    const plan = noPlan
      ? <Text dimColor>Plan: sin datos todavía</Text>
      : inner >= 46 && !isNarrow
        ? <Box flexDirection="row">{bar('Plan 5h', use.fiveHour)}<Text>  </Text>{bar('Semana', use.week)}</Box>
        : <Box flexDirection="column">{bar('Plan 5h', use.fiveHour)}{bar('Semana ', use.week)}</Box>

    const card = (r: AgentRow) => {
      const isLive = LIVE.includes(r.status)
      const isMain = r.id === MAIN
      const tier = tierOf(r.model)
      const modelLabel = tier ?? (r.model ? cut(r.model, 12) : '—')
      const save = r.baselineUsd - r.costUsd
      const time = elapsed((r.endedAt ?? t) - r.startedAt)
      const head = cut(r.description, Math.max(8, inner - modelLabel.length - 3))
      const state = [STATUS[r.status] ?? r.status, isMain ? 'principal' : time, `${r.tools} herramientas`].join(' · ')
      const money = `${tokens(r.tokensIn)}/${tokens(r.tokensOut)} tok · ${usd(r.costUsd)}${save > 0.0005 ? ` (ahorro ${usd(save)})` : ''}`

      return (
        <Box key={`tarjeta-${r.id}`} flexDirection="column" borderStyle="round" borderColor={borderOf(r)} paddingX={1}>
          <Box flexDirection="row" justifyContent="space-between">
            <Text>
              <Text color={borderOf(r)}>{isLive ? '●' : '○'} </Text>
              <Text bold>{head}</Text>
            </Text>
            <Text color={tier ? MODEL_COLOR[tier] : undefined} dimColor={!tier}>{modelLabel}</Text>
          </Box>
          <Text dimColor>{cut(state, inner)}</Text>
          <Text dimColor>{cut(money, inner)}</Text>
          {r.lastTool !== '' && <Text dimColor>{cut(`última: ${r.lastTool}`, inner)}</Text>}
          {!isMain && (
            <Box flexDirection="row" gap="xs">
              <Button key={`ver-${r.id}`} variant="primary" onPress={() => void $.ui.view({ agentId: r.id })}>
                <Text color="black" backgroundColor="cyan" bold>{' Ver '}</Text>
              </Button>
              {isLive && (
                <Button key={`parar-${r.id}`}
                  onPress={() => void $.tool.call({ tool: 'TaskStop', task_id: r.id }).catch(() => undefined)}>
                  <Text color="white" backgroundColor="red" bold>{' Parar '}</Text>
                </Button>
              )}
            </Box>
          )}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
          <Text bold>{title}</Text>
          {plan}
          {use.context === undefined ? <Text dimColor>Contexto sin datos todavía</Text> : bar('Contexto', use.context)}
          <Box flexDirection="row" justifyContent="space-between">
            <Text color="gray" dimColor>
              {use.contextTokens === undefined ? '' : `${use.contextTokens.toLocaleString('es-ES')} tokens de contexto`}
            </Text>
            <Box flexDirection="row" gap="xs">
              {MODES.map(([value, label, color]) => (
                <Button key={`modo-${value}`} variant={mode === value ? 'primary' : 'secondary'}
                  onPress={() => void setMode($, value).catch(() => undefined)}>
                  {mode === value
                    ? <Text color="black" backgroundColor={color} bold>{` ● ${label} `}</Text>
                    : <Text color={color}>{` ${label} `}</Text>}
                </Button>
              ))}
            </Box>
          </Box>
          {wantCompact && (
            <Box flexDirection="row" justifyContent="flex-end" marginTop={1}>
              <Button key="compactar" variant="primary" onPress={() => void doCompact($)}>
                <Text color="white" backgroundColor="red" bold>{'  ⚠ /compact  '}</Text>
              </Button>
            </Box>
          )}
          {routed && (
            <Box flexDirection="column">
              <Text dimColor>Enrutador (acumulado):</Text>
              <Text dimColor>
                {cut(`haiku ${routed.haiku} · sonnet ${routed.sonnet} · opus ${routed.opus} · sin tocar ${routed.sinTocar}`, inner)}
              </Text>
            </Box>
          )}
        </Box>
        {cards.length === 0 && <Text dimColor>Aún no hay actividad. Los agentes aparecerán aquí.</Text>}
        {cards.map(card)}
        {done.length > MAX_DONE && (
          <Box flexDirection="row">
            <Text dimColor>
              {' '}{isOpen ? `${done.length} terminados` : `+${hidden} terminados (ocultos)`}{' '}
            </Text>
            <Button key="terminados" label={isOpen ? 'Ocultar' : 'Mostrar'}
              onPress={() => void update($, showDone, v => !v)} />
          </Box>
        )}
        <Text dimColor>{cut('── Actividad y alertas ──────────────────────────────', cols)}</Text>
        {items.length === 0 && <Text dimColor> Sin alertas en esta sesión.</Text>}
        {[...items].reverse().map(it => {
          const [icon, color] = FEED_ICON[it.kind]
          const body = it.text ? `${it.title} — ${it.text}` : it.title

          return (
            <Text>
              <Text color={color}> {icon} </Text>
              <Text dimColor>{hhmm(it.ts)} </Text>
              <Text color={it.kind === 'enrutador' ? 'gray' : undefined}>{cut(body, Math.max(10, cols - 12))}</Text>
            </Text>
          )
        })}
      </Box>
    )
  })
}
