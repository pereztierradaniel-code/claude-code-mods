import { expect, mock, test } from 'claude-code/testing'

test('/planificar lanza al planificador en Opus como agente Plan', async ($, on) => {
  const spawns: { model?: string; subagentType: string }[] = []
  const clock = mock.clock(on)
  on('ui.toast', () => ({ value: undefined }))
  on('ui.notify', () => ({ value: undefined }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.spawn', (_, e) => {
    const raw = e as unknown as { subagent_type?: string }
    spawns.push({ model: e.model, subagentType: e.subagentType ?? raw.subagent_type ?? '' })

    return { model: e.model ?? 'inherit', agentId: `ag${spawns.length}` }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const out = await $.command.run({ command: 'planificar', args: 'añadir modo oscuro' })
  expect(JSON.stringify(out)).toContain('Planificando')
  await clock.advance(10)

  expect(spawns[0]?.model).toBe('opus')
  expect(spawns[0]?.subagentType).toBe('Plan')
})

test('sin tarea solo abre el panel', async ($, on) => {
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const out = await $.command.run({ command: 'planificar', args: '' })
  expect(JSON.stringify(out)).toContain('Uso: /planificar')
})

const CLASSIFIER_DENY = 'The server-side auto mode classifier gave no verdict for Agent: the request that produced this action did not ask for one. Issue the action again once, as-is; if it is denied again, continue with other tasks'

// Prepara los mocks comunes; `answer` decide qué devuelve cada spawn (n empieza en 1).
const setup = (on: Parameters<Parameters<typeof test>[1]>[1], answer: (n: number) => { deny: string } | null) => {
  const spawns: { model?: string; subagentType: string }[] = []
  const toasts: string[] = []
  const clock = mock.clock(on)
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })
  on('ui.notify', () => ({ value: undefined }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.spawn', (_, e) => {
    const raw = e as unknown as { subagent_type?: string }
    spawns.push({ model: e.model, subagentType: e.subagentType ?? raw.subagent_type ?? '' })
    const res = answer(spawns.length)

    return res ?? { model: e.model ?? 'inherit', agentId: `ag${spawns.length}` }
  })

  return { spawns, toasts, clock }
}

test('deny la primera vez y éxito al reintentar: el ciclo continúa', async ($, on) => {
  const { spawns, toasts, clock } = setup(on, n => (n === 1 ? { deny: CLASSIFIER_DENY } : null))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'planificar', args: 'añadir modo oscuro' })
  await clock.advance(10)
  expect(spawns.length).toBe(1)
  await clock.advance(2000)

  expect(spawns.length).toBe(2)
  expect(spawns[1]?.subagentType).toBe('Plan')
  expect(spawns[1]?.model).toBe('opus')

  // El kit de pruebas no puede fijar agentId (lo pone el core), así que el ciclo
  // acaba en «no arrancó»; lo que importa es que el reintento aceptado no
  // cae al respaldo general-purpose ni muestra el aviso del modo Auto.
  await clock.advance(10)
  expect(spawns.length).toBe(2)
  const final = toasts.join('\n')
  expect(final).not.toContain('Aceptar ediciones')
  expect(final).not.toContain('auto mode')
})

test('deny siempre por el clasificador del modo Auto: pide «Aceptar ediciones»', async ($, on) => {
  const { spawns, toasts, clock } = setup(on, () => ({ deny: CLASSIFIER_DENY }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'planificar', args: 'añadir modo oscuro' })
  await clock.advance(2100)

  expect(spawns.map(s => s.subagentType)).toEqual(['Plan', 'Plan', 'general-purpose'])
  const final = toasts.join('\n')
  expect(final).toContain('Aceptar ediciones')
  expect(final).toContain('falló')
})

test('deny siempre por otro motivo: mantiene el mensaje antiguo', async ($, on) => {
  const { toasts, clock } = setup(on, () => ({ deny: 'límite de agentes alcanzado' }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'planificar', args: 'añadir modo oscuro' })
  await clock.advance(2100)

  const final = toasts.join('\n')
  expect(final).toContain('falló: Planificador: límite de agentes alcanzado')
  expect(final).not.toContain('Aceptar ediciones')
})
