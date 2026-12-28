import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect, mock, test } from 'claude-code/testing'

const USAGE = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const HOME = 'C:\\Users\\prueba'
const DATOS = `${HOME}\\.claude\\mis-mods-datos`
const STATS = `${DATOS}\\enrutador-stats.json`
const MIAS = `${DATOS}\\enrutador-decisiones-ses-1.json`
type Entrada = { name: string; kind: 'file' | 'dir' | 'other'; size: number; mtimeMs: number; isLink: boolean }
const BASE = [{ id: 'intro', text: 'Eres Claude.', scope: 'shared' as const }]
const COMPOSE = { model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', surfaces: [], outputStyle: null, traits: [] }
// Lo que el motor añadiría a un comando escrito por la persona.
const RUN = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 80 } }
const START = { cwd: '/', surface: 'desktop' as const, isInteractive: true }

// Motor falso: clasificador con veredicto fijo, archivos en memoria y spawn que devuelve el modelo.
const engine = (
  on: On, verdict: string, files: Record<string, string> = {},
  { ahora = 1000, listado = [] as Entrada[], alLeer = undefined as ((path: string) => void) | undefined } = {},
) => {
  const llamadas = { clasificador: 0 }
  const procesos: (readonly string[])[] = []
  mock.store(on)
  mock.env(on, { USERPROFILE: HOME })
  mock.clock(on, { now: ahora })
  on('fs.list', () => ({ value: listado }))
  on('process.run', (_, e) => {
    procesos.push(e.argv)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('command.register', () => ({ value: { command: 'enrutador' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'ses-1' }))
  on('ui.status', () => ({ value: undefined }))
  on('model.complete', () => {
    llamadas.clasificador += 1

    return { value: { isAnswered: true, text: verdict, usage: USAGE } }
  })
  on('fs.read', (_, e) => {
    const text = files[e.path]
    alLeer?.(e.path)
    if (text === undefined) throw new Error('ENOENT')

    return { value: text }
  })
  on('fs.write', (_, e) => {
    files[e.path] = e.text

    return { value: undefined }
  })
  on('prompt.compose', () => ({ sections: BASE }))
  on('agent.spawn', (_, e) => ({ model: e.model ?? 'inherit', agentId: 'a1' }))

  return { llamadas, files, procesos }
}

// El tipo de los argumentos no incluye parentModel, pero el kit lo acepta.
const spawn = ($: Engine, args: Record<string, unknown>) =>
  $.agent.spawn({ parentModel: 'claude-opus-5-5', ...args } as Parameters<typeof $.agent.spawn>[0])

test('Explore va a Haiku sin llamar al clasificador', async ($, on) => {
  const { llamadas } = engine(on, 'OPUS')
  await $.session.start(START)
  const res = await spawn($, { prompt: 'Mira la carpeta src', description: 'explorar src', subagentType: 'Explore' })
  expect(res.model).toBe('haiku')
  expect(llamadas.clasificador).toBe(0)
})

test('una descripción mecánica va a Haiku por regla', async ($, on) => {
  const { llamadas } = engine(on, 'OPUS')
  await $.session.start(START)
  const res = await spawn($, { prompt: 'Lista los .md de docs/', description: 'listar docs' })
  expect(res.model).toBe('haiku')
  expect(llamadas.clasificador).toBe(0)
})

test('una tarea fácil baja a Haiku por el clasificador', async ($, on) => {
  const { llamadas } = engine(on, 'HAIKU')
  await $.session.start(START)
  const res = await spawn($, { prompt: 'Renombra la variable x a total', description: 'renombrar variable' })
  expect(res.model).toBe('haiku')
  expect(llamadas.clasificador).toBe(1)
})

test('code-reviewer nunca va a Haiku', async ($, on) => {
  engine(on, 'HAIKU')
  await $.session.start(START)
  const res = await spawn($, {
    prompt: 'Revisa el diff', description: 'buscar errores en el diff', subagentType: 'agent-skills:code-reviewer',
  })
  expect(res.model).toBe('sonnet')
})

test('una tarea difícil se queda en el modelo del padre', async ($, on) => {
  engine(on, 'OPUS')
  await $.session.start(START)
  const res = await spawn($, { prompt: 'Rediseña la autenticación', description: 'arquitectura' })
  expect(res.model).toBe('inherit')
})

test('padre Sonnet y veredicto Opus: no sube', async ($, on) => {
  engine(on, 'OPUS')
  await $.session.start(START)
  const res = await spawn($, { prompt: 'Rediseña la autenticación', description: 'arquitectura', parentModel: 'claude-sonnet-5-5' })
  expect(res.model).toBe('inherit')
})

test('nunca elige fable; con padre fable baja a Opus', async ($, on) => {
  engine(on, 'FABLE')
  await $.session.start(START)
  const res = await spawn($, { prompt: 'Algo', description: 'tarea rara', parentModel: 'claude-fable-5-1' })
  expect(res.model).toBe('inherit')
})

test('con padre fable puede bajar a Opus', async ($, on) => {
  engine(on, 'OPUS')
  await $.session.start(START)
  const res = await spawn($, { prompt: 'Diseña algo', description: 'diseño', parentModel: 'claude-fable-5-1' })
  expect(res.model).toBe('opus')
})

test('un modelo elegido a mano no se toca', async ($, on) => {
  const { llamadas } = engine(on, 'HAIKU')
  await $.session.start(START)
  const res = await spawn($, { prompt: 'Busca TODOs', description: 'buscar', model: 'opus' })
  expect(res.model).toBe('opus')
  expect(llamadas.clasificador).toBe(0)
})

test('/enrutador off lo desactiva', async ($, on) => {
  engine(on, 'HAIKU')
  await $.session.start(START)
  await $.command.run({ ...RUN, command: 'enrutador', args: 'off' })
  const res = await spawn($, { prompt: 'Lista archivos', description: 'listar' })
  expect(res.model).toBe('inherit')
})

test('la sección de delegar está y no cambia entre turnos', async ($, on) => {
  engine(on, 'HAIKU')
  await $.session.start(START)
  const a = await $.prompt.compose({ ...COMPOSE, tools: ['Agent', 'Read'] })
  const b = await $.prompt.compose({ ...COMPOSE, tools: ['Agent', 'Read'] })
  const sa = a.sections.find(s => s.id === 'enrutador-modelos:delegar')
  expect(sa?.scope).toBe('session')
  expect(sa?.text).toContain('solo lánzalo cuando ahorre')
  expect(JSON.stringify(b.sections)).toBe(JSON.stringify(a.sections))
})

test('/enrutador delegar off quita la sección', async ($, on) => {
  engine(on, 'HAIKU')
  await $.session.start(START)
  await $.command.run({ ...RUN, command: 'enrutador', args: 'delegar off' })
  const c = await $.prompt.compose({ ...COMPOSE, tools: ['Agent'] })
  expect(c.sections.some(s => s.id === 'enrutador-modelos:delegar')).toBe(false)
  await $.command.run({ ...RUN, command: 'enrutador', args: 'delegar on' })
  const d = await $.prompt.compose({ ...COMPOSE, tools: ['Agent'] })
  expect(d.sections.some(s => s.id === 'enrutador-modelos:delegar')).toBe(true)
})

test('las estadísticas siguen el contrato y toleran un archivo roto', async ($, on) => {
  const { files } = engine(on, 'SONNET', { [STATS]: '{roto', [MIAS]: '{roto' })
  await $.session.start(START)
  await spawn($, { prompt: 'Mira src', description: 'explorar', subagentType: 'Explore' })
  await spawn($, { prompt: 'Añade un test', description: 'test nuevo' })
  await spawn($, { prompt: 'Busca', description: 'buscar', model: 'opus' })

  // enrutador-stats.json: solo los totales acumulados.
  const stats = JSON.parse(files[STATS] ?? '{}')
  expect(Object.keys(stats).sort()).toEqual(['actualizado', 'total'])
  expect(stats.actualizado).toBe(1000)
  expect(stats.total).toEqual({ haiku: 1, sonnet: 1, opus: 0, sinTocar: 1 })
  // enrutador-decisiones-<sesion>.json: lo de esta sesión.
  const mias = JSON.parse(files[MIAS] ?? '{}')
  expect(mias.sesion).toBe('ses-1')
  expect(mias.actualizado).toBe(1000)
  expect(mias.contadores).toEqual({ haiku: 1, sonnet: 1, opus: 0, sinTocar: 1 })
  expect(mias.decisiones.map((d: { motivo: string }) => d.motivo)).toEqual(['regla', 'clasificador', 'fijado'])
  expect(mias.decisiones[0]).toEqual({
    ts: 1000, sesion: 'ses-1', agentId: 'a1', descripcion: 'explorar', de: 'opus', a: 'haiku', motivo: 'regla',
  })

  const estado = await $.command.run({ ...RUN, command: 'enrutador', args: 'estado' })
  expect(JSON.stringify(estado)).toContain('Acumulado entre sesiones: Haiku 1, Sonnet 1, Opus 0, sin tocar 1')
})

test('7. dos sesiones a la vez no se pisan las decisiones y los totales se fusionan', async ($, on) => {
  const AJENA = { ts: 900, sesion: 'ses-2', descripcion: 'ajena', de: 'opus', a: 'haiku', motivo: 'regla' }
  let hecho = false
  const files: Record<string, string> = { [STATS]: JSON.stringify({ actualizado: 1, total: { haiku: 5, sonnet: 0, opus: 0, sinTocar: 0 } }) }
  // La sesión ses-2 escribe lo suyo justo después de nuestra primera lectura.
  engine(on, 'OPUS', files, {
    alLeer: path => {
      if (hecho) return
      hecho = true
      const suyo = path.includes('enrutador-decisiones-') ? `${DATOS}\\enrutador-decisiones-ses-2.json` : path
      files[suyo] = JSON.stringify({
        sesion: 'ses-2', actualizado: 900, contadores: { haiku: 1, sonnet: 0, opus: 0, sinTocar: 0 },
        sesiones: { 'ses-2': { haiku: 1, sonnet: 0, opus: 0, sinTocar: 0 } },
        total: { haiku: 6, sonnet: 0, opus: 0, sinTocar: 0 }, decisiones: [AJENA],
      })
      // ses-2 también suma su +1 al total compartido.
      if (suyo !== path) files[STATS] = JSON.stringify({ actualizado: 900, total: { haiku: 6, sonnet: 0, opus: 0, sinTocar: 0 } })
    },
  })
  await $.session.start(START)
  await spawn($, { prompt: 'Mira src', description: 'explorar', subagentType: 'Explore' })
  const decisiones = Object.values(files).flatMap(t => (JSON.parse(t) as { decisiones?: { sesion: string }[] }).decisiones ?? [])
  expect(decisiones.some(d => d.sesion === 'ses-2')).toBe(true)
  expect(decisiones.some(d => d.sesion === 'ses-1')).toBe(true)
  // Releer-fusionar-escribir: el total suma sobre lo que había al escribir (6 de ses-2 + 1 nuestro).
  expect(JSON.parse(files[STATS] ?? '{}').total.haiku).toBe(7)
})

test('7b. al arrancar se borran los archivos de decisiones con más de 7 días', async ($, on) => {
  const DIA = 24 * 60 * 60 * 1000
  const ahora = 30 * DIA
  const f = (name: string, mtimeMs: number): Entrada => ({ name, kind: 'file', size: 10, mtimeMs, isLink: false })
  const { procesos } = engine(on, 'OPUS', {}, {
    ahora,
    listado: [
      f('enrutador-decisiones-vieja.json', ahora - 8 * DIA),
      f('enrutador-decisiones-nueva.json', ahora - 2 * DIA),
      f('guardian-alertas-vieja.json', ahora - 8 * DIA),
      f('enrutador-stats.json', ahora - 9 * DIA),
    ],
  })
  await $.session.start(START)
  const borrado = procesos.find(a => a[0] === 'node' && a[1] === '-e')
  expect(borrado?.slice(3)).toEqual([`${DATOS}\\enrutador-decisiones-vieja.json`])
})
