export type Phase =
  | 'idle'
  | 'planning'
  | 'awaiting-approval'
  | 'building'
  | 'reviewing'
  | 'done'
  | 'failed'
  | 'cancelled'

export type Run = {
  task: string
  phase: Phase
  plan: string
  round: number
  report: string
  review: string
  log: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'plan-construye': { run: Run }
  }
}
