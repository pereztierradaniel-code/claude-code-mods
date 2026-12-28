import { expect, mock, test } from 'claude-code/testing'
import type { AgentSpawnInput, On, TurnCompleteInput } from 'claude-code'

const PANE = {
  plugin: 'panel-agentes',
  component: 'Pane',
  requestId: 'panel-agentes',
  props: {
    title: 'Agentes',
    isFocused: false,
    bodyColumns: 56,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

const spawn = (description: string, parentModel = 'claude-opus-5-5'): AgentSpawnInput => ({
  tool_use_id: `tu-${description}`, prompt: description, description, subagentType: 'general-purpose',
  provider: { plugin: 'engine', tier: 'core' }, parentModel, background: false, fork: false,
})

const done = (agentId: string, model: string, input = 1000, output = 100): TurnCompleteInput => ({
  answer: 'ok', durationMs: 10, isAborted: false, turnId: `t-${agentId}`, agentId, reason: 'answer',
  usage: { model, input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
})

// El motor de mentira: cada agent.spawn devuelve el id y el modelo que diga `models`.
const engine = (on: On, models: Record<string, string> = {}) => {
  let n = 0
  on('command.register', () => ({ value: { command: 'agentes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.spawn', (_, e) => ({ model: models[e.description] ?? 'claude-haiku-5-5', agentId: `a${++n}` }))
  on('tool.call', () => ({ result: {} }))
  on('turn.complete', () => ({ text: '' }))
  on('agent.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 's1' }))
  mock.env(on, { USERPROFILE: 'C:\\Users\\usuario' })
}

const GUARDIAN = JSON.stringify([
  { ts: 1000, sesion: 's1', nivel: 'bloqueo', titulo: 'Clave bloqueada', detalle: 'cat .env', explicacion: 'El comando iba a mostrar .env en pantalla' },
  { ts: 1100, sesion: 's2', nivel: 'pregunta', titulo: 'Otra sesión', detalle: 'x', explicacion: 'no debe salir' },
])
// Archivos por sesión (CONTRATO.md); el de s1 trae por error una decisión de s2, que tampoco debe salir.
const DECISIONES = JSON.stringify({
  sesion: 's1', actualizado: 1300, contadores: { haiku: 1, sonnet: 0, opus: 0, sinTocar: 0 },
  decisiones: [
    { ts: 1200, sesion: 's1', descripcion: 'Revisar chats', de: 'opus', a: 'haiku', motivo: 'regla' },
    { ts: 1300, sesion: 's2', descripcion: 'Ajena', de: 'opus', a: 'sonnet', motivo: 'regla' },
  ],
})
const TOTALES = JSON.stringify({ actualizado: 1300, total: { haiku: 4, sonnet: 2, opus: 1, sinTocar: 3 } })
const DATOS = 'C:\\Users\\usuario\\.claude\\mis-mods-datos\\'
const ARCHIVOS: Record<string, string> = {
  [`${DATOS}guardian-alertas-s1.json`]: GUARDIAN,
  [`${DATOS}enrutador-decisiones-s1.json`]: DECISIONES,
  [`${DATOS}enrutador-stats.json`]: TOTALES,
}

test('el panel muestra cada subagente con su modelo, herramienta y coste', async ($, on) => {
  mock.clock(on, { now: 1000 })
  engine(on)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.agent.spawn(spawn('buscar TODOs'))
  await $.tool.call({ tool: 'Grep', pattern: 'TODO', agentId: 'a1' })

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /buscar TODOs/ }))?.text).toContain('buscar TODOs')
    expect((await ui.find({ type: 'Text', text: /^haiku$/ }))?.props.color).toBe('green')
    expect((await ui.find({ type: 'Text', text: /última: Grep TODO/ }))?.text).toContain('Grep TODO')
    expect(await ui.find({ key: 'parar-a1' })).toBeDefined()
    await ui.unmount()
  }
})

test('con 0 agentes: cabecera, "sin datos todavía" y pie vacío', async ($, on) => {
  mock.clock(on, { now: 1000 })
  engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /0 trabajando · 0 subagentes/ }))).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /Plan: sin datos todavía/ }))).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /Aún no hay actividad/ }))).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /Sin alertas en esta sesión/ }))).toBeDefined()
  expect((await ui.drawn())).toMatchObject({ type: 'Box' })
  await ui.unmount()
})

test('vivos siempre visibles y como mucho 3 terminados; el resto se agrupa', async ($, on) => {
  const clock = mock.clock(on, { now: 1000 })
  engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  for (const d of ['uno', 'dos', 'tres', 'cuatro', 'cinco']) await $.agent.spawn(spawn(d))
  for (const id of ['a1', 'a2', 'a3', 'a4']) {
    await clock.advance(1000)
    await $.turn.complete(done(id, 'claude-haiku-5-5'))
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /1 trabajando · 5 subagentes/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\+1 terminados \(ocultos\)/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^uno$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^cinco$/ })).toBeDefined()
  expect(await ui.find({ key: 'parar-a5' })).toBeDefined()
  expect(await ui.find({ key: 'parar-a4' })).toBeUndefined()
  expect(await ui.find({ key: 'ver-a4' })).toBeDefined()

  await ui.press({ key: 'terminados' })
  expect(await ui.find({ type: 'Text', text: /^uno$/ })).toBeDefined()
  expect((await ui.find({ key: 'terminados' }))?.props.label).toBe('Ocultar')
  await ui.unmount()
})

