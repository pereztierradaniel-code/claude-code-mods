import type { EngineInterface, Register } from 'claude-code'

// Envía cada subagente al modelo más barato que pueda hacerlo bien.
// Primero reglas rápidas (sin llamar a ningún modelo); para el resto, Haiku clasifica.
// Solo baja de modelo: nunca sube por encima del padre y nunca elige fable.

// ── Reglas rápidas (editables) ───────────────────────────────────────────────
const REGLAS = {
  // Tipos de agente que siempre van a Haiku.
  haikuTipos: ['Explore', 'claude-code-guide', 'statusline-setup'],
  // Tipos que nunca bajan de Sonnet (revisan calidad o planifican).
  minimoSonnet: [
    'agent-skills:code-reviewer', 'agent-skills:security-auditor',
    'agent-skills:test-engineer', 'Plan',
  ],
  // Descripciones claramente mecánicas → Haiku.
  mecanico: /^\s*(buscar?|busca|localizar?|listar?|lista|contar?|cuenta|leer y resumir|lee y resume|resumir (la )?salida|actualizar? (las )?notas|actualiza (las )?notas|comprobar? que existe|comprueba que existe|search|find|list|count|grep|locate)\b/i,
  // Si aparece algo de esto, no es mecánico: decide el clasificador.
  noMecanico: /arregl|corrig|implement|diseñ|refactor|depur|arquitect|segur|fix|debug|design|migra/i,
}

type Tier = 'haiku' | 'sonnet' | 'opus'
type Motivo = 'regla' | 'clasificador' | 'fijado'
type Contadores = { haiku: number; sonnet: number; opus: number; sinTocar: number }
type Decision = {
  ts: number; sesion: string; agentId?: string
  descripcion: string; de: string; a: string; motivo: Motivo
}
// enrutador-stats.json: solo los totales acumulados entre sesiones (CONTRATO.md).
type Stats = { actualizado: number; total: Contadores }
// enrutador-decisiones-<sesion>.json: lo de una sesión; solo la escribe esa sesión.
type DeSesion = { sesion: string; actualizado: number; contadores: Contadores; decisiones: Decision[] }

// fable cuenta como el más alto: si el padre es fable se puede bajar a cualquiera.
const RANK: Record<string, number> = { haiku: 0, sonnet: 1, opus: 2, fable: 3 }
const KEY_ON = 'enabled'
const KEY_DELEGAR = 'delegar'
const MAX_DECISIONES = 30
const PREFIJO_SESION = 'enrutador-decisiones-'
const DIAS_SESION = 7
// Borra los archivos que se le pasan (node siempre está; $.fs no sabe borrar). Ignora los que ya no existan.
const BORRAR = 'for (const f of process.argv.slice(1)) { try { require("fs").unlinkSync(f) } catch {} }'

const CLASSIFIER = `Clasificas tareas para subagentes de programación. Responde con UNA palabra: HAIKU, SONNET u OPUS.
HAIKU  = mecánico y acotado: buscar archivos o texto, leer y resumir, listar, contar, renombrar, cambios triviales, comandos simples, ejecutar pruebas y resumir la salida.
SONNET = trabajo normal de desarrollo: implementar una función o arreglo claro, escribir tests, refactor local, revisar código, investigar con varios pasos.
OPUS   = difícil o arriesgado: diseño o arquitectura, depurar algo poco claro, seguridad, cambios grandes en muchos archivos, decisiones con ambigüedad.
Ejemplos:
"Busca dónde se define parseConfig" → HAIKU
"Ejecuta npm test y dime qué falla" → HAIKU
"Añade validación de email al formulario y su test" → SONNET
"Revisa este diff y señala errores" → SONNET
"Averigua por qué la caché se corrompe a veces" → OPUS
"Propón la arquitectura del nuevo sistema de pagos" → OPUS
Ante la duda, elige el nivel superior.`

const DELEGAR = {
  id: 'enrutador-modelos:delegar',
  scope: 'session',
  text:
    'Un subagente cuesta unos 55.000 tokens solo al arrancar, así que solo lánzalo cuando ahorre: ' +
    'trabajo mecánico que obligue a leer mucho (más de ~10 archivos, salidas largas, analizar un ' +
    'transcript) y del que solo necesites la conclusión, o varias tareas largas e independientes en ' +
    'paralelo. Haz tú directamente lo corto (menos de ~8 llamadas a herramientas), el diseño, las ' +
    'decisiones, lo difícil y lo que necesite el contexto de la conversación. Si lanzas uno, no fijes ' +
    'el modelo (el enrutador elegirá el más barato adecuado), dale el contexto mínimo y las reglas de ' +
    'graphify y claude-mem, e indícale que no lea notas enteras. Salvo que una skill o Dani lo pida.',
} as const

