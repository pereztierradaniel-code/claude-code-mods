export type AgentRow = {
  id: string
  description: string
  type: string
  model: string
  parentModel: string
  status: string
  startedAt: number
  endedAt?: number
  lastTool: string
  tools: number
  tokensIn: number
  tokensOut: number
  costUsd: number
  baselineUsd: number
}

// Uso del plan y del contexto, en porcentaje (0-100); ausente si no hay datos.
export type UsageInfo = {
  fiveHour?: number
  week?: number
  context?: number
  contextTokens?: number
  at: number
}

// Una línea del pie "Actividad y alertas" (guardián o enrutador), ya filtrada por sesión.
export type FeedItem = {
  ts: number
  kind: 'bloqueo' | 'pregunta' | 'tapado' | 'aviso' | 'enrutador'
  title: string
  text: string
}

// Totales acumulados del enrutador entre sesiones (enrutador-stats.json).
export type RouterTotals = { haiku: number; sonnet: number; opus: number; sinTocar: number }

declare module 'claude-code' {
  interface PluginState {
    'panel-agentes': {
      rows: AgentRow[]
      now: number
      usage: Shaped<UsageInfo>
      feed: Shaped<FeedItem[]>
      showDone: boolean
      routes: Shaped<{ total?: RouterTotals }>
      modo: string
      compactHint: boolean
    }
  }
}
