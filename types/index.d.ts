export type Item = { id: string; text: string; status: 'pending' | 'in_progress' | 'completed' }

declare module 'claude-code' {
  interface PluginState {
    'work-panel': {
      tasks: Shaped<Item[]>
      todos: Shaped<Item[]>
    }
  }
}
