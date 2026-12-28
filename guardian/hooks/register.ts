import type { EngineInterface, Register, SessionRateLimit, ToolCallResult } from 'claude-code'

// Guardián: bloquea claves y archivos de secretos, tapa claves en las salidas,
// pide confirmación en comandos peligrosos (también por Telegram) y pasa el uso del plan al script de avisos.
// Cada aviso lleva una explicación sencilla (lo pidió Dani).

type Nivel = 'bloqueo' | 'pregunta' | 'tapado' | 'aviso'

type Alerta = {
  ts: number
  sesion: string
  nivel: Nivel
  titulo: string
  detalle: string
  explicacion: string
}

type Regla = {
  id: string
  nivel: Nivel
  titulo: string
  patron?: RegExp // solo las reglas de "pregunta" se buscan en el comando
  explicacion: string // plantilla: {destino}, {tipo}, {tapada}
  exento?: (trozo: string) => boolean
}

type Aviso = { regla: Regla; detalle: string; vars: Record<string, string> }

const MAX_ALERTAS = 30
const MAX_DETALLE = 120
const TOAST_MS = 10000
const K_ACTIVO = 'activo'
const K_EXCEPCIONES = 'excepciones'
const ICONO: Record<Nivel, string> = { bloqueo: '⛔', pregunta: '⚠', tapado: '🔒', aviso: '📊' }
const SHELLS = ['Bash', 'PowerShell']
const PREFIJO_ALERTAS = 'guardian-alertas-'
const DIAS_SESION = 7
// Scripts compartidos de Telegram (en ~/.claude/scripts, fuera del mod).
const PERMISO = 'telegram-permiso.mjs'
const LIMITES = 'telegram-limites.mjs'
// $.process.run admite 10 minutos como máximo; el script de permiso espera hasta 10 minutos.
// (El tiempo de las llamadas a $ no cuenta en los 10 s de presupuesto del hook.)
const ESPERA_PERMISO_MS = 600000
const ESPERA_LIMITES_MS = 15000
const RECHAZO_TELEGRAM = 'Dani lo ha rechazado desde Telegram.'
// Borra los archivos que se le pasan (node siempre está; $.fs no sabe borrar). Ignora los que ya no existan.
const BORRAR = 'for (const f of process.argv.slice(1)) { try { require("fs").unlinkSync(f) } catch {} }'

// --- Claves: patrones (el orden importa: Anthropic antes que OpenAI) ---

type PatronClave = { tipo: string; re: RegExp; minLen?: number }

const CLAVES: PatronClave[] = [
  { tipo: 'Anthropic', re: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { tipo: 'OpenAI', re: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/g },
  { tipo: 'GitHub', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/g },
  { tipo: 'bot de Telegram', re: /\b\d{8,10}:AA[\w-]{30,}/g },
  { tipo: 'Google', re: /\bAIza[\w-]{35}/g },
  { tipo: 'AWS', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { tipo: 'Slack', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { tipo: 'Stripe', re: /\b[sr]k_live_[A-Za-z0-9]{20,}/g },
  {
    tipo: 'clave privada',
    re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:\s|\\[nr])+[A-Za-z0-9+/=]{40,}(?:[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----)?/g,
  },
  // JWT: tres segmentos base64url separados por puntos; el primero siempre empieza por eyJ ({").
  { tipo: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, minLen: 40 },
]

// Solo ejemplos evidentes: xxx…, your-api-key, ejemplo/example, o todo el cuerpo con el mismo carácter.
// (<…> no llega aquí: los patrones no admiten < ni >, así que "sk-ant-<tu-clave>" ni siquiera coincide.)
const PREFIJO = /^(?:sk-ant-(?:[a-z]+\d+-)?|sk-(?:proj-|svcacct-|admin-)?|gh[pousr]_|github_pat_|\d{8,10}:AA|AIza|AKIA|ASIA|xox[baprs]-|[sr]k_live_|eyJ|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:\s|\\[nr])*)/i
const EJEMPLO = /^[x*.]{3,}|x{6,}|\.{3}|…|your[-_]?(?:api[-_]?)?(?:key|token|secret)|tu[-_]?clave|example|ejemplo|placeholder|redacted|changeme/i
const ARCHIVO_EJEMPLO = /\.(?:example|sample|template|dist)$/i

// Todos los formatos tienen un prefijo conocido: no se les aplica ningún filtro genérico de letras y dígitos.
const esReal = (p: PatronClave, v: string) => {
  if (p.minLen !== undefined && v.length < p.minLen) return false
  const cuerpo = v.replace(PREFIJO, '')

  return !EJEMPLO.test(cuerpo) && !/^(.)\1*$/.test(cuerpo)
}

const buscarClaves = (texto: string) => {
  const halladas: { tipo: string; valor: string }[] = []
  for (const p of CLAVES) {
    for (const m of texto.matchAll(p.re)) {
      if (esReal(p, m[0])) halladas.push({ tipo: p.tipo, valor: m[0] })
    }
  }

  return halladas
}

const taparUna = (v: string) => `${v.slice(0, 6)}…****`

const tapar = (texto: string) =>
  CLAVES.reduce((t, p) => t.replace(p.re, v => (esReal(p, v) ? taparUna(v) : v)), texto)

// Tapa claves en cualquier valor JSON, sin cambiar su forma (para que valide contra el esquema).
const taparProfundo = (v: unknown): unknown => {
  if (typeof v === 'string') return tapar(v)
  if (Array.isArray(v)) return v.map(taparProfundo)
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, taparProfundo(x)]))
  }

  return v
}

// --- Archivos de secretos ---

