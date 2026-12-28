import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Phase, Run } from '../types'

// Dos agentes que se pasan el trabajo solos:
// planificador (Opus) → apruebas el plan → constructor (Sonnet) → planificador revisa
// → correcciones al constructor, hasta APROBADO o MAX_ROUNDS.

const PANE = 'plan-construye'
const TITLE = 'Plan → Construcción'
const MAX_ROUNDS = 3
const PLANNER_MODEL = 'opus'
const BUILDER_MODEL = 'sonnet'

const IDLE: Run = { task: '', phase: 'idle', plan: '', round: 0, report: '', review: '', log: [] }
const run = atom({ plugin: 'plan-construye', key: 'run' } as const, IDLE)

const ACTIVE: Phase[] = ['planning', 'building', 'reviewing']

const plannerPrompt = (task: string, feedback: string) => `Eres el PLANIFICADOR de un equipo de dos agentes. No escribas código ni modifiques archivos.
Investiga el proyecto del directorio actual lo justo y devuelve, en español, un plan que otro agente (el CONSTRUCTOR) pueda seguir sin preguntar:

## Objetivo
## Archivos a crear o modificar
## Pasos (numerados, concretos)
## Criterios de aceptación (verificables, con los comandos de prueba a ejecutar)
## Reparto de modelos (tabla: Paso | Modelo | Dónde | Por qué)
Modelo: haiku = leer, buscar o ejecutar pruebas; sonnet = implementar lo ya decidido y tests; opus = diseño, seguridad o depuración difícil. Dónde: «aquí» (misma sesión, lo normal), «subagente» solo si es mecánico y lee mucho, «sesión aparte» solo si tiene rama o PR propios. Termina diciendo si todo va en una sesión o en varias.

Tarea: ${task}${feedback ? `\n\nCorrecciones del usuario a tu plan anterior:\n${feedback}` : ''}`

const builderPrompt = (task: string, plan: string, fixes: string) => `Eres el CONSTRUCTOR de un equipo de dos agentes. El PLANIFICADOR ha preparado el plan de abajo.
${fixes ? `Ya lo implementaste y el planificador pide estas CORRECCIONES; aplícalas:\n${fixes}\n\n` : 'Impleméntalo exactamente.'}
Ejecuta las pruebas de los criterios de aceptación. Al terminar, informa en español:
1. Archivos cambiados y qué cambió.
2. Resultado de las pruebas, copiado tal cual (no inventes resultados).
3. Cualquier desviación del plan y por qué.

Tarea original: ${task}

PLAN:
${plan}`

const reviewerPrompt = (task: string, plan: string, report: string) => `Eres el PLANIFICADOR y ahora revisas lo que construyó el CONSTRUCTOR. No modifiques archivos.
Comprueba en los propios archivos (no te fíes solo del informe) que se cumple el plan y sus criterios de aceptación.
La PRIMERA línea de tu respuesta debe ser exactamente "VEREDICTO: APROBADO" o "VEREDICTO: CORREGIR".
Si es CORREGIR, sigue con una lista numerada de correcciones concretas (archivo y qué cambiar).

Tarea: ${task}

PLAN:
${plan}

INFORME DEL CONSTRUCTOR:
${report}`

let currentAgent: string | undefined
const waiters = new Map<string, (answer: string) => void>()
const early = new Map<string, string>()

const set = ($: EngineInterface, fn: (r: Run) => Run) => update($, run, fn)
const note = ($: EngineInterface, line: string) => set($, r => ({ ...r, log: [...r.log, line].slice(-30) }))
const isLive = async ($: EngineInterface) => ACTIVE.includes((await read($, run)).phase)

const answerOf = (agentId: string) =>
  new Promise<string>(resolve => {
    const ready = early.get(agentId)
    if (ready !== undefined) {
      early.delete(agentId)
      resolve(ready)
    } else {
      waiters.set(agentId, resolve)
    }
  })

const RETRY_MS = 2000
const AUTO_MODE_DENY = /auto mode|classifier/i
const AUTO_MODE_MSG = 'el modo de permisos Auto bloquea los agentes que lanza este mod. Cambia esta sesión a «Aceptar ediciones» (selector de permisos) y repite /planificar.'

