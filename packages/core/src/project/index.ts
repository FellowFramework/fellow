export {
  findProjectRoot,
  isPage,
  lineOf,
  loadProject,
  setForget,
  readPackageJson,
  sortModules,
  type DiscoveredMigration,
  type DiscoveredModule,
  type DiscoveredRoute,
  type PageRouteContract,
  type Project,
  type SourceFile,
} from './discovery'
export { setFiles } from './files'
export { rewriteReference } from './references'
export { isSingleStatement, mainStatement, pieceAt, singleStatement, sqlWords, type SqlPiece, type SqlWord } from './sql-shape'
export { analyzeMigration, type MigrationAnalysis } from './sql-analysis'
export { acceptsApiKeys, validateProject } from './validator'
export { OPS_PERMISSION } from '../permissions'
export { withoutComments } from './code-shape'
export {
  STACK_BLUEPRINT_FILE,
  buildIntelligence,
  buildOpenApi,
  detectProjectStack,
  detectStackFromRoot,
  type DetectedProjectStack,
  type Intelligence,
} from './intelligence'
export { buildKnowledge, contractsKnowledge, docsKnowledge, documentSections } from './knowledge'
export { CLIENT_TYPES_FILE, detectClientAdapter, generateClientTypes, type ClientAdapter } from './client-types'
export { connect, invalidAddress } from '../db'
export { asOwner, migrate, migrationStatus, orderedMigrations, planModuleChanges, restoring, tableAccess, type MigrateResult, type MigrationState, type ModuleChange, type TableAccess } from './migrations'
export { tenantIsolationReport, type IsolationReport, type TableIsolation } from './isolation'
export {
  databaseSchemaReport,
  type ColumnSchema,
  type DatabaseSchemaReport,
  type ForeignKeySchema,
  type IndexSchema,
  type RlsPolicySchema,
  type TableSchema,
} from './schema'
export {
  checkSystem,
  systemMap,
  waitingWork,
  type CodeEntry,
  type CodeQuery,
  type RowField,
  type SentAs,
  type SystemCode,
  type SystemMapEntry,
  type SystemReport,
  type ValueKind,
} from './system-check'
export { exportTenant, runRetention, type ExportManifest } from './tenant-data'
export type { RetentionOptions, RetentionResult } from '../retention'
export { bootProject } from './boot'
export { declaredOperations, invalidOperations, type DeclaredOperations } from './operations'
export { durationMs, type Operations } from '../operations-definition'
export {
  backupState,
  openAlert,
  operationsSince,
  operationsState,
  watchOperations,
  type BackupCopy,
  type BackupState,
  type OpenAlert,
  type OperationsState,
} from '../operations'
export { isProduction } from '../config'
export { channelConfigured } from '../notification'
export { workedOnce } from '../queue'
export { isSensitiveKey } from '../logger'
