/**
 * Browser-safe entry point: schemas, entity and event declarations, error types.
 * Entity schemas can be shared between server and Vue (shared validation).
 * Browser code must import from `@fellowframework/core/contracts`, never from `@fellowframework/core`.
 */
export { z } from 'zod'
export { defineEntity, type EntityDefinition } from './entity'
export { defineEvent, type EventDefinition } from './event-definition'
export { FellowError, type ErrorBody } from './errors'
export type { AppTypes, AsJson } from './as-json'
export type { FellowRoute, RouteTypes } from './route'
export type { FellowPage, PageObject } from './page'
export { FELLOW_MANIFEST, explainExitCode, quickstartCommands, type ExitCodeInfo, type FrameworkManifest, type FrameworkPackage, type FrameworkTemplate } from './manifest'
export { ASSISTANT_FILES, parseStackAnswers, planStack, renderInstructionFiles, renderStackAdr, resolveStackAnswers, stackQuestions, type ResolvedStackAnswers, type StackAnswers, type StackAssistant, type StackBlueprint, type StackEvolutionDiff, type StackPlanInput, type StackPlanResult, type StackQuestion, type StackTemplate } from './stack'