test('barras de plan y contexto con color por umbral', async ($, on) => {
  const clock = mock.clock(on, { now: 1000 })
  engine(on)
  on('session.usage', () => ({
    value: {
      startedAt: 0, context: { window: 200000, tokens: 62000, percent: 31 },
      rateLimits: [{ kind: 'five_hour', percentUsed: 95 }, { kind: 'seven_day', percentUsed: 75 }],
    },
  }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(2000)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = await ui.findAll({ type: 'Text' })
  const fill = (n: number) => texts.find(t => t.text === '█'.repeat(n))
  expect(fill(10)?.props.color).toBe('red')
  expect(fill(8)?.props.color).toBe('yellow')
  expect(fill(3)?.props.color).toBe('green')
  expect(texts.some(t => t.text === '░'.repeat(7))).toBe(true)
  await ui.unmount()
})

test('alertas del guardián y decisiones del enrutador, solo de esta sesión', async ($, on) => {
  const clock = mock.clock(on, { now: 1000 })
  engine(on)
  const leidos: string[] = []
  on('fs.read', (_, e) => {
    leidos.push(e.path)
    const texto = ARCHIVOS[e.path]
    if (texto === undefined) throw new Error('ENOENT')
    return { value: texto }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(2000)
  // Solo los archivos de su sesión y los totales del enrutador.
  const propios = ['modo', 'compactar-recomendado.txt']
  expect([...new Set(leidos)].filter(p => !propios.some(x => p.endsWith(x))).sort()).toEqual(Object.keys(ARCHIVOS).sort())

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /Clave bloqueada — El comando iba a mostrar/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /«Revisar chats» opus → haiku/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Otra sesión/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /Ajena/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /^Enrutador \(acumulado\):$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^haiku 4 · sonnet 2 · opus 1 · sin tocar 3$/ })).toBeDefined()
    const icon = (await ui.findAll({ type: 'Text', text: /⛔/ })).find(t => t.text.trim() === '⛔')
    expect(icon?.props.color).toBe('red')
    await ui.unmount()
  }
})

test('un JSON roto o ausente no rompe el panel', async ($, on) => {
  const clock = mock.clock(on, { now: 1000 })
  engine(on)
  on('fs.read', (_, e) => ({ value: e.path.endsWith('guardian-alertas-s1.json') || e.path.endsWith('enrutador-stats.json') ? '{roto' : '' }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(2000)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Sin alertas en esta sesión/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /0 trabajando/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Enrutador \(acumulado\)/ })).toBeUndefined()
  await ui.unmount()
})

test('precio de fable: 1M de entrada cuesta $10 y ahorra frente a opus si baja de modelo', async ($, on) => {
  mock.clock(on, { now: 1000 })
  engine(on, { caro: 'claude-fable-5-1', barato: 'claude-haiku-5-5' })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.agent.spawn(spawn('caro', 'claude-fable-5-1'))
  await $.agent.spawn(spawn('barato', 'claude-fable-5-1'))
  await $.turn.complete(done('a1', 'claude-fable-5-1', 1_000_000, 0))
  await $.turn.complete(done('a2', 'claude-haiku-5-5', 1_000_000, 0))

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^fable$/ }))?.props.color).toBe('yellow')
  expect(await ui.find({ type: 'Text', text: /1000k\/0 tok · \$10\.00$/ })).toBeDefined()
  // haiku: 1M × 0,10 = $0.100; con fable habría costado $10 → ahorro $9.90.
  expect(await ui.find({ type: 'Text', text: /\$0\.100 \(ahorro \$9\.90\)/ })).toBeDefined()
  await ui.unmount()
})

test('tokens de contexto, botones de modo de Telegram y botón /compact', async ($, on) => {
  const clock = mock.clock(on, { now: 1000 })
  engine(on)
  const escritos: Record<string, string> = {}
  let compactado = 0
  on('fs.write', (_, e) => { escritos[e.path] = String(e.text); return { value: undefined } })
  on('session.compact', (_, e) => { compactado += 1; return { skip: 'prueba' } })
  on('session.usage', () => ({
    value: {
      startedAt: 0, context: { window: 200000, tokens: 130000, percent: 65 },
      rateLimits: [{ kind: 'five_hour', percentUsed: 10 }],
    },
  }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(2000)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /130.000 tokens de contexto|130,000 tokens de contexto/ })).toBeDefined()
  for (const m of ['auto', 'pc', 'movil', 'movil-pro']) expect(await ui.find({ key: 'modo-' + m })).toBeDefined()
  await ui.press({ key: 'modo-movil-pro' })
  expect(Object.entries(escritos).some(([p, v]) => p.endsWith('modo') && v === 'movil-pro')).toBe(true)

  await ui.press({ key: 'compactar' })
  expect(compactado).toBe(1)
  await ui.unmount()
})