// Lanza un subagente y espera su respuesta final.
const ask = async ($: EngineInterface, who: string, spec: {
  prompt: string; model: string; subagentType: string; description: string
}) => {
  let spawned = await $.agent.spawn(spec)
  // En modo Auto el clasificador puede no dar veredicto la primera vez: espera y reintenta igual.
  if (spawned.deny !== undefined) {
    await $.clock.sleep(RETRY_MS)
    spawned = await $.agent.spawn(spec)
  }
  if (spawned.deny !== undefined && spec.subagentType !== 'general-purpose') {
    spawned = await $.agent.spawn({ ...spec, subagentType: 'general-purpose' })
  }
  if (spawned.deny !== undefined && AUTO_MODE_DENY.test(spawned.deny)) {
    await note($, `${who}: denegado por el modo Auto también tras reintentar`)
    throw new Error(AUTO_MODE_MSG)
  }
  if (spawned.deny !== undefined || spawned.agentId === undefined) {
    throw new Error(`${who}: ${spawned.deny ?? 'no arrancó'}`)
  }
  currentAgent = spawned.agentId
  await note($, `${who} arrancó (${spawned.model})`)
  const answer = await answerOf(spawned.agentId)
  currentAgent = undefined

  return answer
}

const finish = async ($: EngineInterface, phase: Phase, summary: string) => {
  await set($, r => ({ ...r, phase }))
  await note($, summary)
  $.ui.toast(`Plan → Construcción: ${summary}`)
  void $.ui.notify(summary, { title: 'Plan → Construcción' }).catch(() => undefined)
  const r = await read($, run)
  // Deja constancia en la conversación para que Claude sepa qué se hizo.
  void $.session.append({
    message: {
      type: 'user',
      content: [{
        type: 'text',
        text: `[plan-construye] ${summary}\nTarea: ${r.task}\nRondas: ${r.round}\n\nPLAN:\n${r.plan}\n\nÚLTIMO INFORME DEL CONSTRUCTOR:\n${r.report}\n\nÚLTIMA REVISIÓN:\n${r.review}`,
      }],
    },
  }).catch(() => undefined)
}

const fail = async ($: EngineInterface, err: unknown) => {
  if (!(await isLive($))) return
  await finish($, 'failed', `falló: ${err instanceof Error ? err.message : String(err)}`)
}

const makePlan = async ($: EngineInterface, feedback: string) => {
  const { task } = await read($, run)
  await set($, r => ({ ...r, phase: 'planning', plan: '' }))
  const plan = await ask($, 'Planificador', {
    prompt: plannerPrompt(task, feedback),
    model: PLANNER_MODEL,
    subagentType: 'Plan',
    description: 'Planificar',
  })
  if (!(await isLive($))) return
  await set($, r => ({ ...r, phase: 'awaiting-approval', plan }))
  await note($, 'Plan listo: apruébalo en el panel o corrígelo con /plan-corregir')
  $.ui.toast('Plan listo para revisar')
  await $.ui.open({ id: PANE, title: TITLE })
}

const buildLoop = async ($: EngineInterface) => {
  let fixes = ''
  for (let round = 1; round <= MAX_ROUNDS; round += 1) {
    const { task, plan } = await read($, run)
    await set($, r => ({ ...r, phase: 'building', round }))
    const report = await ask($, `Constructor (ronda ${round})`, {
      prompt: builderPrompt(task, plan, fixes),
      model: BUILDER_MODEL,
      subagentType: 'general-purpose',
      description: `Construir (ronda ${round})`,
    })
    if (!(await isLive($))) return
    await set($, r => ({ ...r, phase: 'reviewing', report }))
    const review = await ask($, `Revisor (ronda ${round})`, {
      prompt: reviewerPrompt(task, plan, report),
      model: PLANNER_MODEL,
      subagentType: 'Plan',
      description: `Revisar (ronda ${round})`,
    })
    if (!(await isLive($))) return
    await set($, r => ({ ...r, review }))
    if (/VEREDICTO:\s*APROBADO/i.test(review)) {
      await finish($, 'done', `terminado y aprobado en ${round} ronda(s)`)

      return
    }
    fixes = review
    await note($, `Ronda ${round}: el revisor pide correcciones`)
  }
  await finish($, 'failed', `sin aprobar tras ${MAX_ROUNDS} rondas; revisa el panel`)
}

const approve = async ($: EngineInterface) => {
  if ((await read($, run)).phase !== 'awaiting-approval') return
  await set($, r => ({ ...r, phase: 'building' }))
  await note($, 'Plan aprobado')
  $.clock.after(0, () => void buildLoop($).catch(err => fail($, err)))
}

