import type { AppDefinition } from './registry'

export interface AppSetup extends AppDefinition {
  /** Runs once at boot, after modules are registered: configure cache, storage, notification channels. */
  boot?: () => void | Promise<void>
}

/** Application-level configuration, in `app.ts` at the project root. Optional. */
export function defineApp(setup: AppSetup): AppSetup {
  return setup
}