const tierOf = (model: string): Tier | undefined =>
  (['opus', 'sonnet', 'haiku'] as const).find(t => model.toLowerCase().includes(t))

// Alias del padre según el contrato: si no aparece ninguno, se trata como opus.
const aliasOf = (model: string): string =>
  (['fable', 'opus', 'sonnet', 'haiku'] as const).find(t => model.toLowerCase().includes(t)) ?? 'opus'

const cero = (): Contadores => ({ haiku: 0, sonnet: 0, opus: 0, sinTocar: 0 })

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

const contadores = (v: unknown): Contadores => {
  const o = (v ?? {}) as Record<string, unknown>

  return { haiku: num(o.haiku), sonnet: num(o.sonnet), opus: num(o.opus), sinTocar: num(o.sinTocar) }
}

// Lee un JSON tolerando que no exista, esté vacío o esté roto.
const leerObjeto = (text: unknown): Record<string, unknown> => {
  if (typeof text !== 'string') return {}
  try {
    const raw = JSON.parse(text) as unknown

    return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const parseStats = (text: unknown): Stats => {
  const raw = leerObjeto(text)

  return { actualizado: num(raw.actualizado), total: contadores(raw.total) }
}

const parseSesion = (text: unknown, sesion: string): DeSesion => {
  const raw = leerObjeto(text)
  const decisiones = Array.isArray(raw.decisiones)
    ? (raw.decisiones as Decision[]).filter(d => d !== null && typeof d === 'object')
    : []

  return { sesion, actualizado: num(raw.actualizado), contadores: contadores(raw.contadores), decisiones }
}

// Id de sesión apto para un nombre de archivo (CONTRATO.md: lo que no sea letra, número, _ o - pasa a _).
const idArchivo = (sesion: string) => sesion.replace(/[^\w-]/g, '_') || 'sin-sesion'

// Al arrancar: borra los archivos de decisiones de sesiones con más de 7 días.
const limpiarViejos = async ($: EngineInterface, dir: string) => {
  const ahora = await $.clock.now()
  const lista = await $.fs.list(dir).catch(() => [])
  const viejos = lista
    .filter(f => f.kind === 'file' && f.name.startsWith(PREFIJO_SESION) && f.name.endsWith('.json'))
    .filter(f => f.mtimeMs > 0 && ahora - f.mtimeMs > DIAS_SESION * 24 * 60 * 60 * 1000)
    .map(f => `${dir}\\${f.name}`)
  if (viejos.length > 0) await $.process.run(['node', '-e', BORRAR, ...viejos], { timeoutMs: 10000 })
}

export const register: Register = on => {
  let isEnabled = true
  let isDelegating = true
  let sesion = ''
  let statsPath: string | undefined
  let sesionPath: string | undefined
  const counts = cero()
  let cola: Promise<unknown> = Promise.resolve()

  on('session.start', async ($, e, next) => {
    isEnabled = (await $.store.get(KEY_ON)) !== false
    isDelegating = (await $.store.get(KEY_DELEGAR)) !== false
    sesion = await $.session.id().catch(() => '')
    const home = await $.env.get('USERPROFILE').catch(() => undefined)
    const dir = home ? `${home}\\.claude\\mis-mods-datos` : undefined
    statsPath = dir ? `${dir}\\enrutador-stats.json` : undefined
    sesionPath = dir ? `${dir}\\${PREFIJO_SESION}${idArchivo(sesion)}.json` : undefined
    if (dir) await limpiarViejos($, dir).catch(() => undefined)
    await $.command.register({
      name: 'enrutador',
      description: 'Enrutador de modelos: on | off | estado | delegar on | delegar off',
    })

    return next(e)
  })

  // Sección fija del sistema: mismo texto siempre para no romper la caché.
  on('prompt.compose', async ($, e, next) => {
    const res = await next(e)
    if (!isDelegating || !e.tools.includes('Agent')) return res

    return { sections: [...res.sections, DELEGAR] }
  })

  on('command.run', { command: 'enrutador' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase().replace(/\s+/g, ' ')

    if (arg === 'on' || arg === 'off') {
      isEnabled = arg === 'on'
      await $.store.set(KEY_ON, isEnabled)
    }
    if (arg === 'delegar on' || arg === 'delegar off') {
      isDelegating = arg === 'delegar on'
      await $.store.set(KEY_DELEGAR, isDelegating)
    }

    let acumulado = ''
    if (statsPath !== undefined) {
      const t = parseStats(await $.fs.read(statsPath).catch(() => undefined)).total
      acumulado =
        `\nAcumulado entre sesiones: Haiku ${t.haiku}, Sonnet ${t.sonnet}, Opus ${t.opus}, sin tocar ${t.sinTocar}.`
    }

    return {
      text:
        `Enrutador ${isEnabled ? 'activado' : 'desactivado'} (/enrutador on | off). ` +
        `Empujar a delegar: ${isDelegating ? 'sí' : 'no'} (/enrutador delegar on | off).\n` +
        `Esta sesión: Haiku ${counts.haiku}, Sonnet ${counts.sonnet}, Opus ${counts.opus}, ` +
        `sin tocar ${counts.sinTocar}.` + acumulado,
    }
  })

  on('agent.spawn', async ($, e, next) => {
    if (!isEnabled) return next(e)

    const de = aliasOf(String(e.parentModel))

    // Guarda la decisión en memoria y en los archivos del panel (en cola, sin pisarse dentro de la sesión).
    // Entre sesiones: cada una escribe solo su enrutador-decisiones-<sesion>.json; el total compartido se
    // relee y se fusiona justo antes de escribirlo. $.fs no sabe renombrar, así que no hay escritura atómica
    // (temporal + renombrar): queda una ventana mínima en la que dos sesiones a la vez podrían perder +1.
    const anota = async (a: string, motivo: Motivo, res: unknown, contador: keyof Contadores) => {
      counts[contador] += 1
      if (statsPath === undefined || sesionPath === undefined) return
      const path = statsPath
      const propio = sesionPath
      const id = (res as { agentId?: unknown } | undefined)?.agentId
      const ts = await $.clock.now().catch(() => Date.now())
      const tarea = cola.then(async () => {
        const mia = parseSesion(await $.fs.read(propio).catch(() => undefined), sesion)
        mia.contadores[contador] += 1
        const d: Decision = { ts, sesion, descripcion: e.description.slice(0, 120), de, a, motivo }
        if (typeof id === 'string') d.agentId = id
        mia.decisiones = [...mia.decisiones, d].slice(-MAX_DECISIONES)
        mia.actualizado = ts
        await $.fs.write(propio, JSON.stringify(mia, null, 2))

        const stats = parseStats(await $.fs.read(path).catch(() => undefined))
        stats.total[contador] += 1
        stats.actualizado = ts
        await $.fs.write(path, JSON.stringify(stats, null, 2))
      }).catch(() => undefined)
      cola = tarea
      await tarea
    }

    // Respeta lo ya decidido: modelo explícito, forks, reanudaciones, workflows, teammates.
    const isFixed =
      e.model !== undefined || e.fork || e.resume !== undefined ||
      e.workflow !== undefined || e.isTeammate === true
    if (isFixed) {
      const res = await next(e)
      await anota(e.model ?? de, 'fijado', res, 'sinTocar')

      return res
    }

    let objetivo: Tier | undefined
    let motivo: Motivo = 'clasificador'
    const tipo = e.subagentType
    const esMinimoSonnet = REGLAS.minimoSonnet.includes(tipo)
    const esMecanico =
      REGLAS.mecanico.test(e.description) && !REGLAS.noMecanico.test(e.description)

    if (!esMinimoSonnet && (REGLAS.haikuTipos.includes(tipo) || esMecanico)) {
      objetivo = 'haiku'
      motivo = 'regla'
    } else {
      const asked = await $.model.complete({
        model: 'haiku',
        system: CLASSIFIER,
        prompt: `Tipo de agente: ${tipo}\nDescripción: ${e.description}\nTarea:\n${e.prompt.slice(0, 4000)}`,
        maxTokens: 5,
        timeoutMs: 8000,
      }).catch(() => undefined)
      // Ante la duda o error: no tocar.
      objetivo = asked?.isAnswered ? tierOf(asked.text) : undefined
      if (objetivo === 'haiku' && esMinimoSonnet) {
        objetivo = 'sonnet'
        motivo = 'regla'
      }
    }

    // Nunca sube por encima del padre.
    if (objetivo === undefined || (RANK[objetivo] ?? 2) >= (RANK[de] ?? 2)) {
      const res = await next(e)
      const tierPadre = tierOf(de)
      await anota(de, motivo, res, objetivo !== undefined && tierPadre ? tierPadre : 'sinTocar')

      return res
    }

    $.ui.status(`enrutador: «${e.description}» → ${objetivo}`)
    const res = await next({ ...e, model: objetivo })
    await anota(objetivo, motivo, res, objetivo)

    return res
  }).catch(($, e, next) => next(e))
}