const SECRETO =
  /(?:^|[\s"'=\\/:(@])(?:\.env(?:\.(?!example\b|sample\b|template\b|dist\b|defaults?\b)[\w-]+)*|auth\.json|\.credentials\.json|credentials[\w.-]*\.json|id_(?:rsa|ed25519|ecdsa|dsa)|[\w.-]*\.pem|[\w.-]+\.key)(?=$|[\s"'|;&)>,*])/i
// Filtros que dejan solo los nombres: sed 's/=.*//', cut -d= -f1, awk -F= '{print $1}'.
const FILTRO = String.raw`(?:sed\s+(?:-[Er]\s+)?(['"])s([/|#])=\.\*\2\2g?\1|cut\s+-d\s*(['"]?)=\3\s+-f\s*1|awk\s+-F\s*(['"]?)=\4\s+(['"])\{\s*print\s+\$1;?\s*\}\5)`
const RUTA = String.raw`[^\s|;&<>()$` + '`' + ']+'
// El filtro con el archivo como único argumento: sed 's/=.*//' .env
const FILTRA_ARCHIVO = new RegExp(String.raw`^\s*${FILTRO}\s+${RUTA}\s*$`, 'i')
// PowerShell en un solo trozo: (Get-Content .env) -replace '=.*'
const FILTRA_PS = new RegExp(
  String.raw`^\s*\(\s*(?:Get-Content|gc|cat|type)\s+(?:-Path\s+)?${RUTA}\s*\)\s*-replace\s*(['"])=\.\*\1(?:\s*,\s*(['"])\2)?\s*$`, 'i')
// Lectura simple que va por tubería directa a un filtro: cat .env | sed 's/=.*//'
const LECTOR_SIMPLE = new RegExp(String.raw`^\s*(?:cat|type|Get-Content|gc)\s+(?:-Path\s+)?${RUTA}\s*$`, 'i')
const FILTRA_TUBERIA = new RegExp(
  String.raw`^\s*(?:${FILTRO}|(?:ForEach-Object|foreach|%)\s*\{\s*\$_\s+-replace\s*(['"])=\.\*\6(?:\s*,\s*(['"])\7)?\s*\})\s*$`, 'i')
// Programas que solo escriben texto o miran si el archivo existe. git add/commit/push los revisa revisarGit.
const TEXTO = /^(?:echo|printf|write-host|write-output|ls|dir|get-childitem|gci|test-path|test|\[|\[\[)$/
const GIT_TEXTO = /^(?:add|commit|push|rm|check-ignore|status)$/
// Lo que va delante del programa de verdad: sudo, env, nohup, el & de PowerShell…
const ANTES_DEL_PROGRAMA = /^(?:sudo|doas|env|nohup|time|command|exec|nice|&)$/
// Intérpretes y la opción que lleva el código en línea (en PowerShell y cmd, el código es todo lo que sigue).
const INTERPRETES = new Map<string, RegExp>([
  ['python', /^-c$/], ['py', /^-c$/], ['node', /^(?:-e|--eval|-p|--print)$/], ['bun', /^(?:-e|--eval|-p|--print)$/],
  ['deno', /^eval$/], ['ruby', /^-e$/], ['perl', /^-[eE]$/], ['php', /^-r$/],
  ['bash', /^-c$/], ['sh', /^-c$/], ['zsh', /^-c$/], ['dash', /^-c$/],
  ['powershell', /^-(?:c|command)$/i], ['pwsh', /^-(?:c|command)$/i], ['cmd', /^\/[ck]$/i],
])
const SHELL_INT = /^(?:bash|sh|zsh|dash|powershell|pwsh|cmd)$/
const CODIGO_HASTA_EL_FINAL = /^(?:powershell|pwsh|cmd)$/
// Con un archivo de script, lo que llega por stdin ya no es código sino datos.
const SCRIPT = /\.(?:py|js|mjs|cjs|ts|rb|pl|php|ps1|sh|bat|cmd)$/i
// Ejecutan lo que les llega por la tubería: echo .env | xargs cat
const EJECUTOR = /^(?:xargs|iex|invoke-expression)$/
// Llamadas que abren o leen un archivo dentro del código de un intérprete.
const LECTURA_CODIGO = /\b(?:open|fopen|file|readFileSync|readFile|createReadStream|readTextFile(?:Sync)?|readlines|read_text|read_bytes|ReadAllText|ReadAllLines|ReadAllBytes|ReadLines|file_get_contents|readfile|dotenv_values|load_dotenv|File\.read|File\.readlines|IO\.read|slurp)\s*\(/g
const LEE_ALGO = /\b(?:open|fopen|read\w*|Read\w*|file_get_contents|createReadStream|dotenv_values|load_dotenv|slurp)\b/
const EJECUTA_CODIGO = /\b(?:system|popen|subprocess|exec\w*|spawn\w*|shell_exec|passthru|proc_open|Command)\b/
// Una cadena que es solo una ruta, sin espacios: '.env', "~/.claude/auth.json".
const LITERAL = /(['"])([^'"\s]+)\1/g
const HEREDOC = /^<<(-?)\s*(\\?)(['"]?)([\w.-]+)\3/

type Cuerpo = { texto: string; expande: boolean }
type Tubo = { texto: string; cuerpos: Cuerpo[] }
type Palabra = { valor: string; op: boolean }

const nombreSecreto = (texto: string) => {
  const m = SECRETO.exec(texto)

  return m ? m[0].replace(/^[\s"'=\\/:(@]/, '').split(/[\\/]/).pop() ?? m[0] : undefined
}

// Dónde se cierra lo que se abrió justo antes de `desde` (paréntesis o llaves anidados); si no se cierra, el final.
const cierre = (t: string, desde: number, abre = '(', cierra = ')') => {
  let nivel = 1
  for (let j = desde; j < t.length; j++) {
    if (t[j] === abre) nivel++
    else if (t[j] === cierra && --nivel === 0) return j
  }

  return t.length
}

// Parte el comando en órdenes (&&, ||, ;, saltos de línea) y tuberías, respetando las comillas y quitando
// los comentarios. El texto de los heredocs (<<EOF … EOF) y de las here-strings de PowerShell (@' … '@)
// va aparte, unido al trozo que lo abre.
const trocear = (cmd: string): Tubo[][] => {
  const t = cmd.replace(/\r\n/g, '\n')
  const ordenes: Tubo[][] = []
  let tubos: Tubo[] = []
  let actual: Tubo = { texto: '', cuerpos: [] }
  let pendientes: { fin: string; tabs: boolean; expande: boolean; tubo: Tubo }[] = []
  let comilla: string | undefined
  const cerrarTubo = () => {
    tubos.push(actual)
    actual = { texto: '', cuerpos: [] }
  }
  const cerrarOrden = () => {
    cerrarTubo()
    ordenes.push(tubos)
    tubos = []
  }
  // Lee líneas desde `desde` hasta la que cumpla `esFin`; devuelve el texto y dónde sigue el comando.
  const leerHasta = (desde: number, esFin: (linea: string) => boolean) => {
    const lineas: string[] = []
    let j = desde
    while (j < t.length) {
      const k = t.indexOf('\n', j)
      const fin = k === -1 ? t.length : k
      const linea = t.slice(j, fin)
      j = fin + 1
      if (esFin(linea)) break
      lineas.push(linea)
    }

    return { texto: lineas.join('\n'), sigue: j }
  }

  let i = 0
  while (i < t.length) {
    const c = t[i] as string
    if (comilla) {
      actual.texto += c
      if (c === '\\' && comilla === '"' && i + 1 < t.length) {
        actual.texto += t[i + 1]
        i += 2
        continue
      }
      if (c === comilla) comilla = undefined
      i++
      continue
    }
    // Here-string de PowerShell: @' o @" al final de la línea, hasta '@ o "@ al principio de otra.
    if (c === '@' && /^['"]\n/.test(t.slice(i + 1, i + 3))) {
      const q = t[i + 1] as string
      const fin = t.indexOf(`\n${q}@`, i + 2)
      actual.cuerpos.push({ texto: t.slice(i + 3, fin === -1 ? t.length : fin), expande: q === '"' })
      actual.texto += '""'
      i = fin === -1 ? t.length : fin + 3
      continue
    }
    if (c === "'" || c === '"') {
      comilla = c
      actual.texto += c
      i++
      continue
    }
    // Comentario: un # al empezar una palabra, hasta el final de la línea.
    if (c === '#' && /(?:^|\s)$/.test(actual.texto)) {
      const k = t.indexOf('\n', i)
      i = k === -1 ? t.length : k
      continue
    }
    if (c === '\n') {
      let sigue = i + 1
      for (const p of pendientes) {
        const r = leerHasta(sigue, l => (p.tabs ? l.replace(/^\t+/, '') : l).trimEnd() === p.fin)
        p.tubo.cuerpos.push({ texto: r.texto, expande: p.expande })
        sigue = r.sigue
      }
      pendientes = []
      cerrarOrden()
      i = sigue
      continue
    }
    if (t.startsWith('&&', i) || t.startsWith('||', i)) {
      cerrarOrden()
      i += 2
      continue
    }
    if (c === ';' || c === '|') {
      if (c === ';') cerrarOrden()
      else cerrarTubo()
      i++
      continue
    }
    const h = c === '<' && !t.startsWith('<<<', i) ? HEREDOC.exec(t.slice(i)) : null
    if (h) {
      pendientes.push({ fin: h[4] as string, tabs: h[1] === '-', expande: !h[2] && !h[3], tubo: actual })
      actual.texto += `<< ${h[4]}`
      i += h[0].length
      continue
    }
    actual.texto += c
    i++
  }
  cerrarOrden()

  return ordenes
}

// Lo que el shell ejecuta dentro de un trozo: $( ), ` `, <( ) y, en PowerShell, ( ), @( ) y { }. Devuelve
// esas órdenes y el trozo con cada una cambiada por _. Lo que va entre comillas simples es solo texto.
const subcomandos = (texto: string) => {
  const subs: string[] = []
  let resto = ''
  let comilla: string | undefined
  let i = 0
  while (i < texto.length) {
    const c = texto[i] as string
    if (comilla === "'" || (c === "'" && !comilla)) {
      if (c === "'") comilla = comilla ? undefined : "'"
      resto += c
      i++
      continue
    }
    if (c === '\\' && comilla === '"') {
      resto += texto.slice(i, i + 2)
      i += 2
      continue
    }
    if (c === '"') {
      comilla = comilla ? undefined : '"'
      resto += c
      i++
      continue
    }
    const dos = texto.slice(i, i + 2)
    const abre = /^[$<>]\($/.test(dos) || (!comilla && dos === '@(') ? 2 : !comilla && c === '(' ? 1 : 0
    const llave = !comilla && c === '{' && texto[i - 1] !== '$'
    if (abre || llave) {
      const desde = i + (abre || 1)
      const fin = llave ? cierre(texto, desde, '{', '}') : cierre(texto, desde)
      subs.push(texto.slice(desde, fin))
      resto += '_'
      i = fin + 1
      continue
    }
    const fin = c === '`' ? texto.indexOf('`', i + 1) : -1
    if (fin > i) {
      subs.push(texto.slice(i + 1, fin))
      resto += '_'
      i = fin + 1
      continue
    }
    resto += c
    i++
  }

  return { subs, resto }
}

// En el texto de un heredoc sin comillas el shell solo ejecuta $( ) y ` `.
const ejecutadosEnTexto = (texto: string) => {
  const subs: string[] = []
  for (let i = texto.indexOf('$('); i !== -1; i = texto.indexOf('$(', i + 2)) subs.push(texto.slice(i + 2, cierre(texto, i + 2)))
  for (const m of texto.matchAll(/`([^`]*)`/g)) subs.push(m[1] ?? '')

  return subs
}

// Las palabras de un trozo, sin comillas. Las redirecciones (<, >, 2>&1, <<) van como palabras aparte (op).
const palabras = (texto: string): Palabra[] => {
  const lista: Palabra[] = []
  let valor = ''
  let hay = false
  let comilla: string | undefined
  const cerrar = () => {
    if (hay) lista.push({ valor, op: false })
    valor = ''
    hay = false
  }
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i] as string
    if (comilla) {
      if (c === comilla) comilla = undefined
      else valor += c
      continue
    }
    if (c === "'" || c === '"') {
      comilla = c
      hay = true
      continue
    }
    if (/\s/.test(c)) {
      cerrar()
      continue
    }
    if (c === '<' || c === '>') {
      // 2> o &> o *>: el número va con la redirección.
      const fd = /^(?:\d+|[&*])$/.test(valor) ? valor : ''
      if (fd) {
        valor = ''
        hay = false
      } else cerrar()
      const op = (/^[<>]+&?(?:\d+|-)?/.exec(texto.slice(i)) as RegExpExecArray)[0]
      lista.push({ valor: fd + op, op: true })
      i += op.length - 1
      continue
    }
    valor += c
    hay = true
  }
  cerrar()

  return lista
}

// Quita las redirecciones y su destino: escribir en .env (> .env) no es leerlo; < .env se mira aparte.
const sinRedirecciones = (ps: Palabra[]) => {
  const lista: Palabra[] = []
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i] as Palabra
    if (!p.op) lista.push(p)
    else if (!/&(?:\d+|-)$/.test(p.valor)) i++
  }

  return lista
}

// Redirección de entrada: wc -l < .env
const entrada = (ps: Palabra[]) => {
  for (const [i, p] of ps.entries()) {
    if (!p.op || !/^\d*<$/.test(p.valor)) continue
    const n = nombreSecreto(` ${ps[i + 1]?.valor ?? ''}`)
    if (n) return n
  }

  return undefined
}

// Dónde empieza el programa de verdad: salta VAR=x, sudo, env, nohup, el & de PowerShell y sus opciones.
const inicio = (ps: Palabra[]) => {
  let prefijo = false
  let k = 0
  for (; k < ps.length; k++) {
    const v = (ps[k] as Palabra).valor
    if (/^\w+=/.test(v)) continue
    if (ANTES_DEL_PROGRAMA.test(v.toLowerCase())) {
      prefijo = true
      continue
    }
    if (!(prefijo && v.startsWith('-'))) break
  }

  return k
}

// El nombre del programa, sin carpeta ni .exe: /usr/bin/python3.12 → python
const verboDe = (p: Palabra | undefined) =>
  (p?.valor.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '').replace(/^python[\d.]*$/, 'python')

const verboTubo = (tubo: Tubo) => {
  const ps = sinRedirecciones(palabras(subcomandos(tubo.texto).resto))

  return verboDe(ps[inicio(ps)])
}

// El intérprete que ejecuta como código lo que le llega por stdin (python -, bash, node sin script…).
const lectorStdin = (tubo: Tubo) => {
  const ps = sinRedirecciones(palabras(subcomandos(tubo.texto).resto))
  const k = inicio(ps)
  const v = verboDe(ps[k])
  const opcion = INTERPRETES.get(v)
  if (!opcion) return undefined

  return ps.slice(k + 1).some(p => opcion.test(p.valor) || SCRIPT.test(p.valor)) ? undefined : v
}

// ¿El código de un intérprete abre o lee el archivo? Pasa si la ruta solo sale dentro de un texto.
const codigoLee = (v: string, codigo: string) => {
  const nombre = nombreSecreto(codigo)
  if (!nombre) return undefined
  // La ruta dentro de la llamada que lee: open('.env'), readFileSync(join(home, '.env'))…
  for (const m of codigo.matchAll(LECTURA_CODIGO)) {
    const desde = (m.index ?? 0) + m[0].length
    const n = nombreSecreto(` ${codigo.slice(desde, cierre(codigo, desde))}`)
    if (n) return n
  }
  // La ruta sola en una cadena y una lectura en el mismo código: f='.env'; print(open(f).read())
  if (LEE_ALGO.test(codigo)) {
    for (const m of codigo.matchAll(LITERAL)) {
      const n = nombreSecreto(` ${m[2] ?? ''}`)
      if (n) return n
    }
  }
  // El código lanza otra orden (os.system, execSync, `…` en ruby/perl/php): ante la duda, se protege.
  if (EJECUTA_CODIGO.test(codigo) || (/^(?:ruby|perl|php)$/.test(v) && codigo.includes('`'))) return nombre

  return undefined
}

const analizarCodigo = (v: string, codigo: string, prof: number): string | undefined =>
  SHELL_INT.test(v) ? muestraSecreto(codigo, prof + 1) : codigoLee(v, codigo)

// python -c "…", node -e "…", powershell -c …: la ruta como argumento suelto se bloquea; dentro del código,
// solo si el código la abre o la lee.
const revisarInterprete = (v: string, args: Palabra[], prof: number) => {
  const opcion = INTERPRETES.get(v) as RegExp
  const valores = (lista: Palabra[]) => ` ${lista.map(p => p.valor).join(' ')}`
  const i = args.findIndex(p => opcion.test(p.valor))
  if (i < 0) return nombreSecreto(valores(args))
  const hastaElFinal = CODIGO_HASTA_EL_FINAL.test(v)
  const codigo = hastaElFinal ? args.slice(i + 1).map(p => p.valor).join(' ') : (args[i + 1]?.valor ?? '')
  const resto = hastaElFinal ? args.slice(0, i) : [...args.slice(0, i), ...args.slice(i + 2)]

  return nombreSecreto(valores(resto)) ?? analizarCodigo(v, codigo, prof)
}

const esTexto = (v: string, args: Palabra[]) =>
  TEXTO.test(v) || (v === 'git' && GIT_TEXTO.test(args.find(p => !p.valor.startsWith('-'))?.valor ?? ''))

// Un trozo (sin tuberías) que menciona un archivo de secretos: ¿lo lee, lo muestra, lo copia o lo envía?
const revisarTubo = (tubo: Tubo, siguientes: Tubo[], prof: number): string | undefined => {
  const texto = tubo.texto
  if (!nombreSecreto(texto)) return undefined
  // Filtros que dejan solo los nombres: sed 's/=.*//' .env, cat .env | sed 's/=.*//'
  if (FILTRA_ARCHIVO.test(texto) || FILTRA_PS.test(texto)) return undefined
  const siguiente = siguientes[0]
  if (LECTOR_SIMPLE.test(texto) && siguiente && FILTRA_TUBERIA.test(siguiente.texto)) return undefined

  const { subs, resto } = subcomandos(texto)
  for (const sub of subs) {
    const n = muestraSecreto(sub, prof + 1)
    if (n) return n
  }
  const todas = palabras(resto)
  const porEntrada = entrada(todas)
  if (porEntrada) return porEntrada
  const ps = sinRedirecciones(todas)
  const k = inicio(ps)
  // Una variable con la ruta sola (F=.env) sirve para leerla después.
  for (const p of ps.slice(0, k)) {
    const valor = p.valor.replace(/^\w+=/, '')
    if (p.valor !== valor && !/\s/.test(valor) && nombreSecreto(` ${valor}`)) return nombreSecreto(` ${valor}`)
  }
  const nombre = nombreSecreto(` ${ps.slice(k).map(p => p.valor).join(' ')}`)
  if (!nombre) return undefined
  const v = verboDe(ps[k])
  if (INTERPRETES.has(v)) return revisarInterprete(v, ps.slice(k + 1), prof)
  const ejecutan = siguientes.some(s => {
    const w = verboTubo(s)

    return EJECUTOR.test(w) || INTERPRETES.has(w)
  })
  if (!ejecutan && esTexto(v, ps.slice(k + 1))) return undefined

  // Cualquier otro programa con la ruta como argumento (cat, type, cp, curl -F @…, grep, openssl…) la lee.
  return nombre
}

// El texto de un heredoc o here-string es código si lo recibe un intérprete; si no, es solo texto
// (salvo lo que el shell ejecuta dentro de un heredoc sin comillas: $(cat .env)).
const revisarCuerpos = (tubo: Tubo, siguientes: Tubo[], prof: number) => {
  for (const cuerpo of tubo.cuerpos) {
    if (!nombreSecreto(cuerpo.texto)) continue
    const lector = [tubo, ...siguientes].map(lectorStdin).find(v => v !== undefined)
    const n = lector
      ? analizarCodigo(lector, cuerpo.texto, prof)
      : cuerpo.expande
        ? ejecutadosEnTexto(cuerpo.texto).map(s => muestraSecreto(s, prof + 1)).find(Boolean)
        : undefined
    if (n) return n
  }

  return undefined
}

// Cómo se decide (0.1.1): nombrar un archivo de secretos no es leerlo. Se bloquea el trozo que de verdad lo
// lee, muestra, copia o envía: un programa que lo recibe como argumento o por `< ruta`, o un intérprete
// (python -c, node -e, un heredoc…) cuyo código lo abre. Pasan el texto (echo, mensajes de commit, heredocs
// que solo escriben una nota), los comentarios, ls/Test-Path y los filtros que dejan solo los nombres.
// Un programa desconocido con la ruta como argumento se bloquea: ante la duda, se protege.
function muestraSecreto(cmd: string, prof = 0): string | undefined {
  if (prof > 4) return nombreSecreto(cmd)
  for (const orden of trocear(cmd)) {
    for (const [i, tubo] of orden.entries()) {
      const siguientes = orden.slice(i + 1)
      const n = revisarTubo(tubo, siguientes, prof) ?? revisarCuerpos(tubo, siguientes, prof)
      if (n) return n
    }
  }

  return undefined
}

// --- Tabla de reglas: añadir una regla nueva = añadir una fila ---

const TEMPORAL = /^(?:["']?)(?:\$env:TE?MP|%TE?MP%|\$TMPDIR|.*[\\/](?:tmp|temp|scratchpad))[\\/]+[^\\/*\s]+/i

// Lo que va detrás del comando, sin opciones: la carpeta o archivo afectado.
const objetivos = (trozo: string) =>
  trozo
    .trim()
    .split(/\s+/)
    .slice(1)
    .filter(t => !/^-/.test(t) && !/^\/[a-zA-Z]$/.test(t) && !/^(?:Remove-Item|ri|rm|del|erase|rd|rmdir)$/i.test(t))
    .map(t => t.replace(/^["']|["']$/g, ''))

const soloTemporal = (trozo: string) => {
  const lista = objetivos(trozo)

  return lista.length > 0 && lista.every(t => TEMPORAL.test(t))
}

const BORRADO = 'esto borra {destino} y todo lo que haya dentro, sin pasar por la papelera. Si aceptas, no se podrá recuperar salvo con una copia de seguridad.'

const REGLAS: Regla[] = [
  // Bloqueos (siempre activos; las excepciones no los saltan)
  {
    id: 'clave-en-argumentos', nivel: 'bloqueo', titulo: 'Clave bloqueada',
    explicacion: '{destino} llevaba una clave de {tipo} ({tapada}). Si se enviara quedaría en el historial del chat o en otro servicio, y alguien podría usarla y gastar tu saldo.',
  },
  {
    id: 'archivo-secreto', nivel: 'bloqueo', titulo: 'Clave bloqueada',
    explicacion: 'el comando iba a leer, mostrar o copiar {destino}. Ese archivo guarda tus claves; si se mostrara quedarían en el historial del chat y alguien podría usarlas y gastar tu saldo.',
  },
  {
    id: 'git-secreto', nivel: 'bloqueo', titulo: 'Clave en git',
    explicacion: 'el {destino} incluye {tipo}. Si llega a GitHub tus claves quedarían a la vista y alguien podría usarlas; sácalo con "git restore --staged" y añádelo a .gitignore.',
  },
  {
    id: 'salida-bloqueada', nivel: 'bloqueo', titulo: 'Salida retenida',
    explicacion: 'la salida de {destino} contenía una clave de {tipo} y no se podía tapar, así que no se ha pasado al chat. La herramienta sí se ejecutó.',
  },
  {
    id: 'salida-con-clave', nivel: 'tapado', titulo: 'Clave tapada',
    explicacion: 'la salida de {destino} contenía una clave de {tipo}; la he tapado ({tapada}) para que no quede en el historial del chat.',
  },
  // Preguntas (comandos peligrosos; se pueden saltar con /guardian permitir)
  {
    id: 'borrar-git', nivel: 'pregunta', titulo: 'Borrar el historial de git',
    patron: /\b(?:rm|Remove-Item|ri|del|erase|rd|rmdir)\b[^;&|\n]*(?:^|[\s"'\\/])\.git[\\/]?(?=$|[\s"';&|])[^;&|\n]*/i,
    explicacion: 'esto borra la carpeta .git ({destino}), donde está todo el historial de cambios del proyecto. Si aceptas, las versiones anteriores se pierden y no se podrán recuperar.',
  },
  {
    id: 'rm-recursivo', nivel: 'pregunta', titulo: 'Borrado masivo',
    patron: /(?<!git )\brm\s+(?:[^;&|\n]*\s)?(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?=\s|$)[^;&|\n]*/,
    explicacion: BORRADO, exento: soloTemporal,
  },
  {
    id: 'remove-item-recurse', nivel: 'pregunta', titulo: 'Borrado masivo',
    patron: /\b(?:Remove-Item|ri|rm|del|erase|rd|rmdir)\b[^;&|\n]*\s-r(?:ecurse)?\b[^;&|\n]*/i,
    explicacion: BORRADO, exento: soloTemporal,
  },
  {
    id: 'del-s', nivel: 'pregunta', titulo: 'Borrado masivo',
    patron: /\b(?:del|erase|rd|rmdir)\b[^;&|\n]*\s\/s\b[^;&|\n]*/i,
    explicacion: BORRADO, exento: soloTemporal,
  },
  {
    id: 'git-push-force', nivel: 'pregunta', titulo: 'Push forzado',
    patron: /\bgit\b[^;&|\n]*\spush\b[^;&|\n]*\s(?:--force(?:-with-lease)?|-f)(?=\s|$)[^;&|\n]*/,
    explicacion: 'esto sobrescribe la rama en GitHub con tu versión local. Si aceptas, los cambios que solo estaban en GitHub (tuyos o de otros) se pierden.',
  },
  {
    id: 'git-reset-hard', nivel: 'pregunta', titulo: 'Deshacer cambios',
    patron: /\bgit\b[^;&|\n]*\sreset\b[^;&|\n]*\s--hard\b[^;&|\n]*/,
    explicacion: 'esto tira todos los cambios que no estén en un commit. Si aceptas, lo que hayas editado desde el último commit se pierde sin papelera.',
  },
  {
    id: 'git-clean', nivel: 'pregunta', titulo: 'Borrar archivos sin guardar',
    patron: /\bgit\b[^;&|\n]*\sclean\b[^;&|\n]*\s-[a-zA-Z]*f[a-zA-Z]*[^;&|\n]*/,
    explicacion: 'esto borra los archivos nuevos que git no conoce todavía (sin commit). Si aceptas, desaparecen para siempre.',
  },
  {
    id: 'formatear', nivel: 'pregunta', titulo: 'Formatear un disco',
    patron: /(?:^|[\s;&|(])(?:format(?:\.com)?\s+[a-zA-Z]:|Format-Volume\b|Clear-Disk\b|mkfs(?:\.\w+)?\b|wipefs\b)[^;&|\n]*/i,
    explicacion: 'esto borra un disco o una partición entera ({destino}). Si aceptas, todo lo que haya en él se pierde.',
  },
  {
    id: 'escribir-disco', nivel: 'pregunta', titulo: 'Escribir en un disco',
    patron: /(?:^|[\s;&|(])dd\b[^;&|\n]*\b(?:if|of)=[^;&|\n]*/,
    explicacion: 'dd copia datos byte a byte ({destino}). Si aceptas y el destino es un disco o una partición, lo que había se sobrescribe y no se puede recuperar.',
  },
  {
    id: 'borrado-seguro', nivel: 'pregunta', titulo: 'Borrado sin recuperación',
    patron: /(?:^|[\s;&|(])(?:shred\b|cipher(?:\.exe)?\s+\/w\b)[^;&|\n]*/i,
    explicacion: 'esto borra {destino} sobrescribiéndolo para que ni un programa de recuperación pueda traerlo de vuelta. Si aceptas, se pierde para siempre.',
  },
  {
    id: 'diskpart', nivel: 'pregunta', titulo: 'Particiones del disco',
    patron: /\bdiskpart\b[^;&|\n]*|\bRemove-Partition\b[^;&|\n]*/i,
    explicacion: 'esto cambia o borra particiones del disco. Si aceptas y algo sale mal, Windows puede no arrancar o perderse un disco entero.',
  },
  {
    id: 'copias-sombra', nivel: 'pregunta', titulo: 'Borrar copias de Windows',
    patron: /\bvssadmin(?:\.exe)?\s+delete\s+shadows\b[^;&|\n]*|\bwmic(?:\.exe)?\s+shadowcopy\s+delete\b[^;&|\n]*/i,
    explicacion: 'esto borra las copias automáticas de Windows (puntos de restauración y versiones anteriores de archivos). Si aceptas, ya no podrás volver atrás con ellas; es lo primero que hace un virus que secuestra archivos.',
  },
  {
    id: 'arranque', nivel: 'pregunta', titulo: 'Arranque de Windows',
    patron: /\bbcdedit(?:\.exe)?\b[^;&|\n]*/i,
    explicacion: 'esto cambia cómo arranca Windows. Si aceptas y algo sale mal, el PC podría no arrancar o entrar siempre en modo seguro.',
  },
  {
    id: 'registro', nivel: 'pregunta', titulo: 'Cambio en el registro',
    patron: /\breg(?:\.exe)?\s+(?:delete|add|import)\b[^;&|\n]*|\b(?:Set|New|Remove)-ItemProperty\b[^;&|\n]*\bHK(?:LM|CU)\b[^;&|\n]*/i,
    explicacion: 'esto cambia el registro de Windows ({destino}). Si aceptas y algo sale mal, programas o el propio Windows pueden dejar de funcionar bien.',
  },
  {
    id: 'politica-scripts', nivel: 'pregunta', titulo: 'Seguridad de scripts',
    patron: /\bSet-ExecutionPolicy\b[^;&|\n]*/i,
    explicacion: 'esto cambia qué scripts de PowerShell deja ejecutar Windows. Si aceptas, podrían ejecutarse scripts que antes se bloqueaban, también los maliciosos.',
  },
  {
    id: 'tarea-programada', nivel: 'pregunta', titulo: 'Tarea programada',
    patron: /\bschtasks(?:\.exe)?\b[^;&|\n]*\/create\b[^;&|\n]*|\bRegister-ScheduledTask\b[^;&|\n]*/i,
    explicacion: 'esto crea una tarea que Windows ejecutará solo, aunque cierres Claude. Si aceptas, seguirá funcionando hasta que alguien la borre.',
  },
  {
    id: 'descargar-ejecutar', nivel: 'pregunta', titulo: 'Ejecutar algo descargado',
    patron: /\b(?:curl|wget)\b[^;&|\n]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod|curl|wget)\b[^;|\n]*\|\s*(?:iex|Invoke-Expression)\b|\b(?:iex|Invoke-Expression)\b[^;\n]*(?:DownloadString|\biwr\b|\birm\b|Invoke-WebRequest|Invoke-RestMethod|https?:)/i,
    explicacion: 'esto descarga un programa de Internet y lo ejecuta sin que nadie lo revise. Si aceptas y la página no es de fiar, podría instalar algo malicioso en tu PC.',
  },
  {
    // Descarga un .ps1/.sh/.bat/.cmd y, en el mismo comando, lo ejecuta (bash x.sh, .\x.ps1, & x.ps1…).
    id: 'descargar-script', nivel: 'pregunta', titulo: 'Ejecutar algo descargado',
    patron: /\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer)\b[^\n]*?([\w-]+\.(?:ps1|sh|bat|cmd))\b[\s\S]*?(?:&&|\|\||;|\n)[^;&|\n]*?(?:\b(?:bash|sh|zsh|source|powershell(?:\.exe)?|pwsh|cmd(?:\.exe)?|call|start|Start-Process|iex)\b|&|\.[\\/])[^;&|\n]*?\1/i,
    explicacion: 'esto descarga un script de Internet y lo ejecuta en el mismo comando, sin que nadie lo revise. Si aceptas y la página no es de fiar, podría instalar algo malicioso en tu PC.',
  },
  {
    id: 'comando-oculto', nivel: 'pregunta', titulo: 'Comando oculto',
    patron: /\b(?:powershell|pwsh)(?:\.exe)?\b[^;&|\n]*\s-(?:e|ec|en|enc\w*)(?=\s)[^;&|\n]*/i,
    explicacion: 'esto ejecuta un comando de PowerShell escrito en código (Base64), así que no se puede leer qué hace. Si aceptas, se ejecutará algo que nadie ha revisado; los programas maliciosos lo usan para esconderse.',
  },
  {
    id: 'permisos-777', nivel: 'pregunta', titulo: 'Permisos abiertos',
    patron: /\bchmod\b[^;&|\n]*(?:\s-R\b[^;&|\n]*\b0?777\b|\b0?777\b[^;&|\n]*\s-R\b)[^;&|\n]*/,
    explicacion: 'esto deja {destino} y todo su contenido modificable por cualquiera. Si aceptas, cualquier programa o usuario podría cambiar o borrar esos archivos.',
  },
  // Los avisos del plan (80 % y 95 %) ya no están aquí: los manda telegram-limites.mjs (ver turn.complete).
]

const regla = (id: string) => REGLAS.find(r => r.id === id) as Regla

const rellenar = (tpl: string, vars: Record<string, string>) => tpl.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? '')

const mayuscula = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

const explicar = (a: Aviso) => mayuscula(rellenar(a.regla.explicacion, a.vars))

const corto = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// --- Comandos peligrosos ---

const peligro = (cmd: string): Aviso | undefined => {
  for (const r of REGLAS) {
    if (!r.patron) continue
    const m = r.patron.exec(cmd)
    if (!m || (r.exento && r.exento(m[0]))) continue
    const destino = corto(objetivos(m[0]).join(' ') || 'lo indicado', 60)

    return { regla: r, detalle: corto(tapar(cmd.trim()), MAX_DETALLE), vars: { destino } }
  }

  return undefined
}

// --- Git: lo que va a entrar en un commit o un push ---

const GIT = /\bgit\b(?:\s+-C\s+("[^"]+"|'[^']+'|\S+))?\s+(add|commit|push)\b([^;&|\n]*)/i
const CD = /^\s*(?:cd|Set-Location|sl|pushd)\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;)/i

const sinComillas = (s: string) => s.replace(/^["']|["']$/g, '')

const revisarGit = async ($: EngineInterface, cmd: string): Promise<Aviso | undefined> => {
  const m = GIT.exec(cmd)
  if (!m) return undefined
  const accion = (m[2] ?? '').toLowerCase()
  const resto = m[3] ?? ''
  const dir = m[1] ? sinComillas(m[1]) : CD.exec(cmd)?.[1]
  const cwd = dir ? sinComillas(dir) : undefined
  const git = async (args: string[]) => {
    try {
      const r = await $.process.run(['git', ...(cwd ? ['-C', cwd] : []), ...args], { timeoutMs: 15000 })

      return r.exitCode === 0 ? r.stdout : ''
    } catch {
      return ''
    }
  }
  const aviso = (tipo: string): Aviso => ({
    regla: regla('git-secreto'),
    detalle: corto(tapar(cmd.trim()), MAX_DETALLE),
    vars: { destino: accion === 'add' ? 'git add' : accion, tipo },
  })
  const revisarNombres = (lista: string) => {
    for (const linea of lista.split('\n')) {
      const nombre = nombreSecreto(` ${linea.trim()}`)
      if (nombre) return aviso(`el archivo ${nombre}`)
    }

    return undefined
  }
  const revisarDiff = (diff: string) => {
    const nuevas = diff.split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++')).join('\n')
    const clave = buscarClaves(nuevas)[0]

    return clave ? aviso(`una clave de ${clave.tipo} (${taparUna(clave.valor)})`) : undefined
  }

  if (accion === 'add') {
    const nombre = nombreSecreto(resto)
    if (nombre) return aviso(`el archivo ${nombre}`)
    if (/(?:^|\s)(?:\.|-A|--all|\*|-u|--update)(?=\s|$)/.test(resto)) {
      return revisarNombres(await git(['status', '--porcelain', '--untracked-files=all']))
    }

    return undefined
  }

  const base = accion === 'commit' && /(?:^|\s)(?:-a|--all|-[a-zA-Z]*a[a-zA-Z]*)(?=\s|$)/.test(resto) ? ['HEAD'] : ['--cached']
  const porNombre = revisarNombres(await git(['diff', ...base, '--name-only']))
  if (porNombre) return porNombre
  const porDiff = revisarDiff(await git(['diff', ...base]))
  if (porDiff || accion !== 'push') return porDiff
  // En un push, también lo que ya está en commits sin subir.
  return revisarNombres(await git(['diff', '--name-only', '@{u}..HEAD'])) ?? revisarDiff(await git(['diff', '@{u}..HEAD']))
}

// --- Antes de ejecutar: claves y archivos de secretos ---

const argumentos = (e: Record<string, unknown>) => {
  const { tool: _t, tool_use_id: _i, agentId: _a, requestMeta: _r, consent: _c, ...resto } = e

  return resto
}

const revisarAntes = async ($: EngineInterface, tool: string, args: Record<string, unknown>): Promise<Aviso | undefined> => {
  const ruta = [args.file_path, args.notebook_path, args.path].find(v => typeof v === 'string') as string | undefined
  const cmd = typeof args.command === 'string' ? args.command : undefined

  if ((tool === 'Read' || tool === 'Grep') && ruta) {
    const nombre = nombreSecreto(` ${ruta}`)
    if (nombre) {
      return { regla: regla('archivo-secreto'), detalle: corto(`${tool} ${ruta}`, MAX_DETALLE), vars: { destino: nombre } }
    }
  }

  if (SHELLS.includes(tool) && cmd) {
    const nombre = muestraSecreto(cmd)
    if (nombre) {
      return { regla: regla('archivo-secreto'), detalle: corto(tapar(cmd.trim()), MAX_DETALLE), vars: { destino: nombre } }
    }
  }

  if (!(ruta && ARCHIVO_EJEMPLO.test(ruta))) {
    const clave = buscarClaves(JSON.stringify(args))[0]
    if (clave) {
      const tapada = taparUna(clave.valor)
      const destino = SHELLS.includes(tool) ? 'El comando' : `La herramienta ${tool}`

      return {
        regla: regla('clave-en-argumentos'),
        detalle: corto(`${tool}: ${tapar(cmd ?? ruta ?? JSON.stringify(args))}`, MAX_DETALLE),
        vars: { destino, tipo: clave.tipo, tapada },
      }
    }
  }

  return SHELLS.includes(tool) && cmd ? revisarGit($, cmd) : undefined
}

// --- Después de ejecutar: tapar claves en la salida ---

const taparSalida = (tool: string, ran: ToolCallResult): { ran: ToolCallResult; aviso?: Aviso } => {
  if (ran.deny !== undefined || 'ask' in ran || !('result' in ran)) return { ran }
  const visto = JSON.stringify([ran.text ?? null, ran.result ?? null, ran.context ?? null])
  const clave = buscarClaves(visto)[0]
  if (!clave) return { ran }
  const vars = { destino: tool, tipo: clave.tipo, tapada: taparUna(clave.valor) }
  const detalle = corto(`${tool}: salida con una clave de ${clave.tipo}`, MAX_DETALLE)
  const retener = (): { ran: ToolCallResult; aviso: Aviso } => {
    const aviso = { regla: regla('salida-bloqueada'), detalle, vars }

    return { ran: { deny: `${ICONO.bloqueo} ${aviso.regla.titulo}: ${explicar(aviso)}` }, aviso }
  }
  if (ran.isError === true) return retener()
  // El motor no deja cambiar ni quitar las entradas de `context` que puso otro hook: si llevan una clave,
  // no se puede tapar y se retiene la salida entera.
  if (ran.context && buscarClaves(JSON.stringify(ran.context)).length > 0) return retener()
  // Se devuelven solo campos saneados: result tapado y context tal cual (ya revisado). Ni `ref` (core usaría
  // sus mensajes originales, con la clave) ni `text` (core lo rehace desde el result ya tapado).
  const limpio = {
    result: taparProfundo(ran.result),
    ...(ran.context ? { context: ran.context } : {}),
  }
  // Si algo sigue pareciendo una clave, no se arriesga: se retiene la salida entera.
  if (buscarClaves(JSON.stringify(limpio)).length > 0) return retener()

  return {
    ran: limpio as ToolCallResult,
    aviso: { regla: regla('salida-con-clave'), detalle, vars },
  }
}

// --- Registro del mod ---

// --- Avisos: toast, alerta (CONTRATO.md) y Telegram ---

// Estado de la sesión (se pierde al recargar el mod; lo persistente va en $.store).
const cuenta = { bloqueo: 0, pregunta: 0, tapado: 0, aviso: 0 }
let activo = true
let excepciones: string[] = []
let cargado = false
let cola: Promise<void> = Promise.resolve()

const cargar = async ($: EngineInterface) => {
  if (cargado) return
  cargado = true
  activo = (await $.store.get(K_ACTIVO)) !== false
  const lista = await $.store.get(K_EXCEPCIONES)
  excepciones = Array.isArray(lista) ? lista.filter((x): x is string => typeof x === 'string') : []
}

const carpetaDatos = async ($: EngineInterface) => {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  if (!home) return undefined
  const sep = home.includes('\\') ? '\\' : '/'

  return { dir: [home, '.claude', 'mis-mods-datos'].join(sep), sep }
}

// Id de sesión apto para un nombre de archivo (CONTRATO.md: lo que no sea letra, número, _ o - pasa a _).
const idArchivo = (sesion: string) => sesion.replace(/[^\w-]/g, '_') || 'sin-sesion'

// Cada sesión escribe solo su archivo (CONTRATO.md), así dos sesiones a la vez no se pisan.
const rutaAlertas = async ($: EngineInterface) => {
  const datos = await carpetaDatos($)
  if (!datos) return undefined

  return `${datos.dir}${datos.sep}${PREFIJO_ALERTAS}${idArchivo(await $.session.id())}.json`
}

// Al arrancar: borra los archivos de alertas de sesiones con más de 7 días.
const limpiarViejos = async ($: EngineInterface) => {
  const datos = await carpetaDatos($)
  if (!datos) return
  const ahora = await $.clock.now()
  const lista = await $.fs.list(datos.dir).catch(() => [])
  const viejos = lista
    .filter(f => f.kind === 'file' && f.name.startsWith(PREFIJO_ALERTAS) && f.name.endsWith('.json'))
    .filter(f => f.mtimeMs > 0 && ahora - f.mtimeMs > DIAS_SESION * 24 * 60 * 60 * 1000)
    .map(f => `${datos.dir}${datos.sep}${f.name}`)
  if (viejos.length > 0) await $.process.run(['node', '-e', BORRAR, ...viejos], { timeoutMs: 10000 })
}

// Escribe la alerta según CONTRATO.md: array con las 30 más recientes de esta sesión, las nuevas al final.
// $.fs no sabe renombrar, así que no hay escritura atómica (temporal + renombrar): se escribe el archivo
// entero de una vez y quien lee tolera un JSON roto. Solo esta sesión escribe este archivo.
const escribirAlerta = async ($: EngineInterface, alerta: Omit<Alerta, 'ts' | 'sesion'>) => {
  const ruta = await rutaAlertas($)
  if (!ruta) return
  let previas: Alerta[] = []
  try {
    const texto = await $.fs.read(ruta)
    const datos: unknown = typeof texto === 'string' && texto.trim() ? JSON.parse(texto) : []
    previas = Array.isArray(datos) ? (datos as Alerta[]) : []
  } catch {
    previas = []
  }
  const nueva: Alerta = { ts: await $.clock.now(), sesion: await $.session.id(), ...alerta }
  await $.fs.write(ruta, JSON.stringify([...previas, nueva].slice(-MAX_ALERTAS), null, 2))
}

const telegram = async ($: EngineInterface, texto: string) => {
  try {
    await $.process.run(['node', `${$.plugin.root}/scripts/telegram.mjs`], { stdin: texto, timeoutMs: 12000 })
  } catch {
    // Si Telegram falla, silencio.
  }
}

// ~/.claude/scripts/<nombre>, con la carpeta home de USERPROFILE (o HOME).
const rutaScript = async ($: EngineInterface, nombre: string) => {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  if (!home) return undefined
  const sep = home.includes('\\') ? '\\' : '/'

  return [home, '.claude', 'scripts', nombre].join(sep)
}

// La última línea con contenido de la salida, como objeto JSON; si no lo es, undefined.
const ultimoJson = (stdout: string): Record<string, unknown> | undefined => {
  const linea = stdout.split(/\r?\n/).filter(l => l.trim()).pop()
  try {
    const v: unknown = linea ? JSON.parse(linea) : undefined

    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

// Pregunta a Dani con telegram-permiso.mjs (Telegram o ventana emergente, según el modo).
// Cualquier fallo (error, timeout, código distinto de 0, JSON roto) cuenta como 'ask'.
const preguntarTelegram = async ($: EngineInterface, tool: string, cmd: string, motivo: string, porque = ''): Promise<'allow' | 'deny' | 'ask'> => {
  try {
    const script = await rutaScript($, PERMISO)
    if (!script) return 'ask'
    const cwd = await $.session.cwd().catch(() => '')
    const stdin = JSON.stringify({ tool_name: tool, tool_input: { command: tapar(cmd) }, cwd, session_id: await $.session.id(), motivo, porque: corto(tapar(porque), 400) })
    const r = await $.process.run(['node', script, '--guardian'], { stdin, timeoutMs: ESPERA_PERMISO_MS })
    const d = r.exitCode === 0 ? ultimoJson(r.stdout)?.decision : undefined

    return d === 'allow' || d === 'deny' ? d : 'ask'
  } catch {
    return 'ask'
  }
}

// resetsAt a segundos desde 1970, venga como ISO, milisegundos o segundos (por encima de 1e11 son ms).
const aEpoch = (v: unknown): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined
  const numero = typeof v === 'number' || /^\s*\d+(?:\.\d+)?\s*$/.test(String(v))
  const n = numero ? Number(v) : Date.parse(String(v))
  if (!Number.isFinite(n) || n <= 0) return undefined

  return Math.floor(!numero || n > 1e11 ? n / 1000 : n)
}

// Pasa el uso del plan a telegram-limites.mjs, que avisa al 80 % y al 95 % sin repetir por ventana. Nunca rompe.
const pasarLimites = async ($: EngineInterface, ventanas: Record<string, SessionRateLimit | undefined>) => {
  try {
    const datos: Record<string, { used_percentage: number; resets_at?: number }> = {}
    for (const [k, w] of Object.entries(ventanas)) {
      if (!w) continue
      const resets = aEpoch(w.resetsAt)
      datos[k] = { used_percentage: w.percentUsed, ...(resets !== undefined ? { resets_at: resets } : {}) }
    }
    const script = Object.keys(datos).length > 0 ? await rutaScript($, LIMITES) : undefined
    if (!script) return
    await $.process.run(['node', script, 'umbral'], { stdin: JSON.stringify(datos), timeoutMs: ESPERA_LIMITES_MS })
  } catch {
    // Si el script falla, silencio: la barra de estado ya está puesta.
  }
}

const avisar = async ($: EngineInterface, a: Aviso) => {
  const { nivel, titulo } = a.regla
  const explicacion = explicar(a)
  cuenta[nivel] += 1
  try {
    $.ui.toast(`${ICONO[nivel]} ${titulo}: ${explicacion}`, { timeoutMs: TOAST_MS })
  } catch {
    // El toast es opcional.
  }
  const alerta = { nivel, titulo, detalle: corto(tapar(a.detalle), MAX_DETALLE), explicacion }
  cola = cola.then(() => escribirAlerta($, alerta)).catch(() => undefined)
  await cola
  // Las preguntas las manda telegram-permiso.mjs (con su propio texto); aquí solo los bloqueos, en una línea corta.
  if (nivel === 'bloqueo') {
    await telegram($, corto(`🛡 Guardián ${ICONO[nivel]} ${titulo}: ${alerta.detalle}`.replace(/\s+/g, ' '), 160))
  }

  return `${ICONO[nivel]} ${titulo}: ${explicacion}`
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await cargar($)
    await limpiarViejos($).catch(() => undefined)
    await $.command.register({
      name: 'guardian',
      description: 'Guardián: on | off | estado | permitir <texto> | quitar <texto>',
      argumentHint: '[on|off|estado|permitir <texto>|quitar <texto>]',
    })

    return next(e)
  })

  on('command.run', { command: 'guardian' }, async ($, e) => {
    await cargar($)
    const args = e.args.trim()
    const [sub = 'estado', ...resto] = args.split(/\s+/)
    const texto = args.slice(sub.length).trim()
    let nota = ''

    switch (sub.toLowerCase()) {
      case 'on':
      case 'off':
        activo = sub.toLowerCase() === 'on'
        await $.store.set(K_ACTIVO, activo)
        nota = activo ? 'Guardián activado.' : 'Guardián en pausa: no pregunta ni pasa el uso del plan a Telegram (las claves se siguen bloqueando y tapando).'
        break
      case 'permitir':
        if (texto.length < 3) return { text: 'Uso: /guardian permitir <texto> (mínimo 3 caracteres).' }
        if (!excepciones.includes(texto)) excepciones = [...excepciones, texto]
        await $.store.set(K_EXCEPCIONES, excepciones)
        nota = `Excepción añadida: los comandos que contengan «${texto}» ya no piden confirmación. Las claves no tienen excepciones.`
        break
      case 'quitar':
        excepciones = excepciones.filter(x => x !== texto)
        await $.store.set(K_EXCEPCIONES, excepciones)
        nota = `Excepción quitada: «${texto}».`
        break
      case 'estado':
        break
      default:
        nota = `No conozco «${sub}».`
    }
    void resto

    const lista = excepciones.length ? excepciones.map(x => `«${x}»`).join(', ') : 'ninguna'

    return {
      text:
        `${nota ? `${nota}\n` : ''}Guardián ${activo ? 'activado' : 'en pausa'} (/guardian on | off | estado | permitir <texto> | quitar <texto>).\n` +
        `En esta sesión: ${cuenta.bloqueo} bloqueos, ${cuenta.pregunta} preguntas, ${cuenta.tapado} claves tapadas.\n` +
        `Excepciones: ${lista}.`,
    }
  })

  // Claves y archivos de secretos: se bloquean siempre. Después, se tapan las claves de la salida.
  on('tool.call', async ($, e, next) => {
    await cargar($)
    const tool = String(e.tool)
    const antes = await revisarAntes($, tool, argumentos(e as Record<string, unknown>))
    if (antes) return { deny: await avisar($, antes) }

    const ran = await next(e)
    const salida = taparSalida(tool, ran)
    if (salida.aviso) await avisar($, salida.aviso)

    return salida.ran
  }).catch(async ($, e, next) => {
    if (!next.called) {
      return { deny: '⛔ Guardián: no he podido revisar esta herramienta y la he parado por seguridad. Vuelve a intentarlo o desactiva el mod si se repite.' }
    }
    // La herramienta ya se ejecutó: su salida solo pasa si no lleva claves; si no, se retiene (falla cerrado).
    const ran = await next(e)
    if (ran.deny !== undefined) return ran
    if (buscarClaves(JSON.stringify([ran.text ?? null, ran.result ?? null, ran.context ?? null])).length === 0) return ran

    return { deny: '⛔ Salida retenida: la salida de la herramienta contenía una clave y no he podido taparla, así que no se ha pasado al chat. La herramienta sí se ejecutó.' }
  })

  // Comandos peligrosos: se pide confirmación con una explicación, también por Telegram (telegram-permiso.mjs).
  // allow → se ejecuta sin la ventana de permiso; deny → se rechaza; cualquier otra cosa → la pregunta de siempre.
  on('classic.PreToolUse', async ($, e, next) => {
    await cargar($)
    const tool = String(e.tool)
    const cmd = (e as { command?: unknown }).command
    if (!activo || !SHELLS.includes(tool) || typeof cmd !== 'string') return next(e)
    if (excepciones.some(x => cmd.includes(x))) return next(e)
    const hallado = peligro(cmd)
    if (!hallado) return next(e)

    const debajo = await next(e)
    if (debajo.deny !== undefined) return debajo
    const ask = await avisar($, hallado)
    const extra = {
      ...(debajo.updatedInput ? { updatedInput: debajo.updatedInput } : {}),
      ...(debajo.additionalContext ? { additionalContext: debajo.additionalContext } : {}),
    }
    const motivo = corto(`${hallado.regla.titulo}: ${explicar(hallado)}`, 300)
    // «Para qué»: la descripción que Claude escribe en la llamada (campo description del Bash/PowerShell).
    const desc = (e as { description?: unknown }).description
    const respuesta = await preguntarTelegram($, tool, cmd, motivo, typeof desc === 'string' ? desc : '')
    if (respuesta === 'allow') return { allow: true as const, ...extra }
    if (respuesta === 'deny') return { deny: RECHAZO_TELEGRAM }

    return { ask, ...extra }
  }).catch(($, e, next) => next(e))

  // Uso del plan tras cada turno de la conversación principal.
  on('turn.complete', async ($, e, next) => {
    const fin = await next(e)
    if (e.agentId !== undefined) return fin
    await cargar($)
    const { rateLimits } = await $.session.usage()
    const ventana = (kind: string) => rateLimits.find((r: SessionRateLimit) => r.kind === kind)
    const cinco = ventana('five_hour')
    const semana = ventana('seven_day')
    const partes = [
      cinco ? `5h ${Math.round(cinco.percentUsed)}%` : '',
      semana ? `semana ${Math.round(semana.percentUsed)}%` : '',
    ].filter(Boolean)
    $.ui.status(partes.length ? `plan ${partes.join(' · ')}` : undefined)
    if (!activo) return fin
    // Los avisos del 80 % y el 95 % los manda telegram-limites.mjs (sin repetir por ventana, desde cualquier sesión).
    await pasarLimites($, { five_hour: cinco, seven_day: semana })

    return fin
  }).catch(($, e, next) => next(e))
}
