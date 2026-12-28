# Contrato de datos entre mods (2026-11-02)

Los mods no comparten memoria: se pasan datos con archivos JSON pequeños en
`C:\Users\usuario\.claude\mis-mods-datos\` (carpeta fuera de los mods, se crea si no existe).
Se leen y escriben con `$.fs` (rutas absolutas; la carpeta home sale de `$.env.get('USERPROFILE')`).
Quien lee tolera que no exista, esté vacío o tenga JSON roto (lo ignora y sigue).

**Concurrencia (revisado 2026-11-02).** Varias sesiones de Claude pueden estar abiertas a la vez, así que
cada sesión escribe **solo sus propios archivos** (`…-<sesion>.json`); nadie reescribe el archivo de otra.
`<sesion>` es `await $.session.id()` con todo lo que no sea letra, número, `_` o `-` cambiado por `_`
(vacío → `sin-sesion`). El único archivo compartido es `enrutador-stats.json` (solo totales), que se
relee, se fusiona y se escribe justo después.

**Limitación:** `$.fs` solo tiene `read`, `write`, `list`, `exists` y `stat` (no `rename` ni borrar), así que
no se puede escribir a un temporal y renombrar. Se escribe el archivo entero de una vez; quien lee tolera un
JSON a medias. En `enrutador-stats.json` queda una ventana mínima en la que dos sesiones que escriban en el
mismo instante podrían perder un +1 del total (los archivos por sesión no se ven afectados).

**Limpieza:** al arrancar, guardian borra los `guardian-alertas-*.json` y enrutador los
`enrutador-decisiones-*.json` con más de 7 días (por `mtimeMs` de `$.fs.list`; se borran con
`node -e` vía `$.process.run`, porque `$.fs` no sabe borrar). Los archivos antiguos compartidos
(`guardian-alertas.json`) ya no se leen ni se escriben.

## guardian-alertas-<sesion>.json (lo escribe `guardian`, lo lee `panel-agentes`)

Array con las 30 alertas más recientes de esa sesión (las nuevas al final):

```ts
type GuardianAlerta = {
  ts: number                 // ms, de $.clock.now()
  sesion: string             // id sin cambiar (el panel además filtra por él)
  nivel: 'bloqueo' | 'pregunta' | 'tapado' | 'aviso'
  // bloqueo = se impidió; pregunta = se pidió confirmación; tapado = se ocultó una clave en una salida;
  // aviso = uso del plan alto u otros avisos informativos
  titulo: string             // corto: "Clave bloqueada", "Borrado masivo"
  detalle: string            // qué se intentó, ya sin claves (máx. 120 caracteres)
  explicacion: string        // frase sencilla para Dani: qué pasa o qué pasaría si acepta
}
```

## enrutador-decisiones-<sesion>.json (lo escribe `enrutador-modelos`, lo lee `panel-agentes`)

```ts
type EnrutadorSesion = {
  sesion: string
  actualizado: number        // ms
  contadores: { haiku: number; sonnet: number; opus: number; sinTocar: number }   // de esta sesión
  decisiones: Array<{        // las 30 últimas de esta sesión
    ts: number; sesion: string; agentId?: string
    descripcion: string; de: string; a: string   // modelo del padre -> modelo elegido
    motivo: 'regla' | 'clasificador' | 'fijado'
  }>
}
```

## enrutador-stats.json (compartido: lo escribe `enrutador-modelos`, lo lee `panel-agentes`)

Solo los totales acumulados entre sesiones. Se actualiza con releer → sumar → escribir, justo antes de
escribir:

```ts
type EnrutadorStats = {
  actualizado: number        // ms
  total: { haiku: number; sonnet: number; opus: number; sinTocar: number }
}
```

## Modelos y precios (USD por millón de tokens, 2026-10)

| alias | entrada | salida | color en el panel |
|---|---|---|---|
| haiku (Haiku 5.5) | 0.10 | 0.50 | green |
| sonnet (Sonnet 5.5) | 2 | 10 | blue |
| opus (Opus 5.5) | 4 | 20 | magenta |
| fable (Fable 5.1) | 10 | 50 | yellow |

Lectura de caché = 0,1 × entrada; escritura de caché = 1,25 × entrada. El alias se detecta
buscando `haiku|sonnet|opus|fable` dentro del id del modelo; si no aparece, se trata como opus.
