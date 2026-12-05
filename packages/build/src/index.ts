export { buildApp, type BuildResult } from './build'
export { buildClient, CLIENT_MANIFEST, PUBLIC_BASE, type ClientManifest } from './client'
export { DEV_PREFIX, startDev, type DevOptions, type DevServer } from './dev'
export {
  createDevRecorder,
  DEV_STATE_FILE,
  readDevState,
  redactDevText,
  type DevEvent,
  type DevEventKind,
  type DevRecorder,
  type DevRuntimeState,
  type DevStatusSnapshot,
} from './dev-state'
export { appNitroConfig, COMPATIBILITY_DATE } from './nitro'
export { hasClientEntry, readTemplate, renderShell, SHELL_FILE } from './shell'
export { compileSfc, type CompiledSfc, type CompileOptions } from './vue'