const cancel = async ($: EngineInterface) => {
  const stopping = currentAgent
  await set($, r => ({ ...r, phase: 'cancelled' }))
  await note($, 'Cancelado')
  if (stopping) {
    waiters.get(stopping)?.('')
    waiters.delete(stopping)
    void $.tool.call({ tool: 'TaskStop', task_id: stopping }).catch(() => undefined)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // Una recarga del mod corta la orquestación: lo dejamos dicho.
    if (await isLive($)) {
      await set($, r => ({ ...r, phase: 'failed', log: [...r.log, 'Interrumpido al recargar el mod'] }))
    }
    await $.command.register({ name: 'planificar', description: 'Planificador (Opus) + constructor (Sonnet): /planificar <tarea>' })
    await $.command.register({ name: 'plan-corregir', description: 'Pide al planificador rehacer el plan: /plan-corregir <comentarios>' })
    await $.command.register({ name: 'plan-cancelar', description: 'Cancela el ciclo plan → construcción en curso' })

    return next(e)
  })

  on('command.run', { command: 'planificar' }, async ($, e) => {
    const task = e.args.trim()
    if (!task) {
      await $.ui.open({ id: PANE, title: TITLE })

      return { text: 'Uso: /planificar <tarea>. Panel abierto.' }
    }
    if (await isLive($)) {
      return { text: 'Ya hay un ciclo en marcha. Usa /plan-cancelar primero.' }
    }
    await update($, run, () => ({ ...IDLE, task }))
    await $.ui.open({ id: PANE, title: TITLE })
    $.clock.after(0, () => void makePlan($, '').catch(err => fail($, err)))

    return { text: `Planificando con ${PLANNER_MODEL}: «${task}». Te aviso cuando el plan esté listo.` }
  })

  on('command.run', { command: 'plan-corregir' }, async ($, e) => {
    const { phase } = await read($, run)
    if (phase !== 'awaiting-approval') {
      return { text: 'Solo puedes corregir un plan que espera aprobación.' }
    }
    const feedback = e.args.trim()
    $.clock.after(0, () => void makePlan($, feedback).catch(err => fail($, err)))

    return { text: 'El planificador rehace el plan con tus comentarios.' }
  })

  on('command.run', { command: 'plan-cancelar' }, async $ => {
    await cancel($)

    return { text: 'Ciclo cancelado.' }
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId !== undefined) {
      const text = e.reason === 'answer' ? e.answer : `(el agente terminó con ${e.reason}) ${e.answer}`
      const resolve = waiters.get(e.agentId)
      if (resolve) {
        waiters.delete(e.agentId)
        resolve(text)
      } else {
        early.set(e.agentId, text)
      }
    }

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const r = await read($, run)
    const LABEL: Record<Phase, string> = {
      idle: 'Sin tarea. Escribe /planificar <tarea>',
      planning: `Planificando (${PLANNER_MODEL})…`,
      'awaiting-approval': 'Plan listo: esperando tu aprobación',
      building: `Construyendo (${BUILDER_MODEL}), ronda ${r.round}/${MAX_ROUNDS}…`,
      reviewing: `Revisando (${PLANNER_MODEL}), ronda ${r.round}/${MAX_ROUNDS}…`,
      done: `Terminado y aprobado (${r.round} ronda/s)`,
      failed: 'Detenido sin aprobar',
      cancelled: 'Cancelado',
    }
    const shown = r.phase === 'awaiting-approval' || r.phase === 'planning' ? r.plan : (r.review || r.plan)

    return (
      <Box flexDirection="column">
        {r.task !== '' && <Text bold>Tarea: {r.task}</Text>}
        <Text color={r.phase === 'done' ? 'green' : r.phase === 'failed' ? 'red' : undefined}>{LABEL[r.phase]}</Text>
        {r.phase === 'awaiting-approval' && (
          <Box>
            <Button key="aprobar" label="Aprobar y construir" hotkey="a" variant="primary"
              onPress={() => approve($)} />
            <Text> </Text>
            <Button key="cancelar" label="Descartar" hotkey="d" onPress={() => cancel($)} />
          </Box>
        )}
        {ACTIVE.includes(r.phase) && (
          <Button key="parar" label="Cancelar" hotkey="c" onPress={() => cancel($)} />
        )}
        {r.log.slice(-6).map((line, i) => <Text key={`log-${i}`} dimColor>· {line}</Text>)}
        {shown !== '' && (
          <Box flexDirection="column" marginTop={1}>
            <Text bold>{shown === r.review ? 'Última revisión' : 'Plan'}</Text>
            <Text>{shown}</Text>
          </Box>
        )}
      </Box>
    )
  })
}
