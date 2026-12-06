import { randomUUID } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import nodePath from "node:path"
import { createContext, runInContext, Script } from "node:vm"

import type {
  AppServerAgentHandle,
  AppServerAgentOptions,
  AppServerClient,
  AppServerJSONValue,
  AppServerNormalizedEvent,
  AppServerNormalizedEventListener
} from "./app-server.js"
import {
  AppServerRemoteError,
  AppServerResultError,
  AppServerTimeoutError,
  AppServerTurnError
} from "./app-server.js"
import {
  AgentExecutionError,
  describeError
} from "./runtime-agent-execution-error.js"
import {
  isPlainJSONObject,
  LiteralMetaParser
} from "./runtime-literal-meta-parser.js"
import { WorkflowLoadError } from "./runtime-workflow-load-error.js"
import { WorkflowJournal } from "./workflow-journal.js"
import {
  resolveWorkflowCaps,
  WorkflowCanceledError,
  WorkflowRunState
} from "./workflow-state.js"
import type { WorkflowCapOptions, WorkflowUsage } from "./workflow-state.js"
import {
  findStoredWorkflowRuns,
  isDirectory,
  workflowRunDirectory
} from "./workflow-storage.js"
import { createWorkflowWorktree } from "./worktree.js"
import type { WorkflowWorktree } from "./worktree.js"

export type JSONPrimitive = string | number | boolean | null
export type JSONValue = JSONPrimitive | JSONArray | JSONObject
export type JSONArray = JSONValue[]
export type JSONObject = { [key: string]: JSONValue }

export type WorkflowPhase = {
  detail?: string
  model?: string
  title: string
}

export type WorkflowMeta = {
  description: string
  name: string
  phases?: WorkflowPhase[]
  whenToUse?: string
}

export type LoadedWorkflowScript = {
  body: string
  meta: WorkflowMeta
}

export type WorkflowPhaseEvent = {
  detail: string | null
  title: string
  type: "phase"
}

export type WorkflowLogEvent = {
  message: string
  type: "log"
}

export type WorkflowEvent = WorkflowPhaseEvent | WorkflowLogEvent

export type WorkflowEventNotification = {
  depth: number
  event: WorkflowEvent
  fileName: string
}

export type WorkflowEventListener = (
  notification: WorkflowEventNotification
) => void

export type WorkflowFailure = {
  agentId?: string
  index: number
  kind: "agent" | "parallel" | "pipeline"
  message: string
  stage?: number
}

export type WorkflowAgent = (
  prompt: string,
  options?: JSONObject
) => JSONValue | Promise<JSONValue>

export type WorkflowReference = string | { scriptPath: string }

export type WorkflowChild = (
  reference: WorkflowReference,
  args?: JSONValue
) => JSONValue | Promise<JSONValue>

export type OfflineBudgetOptions = {
  spent?: number | (() => number)
  total?: number | null
}

export type WorkflowExecutionOptions = {
  agent?: WorkflowAgent
  appServer?: AppServerClient
  args?: JSONValue
  budget?: OfflineBudgetOptions
  caps?: WorkflowCapOptions
  cwd?: string
  eventTimestamp?: () => number
  fileName?: string
  onAgentEvent?: AppServerNormalizedEventListener
  onAgentStart?: (handle: AppServerAgentHandle) => void
  onWorkflowEvent?: WorkflowEventListener
  resumeFromRunId?: string
  signal?: AbortSignal
  runDirectory?: string
  workflow?: WorkflowChild
  workflowDirectory?: string
  workflowRunId?: string
}

export type WorkflowExecution = {
  agentEvents: AppServerNormalizedEvent[]
  events: WorkflowEvent[]
  failures: WorkflowFailure[]
  journalPath: string | null
  meta: WorkflowMeta
  result: JSONValue
  usage: WorkflowUsage
  workflowRunId: string
}

export { WorkflowLoadError } from "./runtime-workflow-load-error.js"

const DATE_ERROR =
  "Date.now() / new Date() are unavailable in workflow scripts (breaks resume). Stamp results after the workflow returns, or pass timestamps via args."
const RANDOM_ERROR =
  "Math.random() is unavailable in workflow scripts (breaks resume). For N independent samples, include the index in the agent label or prompt."
const AGENT_ORDINAL_PATTERN = /:agent-(?<ordinal>\d+)$/u

export class JSONBoundaryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "JSONBoundaryError"
  }
}

export const parseWorkflowScript = (
  source: string,
  fileName = "workflow.js"
): LoadedWorkflowScript => {
  if (typeof source !== "string") {
    throw new WorkflowLoadError(`${fileName}: workflow source must be a string`)
  }
  return new LiteralMetaParser(source, fileName).parse()
}

const isAppServerAgentError = (error: unknown): boolean =>
  error instanceof AppServerTurnError ||
  error instanceof AppServerResultError ||
  error instanceof AppServerTimeoutError ||
  error instanceof AppServerRemoteError

const cloneJSONValue = (
  value: unknown,
  path: string,
  active = new WeakSet<object>()
): JSONValue => {
  if (value === null) {
    return null
  }
  switch (typeof value) {
    case "string":
    case "boolean": {
      return value
    }
    case "number": {
      if (!Number.isFinite(value)) {
        throw new JSONBoundaryError(
          `${path}: non-finite numbers are not JSON-compatible`
        )
      }
      return value
    }
    case "undefined": {
      throw new JSONBoundaryError(`${path}: undefined is not JSON-compatible`)
    }
    case "function": {
      throw new JSONBoundaryError(`${path}: functions are not JSON-compatible`)
    }
    case "symbol": {
      throw new JSONBoundaryError(`${path}: symbols are not JSON-compatible`)
    }
    case "bigint": {
      throw new JSONBoundaryError(`${path}: bigint is not JSON-compatible`)
    }
    case "object": {
      break
    }
    default: {
      throw new JSONBoundaryError(`${path}: unsupported JSON value`)
    }
  }

  if (active.has(value)) {
    throw new JSONBoundaryError(
      `${path}: cyclic values are not JSON-compatible`
    )
  }
  active.add(value)

  try {
    if (Array.isArray(value)) {
      return cloneJSONArray(value, path, active)
    }
    return cloneJSONObject(value, path, active)
  } finally {
    active.delete(value)
  }
}

const cloneJSONArray = (
  value: unknown[],
  path: string,
  active: WeakSet<object>
): JSONArray => {
  const result: JSONArray = []
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
      throw new JSONBoundaryError(
        `${path}[${index}]: array holes are not JSON-compatible`
      )
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
    if (!(descriptor?.enumerable && "value" in descriptor)) {
      throw new JSONBoundaryError(
        `${path}[${index}]: accessor or non-enumerable properties are not JSON-compatible`
      )
    }
    result.push(cloneJSONValue(descriptor.value, `${path}[${index}]`, active))
  }
  for (const key of Reflect.ownKeys(value)) {
    if (key === "length") {
      continue
    }
    if (typeof key === "symbol") {
      throw new JSONBoundaryError(
        `${path}: symbol keys are not JSON-compatible`
      )
    }
    const numericIndex = Number(key)
    if (
      !Number.isInteger(numericIndex) ||
      numericIndex < 0 ||
      numericIndex >= value.length ||
      String(numericIndex) !== key
    ) {
      throw new JSONBoundaryError(
        `${path}: array properties must be indexed JSON values`
      )
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!(descriptor?.enumerable && "value" in descriptor)) {
      throw new JSONBoundaryError(
        `${path}[${key}]: accessor or non-enumerable properties are not JSON-compatible`
      )
    }
  }
  return result
}

const cloneJSONObject = (
  value: object,
  path: string,
  active: WeakSet<object>
): JSONObject => {
  if (!isPlainJSONObject(value)) {
    throw new JSONBoundaryError(
      `${path}: only plain objects are JSON-compatible`
    )
  }
  const result: JSONObject = {}
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === "symbol") {
      throw new JSONBoundaryError(
        `${path}: symbol keys are not JSON-compatible`
      )
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!(descriptor?.enumerable && "value" in descriptor)) {
      throw new JSONBoundaryError(
        `${path}.${key}: accessor or non-enumerable properties are not JSON-compatible`
      )
    }
    Object.defineProperty(result, key, {
      configurable: true,
      enumerable: true,
      value: cloneJSONValue(descriptor.value, `${path}.${key}`, active),
      writable: true
    })
  }
  return result
}

const makeBoundaryError = (
  createError: (name: string, message: string) => unknown,
  error: unknown
): never => {
  const name =
    typeof error === "object" &&
    error !== null &&
    typeof (error as { name?: unknown }).name === "string"
      ? (error as { name: string }).name
      : "Error"
  throw createError(name, describeError(error))
}

const rethrowAcrossBoundary = async (
  promise: Promise<unknown>,
  createError: (name: string, message: string) => unknown
): Promise<unknown> => {
  try {
    return await promise
  } catch (error) {
    return makeBoundaryError(createError, error)
  }
}

const makeSafeHostFunction = <T extends (...args: never[]) => unknown>(
  handler: T,
  createError: (name: string, message: string) => unknown
): T => {
  const safe = (...args: never[]) => {
    try {
      const result = handler(...args)
      if (result instanceof Promise) {
        return rethrowAcrossBoundary(result, createError)
      }
      return result
    } catch (error) {
      return makeBoundaryError(createError, error)
    }
  }
  Object.setPrototypeOf(safe, null)
  return safe as T
}

const VM_SETUP = `
(() => {
  const OriginalDate = Date
  const SafeDate = function (...values) {
    if (values.length === 0) throw new Error(${JSON.stringify(DATE_ERROR)})
    return Reflect.construct(OriginalDate, values, new.target === undefined ? SafeDate : new.target)
  }
  SafeDate.prototype = OriginalDate.prototype
  Object.defineProperty(SafeDate.prototype, 'constructor', {
    configurable: true,
    value: SafeDate,
    writable: true,
  })
  SafeDate.now = function () { throw new Error(${JSON.stringify(DATE_ERROR)}) }
  SafeDate.parse = OriginalDate.parse
  SafeDate.UTC = OriginalDate.UTC
  Object.freeze(SafeDate)
  globalThis.Date = SafeDate

  const OriginalMath = Math
  const SafeMath = Object.create(null)
  for (const key of Object.getOwnPropertyNames(OriginalMath)) {
    if (key !== 'random') Object.defineProperty(SafeMath, key, Object.getOwnPropertyDescriptor(OriginalMath, key))
  }
  Object.defineProperty(SafeMath, 'random', {
    value: function () { throw new Error(${JSON.stringify(RANDOM_ERROR)}) },
  })
  Object.freeze(SafeMath)
  globalThis.Math = SafeMath

  const FunctionPrototype = Function.prototype
  Object.defineProperty(FunctionPrototype, 'constructor', { value: undefined })
  for (const callable of [async function () {}, function* () {}, async function* () {}]) {
    Object.defineProperty(Object.getPrototypeOf(callable), 'constructor', { value: undefined })
  }
  Object.defineProperty(globalThis, 'constructor', { value: undefined })

  for (const name of ['Function', 'eval', 'ShadowRealm', 'process', 'require', 'Bun', 'Deno', 'module', 'exports', '__dirname', '__filename', 'fetch', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance']) {
    delete globalThis[name]
  }
})()
`

type WorkflowRunContext = {
  readonly agentEvents: AppServerNormalizedEvent[]
  readonly journal: WorkflowJournal | null
  readonly onAgentEvent: AppServerNormalizedEventListener
  replayMissed: boolean
  readonly resumeEnabled: boolean
  readonly rootOptions: WorkflowExecutionOptions
  readonly state: WorkflowRunState
  readonly workflowDirectory: string
}

type InternalWorkflowExecution = {
  events: WorkflowEvent[]
  failures: WorkflowFailure[]
  meta: WorkflowMeta
  result: JSONValue
}

const NESTING_ERROR =
  "workflow() cannot be called from within a child workflow — nesting is limited to one level. Inline the inner script or call its agents directly."

export const runWorkflowScript = async (
  source: string,
  options: WorkflowExecutionOptions = {}
): Promise<WorkflowExecution> => {
  const fileName = options.fileName ?? "workflow.js"
  const loaded = parseWorkflowScript(source, fileName)
  const workflowRunId =
    options.resumeFromRunId ??
    options.workflowRunId ??
    `workflow-${randomUUID()}`
  const budgetTotal = options.budget?.total ?? null
  if (
    budgetTotal !== null &&
    (!Number.isFinite(budgetTotal) || budgetTotal < 0)
  ) {
    throw new TypeError(
      "budget.total must be null or a finite non-negative number"
    )
  }
  const state = new WorkflowRunState({
    budgetTotal,
    caps: resolveWorkflowCaps(options.caps),
    signal: options.signal,
    spentSource: options.budget?.spent ?? 0,
    workflowRunId
  })
  const projectDirectory = options.cwd ?? process.cwd()
  const runDirectory = await resolveRunDirectory(
    loaded.meta.name,
    workflowRunId,
    projectDirectory,
    options
  )
  const journal =
    runDirectory === null
      ? null
      : await WorkflowJournal.open(
          runDirectory,
          options.resumeFromRunId !== undefined
        )
  const agentEvents: AppServerNormalizedEvent[] = []
  const context: WorkflowRunContext = {
    agentEvents,
    journal,
    onAgentEvent: (event) => {
      agentEvents.push(event)
      options.onAgentEvent?.(event)
    },
    replayMissed: false,
    resumeEnabled: options.resumeFromRunId !== undefined,
    rootOptions: options,
    state,
    workflowDirectory:
      options.workflowDirectory ??
      nodePath.resolve(process.cwd(), ".codex", "workflows")
  }
  const execution = await executeWorkflow(
    loaded,
    options.args,
    fileName,
    0,
    context
  )
  return {
    ...execution,
    agentEvents,
    journalPath: journal?.path ?? null,
    usage: state.usage,
    workflowRunId
  }
}

const resolveRunDirectory = async (
  workflowName: string,
  workflowRunId: string,
  projectDirectory: string,
  options: WorkflowExecutionOptions
): Promise<string | null> => {
  if (options.runDirectory !== undefined) {
    if (
      options.resumeFromRunId !== undefined &&
      !(await isDirectory(options.runDirectory))
    ) {
      throw new Error(`run not found: ${options.resumeFromRunId}`)
    }
    return options.runDirectory
  }
  if (
    options.appServer === undefined &&
    options.resumeFromRunId === undefined
  ) {
    return null
  }
  if (options.resumeFromRunId === undefined) {
    return workflowRunDirectory(projectDirectory, workflowName, workflowRunId)
  }
  const matches = await findStoredWorkflowRuns(
    projectDirectory,
    options.resumeFromRunId
  )
  if (matches.length === 0) {
    throw new Error(`run not found: ${options.resumeFromRunId}`)
  }
  if (matches.length > 1) {
    throw new Error(`run ID is ambiguous: ${options.resumeFromRunId}`)
  }
  const [match] = matches
  if (match?.workflowName !== workflowName) {
    throw new Error(
      `run ${options.resumeFromRunId} belongs to workflow ${match?.workflowName}, not ${workflowName}`
    )
  }
  return match.directory
}

const executeWorkflow = async (
  loaded: LoadedWorkflowScript,
  input: JSONValue | undefined,
  fileName: string,
  depth: number,
  runContext: WorkflowRunContext
): Promise<InternalWorkflowExecution> => {
  const events: WorkflowEvent[] = []
  const failures: WorkflowFailure[] = []
  let currentPhase: string | null = null
  const options = runContext.rootOptions
  const { state } = runContext

  const contextInput =
    input === undefined
      ? undefined
      : JSON.stringify(cloneJSONValue(input, "args"))
  const context = createContext({ __workflowInputJSON: contextInput })
  runInContext(VM_SETUP, context, { filename: `${fileName}:setup` })
  const createError = runInContext(
    "(name, message) => { const error = new Error(message); error.name = name; return error }",
    context
  ) as (name: string, message: string) => unknown

  const marshal = (boundaryValue: JSONValue, path: string): JSONValue => {
    const safeValue = cloneJSONValue(boundaryValue, path)
    const contextRecord = context as unknown as Record<string, unknown>
    contextRecord.__workflowBoundaryJSON = JSON.stringify(safeValue)
    try {
      return runInContext(
        "JSON.parse(__workflowBoundaryJSON)",
        context
      ) as JSONValue
    } finally {
      contextRecord.__workflowBoundaryJSON = undefined
    }
  }

  const contextRecord = context as unknown as Record<string, unknown>
  contextRecord.args =
    input === undefined
      ? undefined
      : runInContext("JSON.parse(__workflowInputJSON)", context)
  contextRecord.__workflowInputJSON = undefined

  const budgetSpent = makeSafeHostFunction(
    () => state.budget.spent(),
    createError
  )
  const budgetRemaining = makeSafeHostFunction(
    () => state.budget.remaining(),
    createError
  )
  const budget = Object.freeze(
    Object.assign(Object.create(null), {
      remaining: budgetRemaining,
      spent: budgetSpent,
      total: state.budget.total
    })
  )

  const runInjectedAgent = async (
    prompt: string,
    callOptions: JSONObject
  ): Promise<JSONValue> => {
    try {
      const result = await waitForCancellation(
        Promise.resolve(options.agent?.(prompt, callOptions)),
        state.signal
      )
      return result === undefined ? null : result
    } catch (error) {
      if (error instanceof WorkflowCanceledError) {
        throw error
      }
      throw new AgentExecutionError(error, { cause: error })
    }
  }

  const runAppServerAgent = async (
    prompt: string,
    callOptions: JSONObject,
    agentId: string,
    requestedModel: string
  ): Promise<JSONValue> => {
    if (!options.appServer) {
      throw new Error("agent() is unavailable in the offline workflow runtime")
    }
    let handle: AppServerAgentHandle
    try {
      handle = await options.appServer.startAgent(prompt, {
        ...(callOptions as unknown as AppServerAgentOptions),
        agentId,
        eventSink: (event) => {
          runContext.onAgentEvent(event)
          if (event.agentId === agentId && event.type === "usage") {
            state.budget.recordAgentUsage(
              agentId,
              extractOutputTokens(event.usage),
              requestedModel
            )
          }
        },
        eventTimestamp: options.eventTimestamp,
        workflowRunId: state.workflowRunId
      })
    } catch (error) {
      if (isAppServerAgentError(error)) {
        throw new AgentExecutionError(error, { cause: error })
      }
      throw error
    }
    const unregister = state.registerHandle(handle)
    try {
      options.onAgentStart?.(handle)
      let call: Awaited<ReturnType<AppServerAgentHandle["result"]>>
      try {
        call = await waitForCancellation(handle.result(), state.signal)
      } catch (error) {
        if (isAppServerAgentError(error)) {
          throw new AgentExecutionError(error, { cause: error })
        }
        throw error
      }
      state.budget.recordAgentUsage(
        agentId,
        extractOutputTokens(call.evidence.usage),
        requestedModel
      )
      return call.result
    } finally {
      unregister()
    }
  }

  const runLiveAgent = async (
    prompt: string,
    agentOptions: JSONObject | undefined,
    agentId: string
  ): Promise<JSONValue> => {
    state.budget.assertAvailable()
    const requestedCwd =
      typeof agentOptions?.cwd === "string"
        ? agentOptions.cwd
        : (options.cwd ?? process.cwd())
    const isolation = agentOptions?.isolation === "worktree"
    let worktree: WorkflowWorktree | null = null
    try {
      if (isolation) {
        worktree = await createWorkflowWorktree(
          requestedCwd,
          state.workflowRunId,
          state.nextWorktreeNumber()
        )
      }
      const callOptions = {
        ...agentOptions,
        ...(isolation ? { sandbox: "workspace-write" } : {}),
        ...(worktree === null && options.cwd === undefined
          ? {}
          : { cwd: worktree?.path ?? requestedCwd })
      } satisfies JSONObject
      const requestedModel =
        typeof (callOptions as JSONObject).model === "string"
          ? ((callOptions as JSONObject).model as string)
          : "unknown"
      state.markLiveAgent(requestedModel)
      if (options.agent) {
        return await runInjectedAgent(prompt, callOptions)
      }
      return await runAppServerAgent(
        prompt,
        callOptions,
        agentId,
        requestedModel
      )
    } finally {
      await worktree?.cleanup()
    }
  }

  const runAgent = (
    prompt: string,
    journalOptions: JSONObject | undefined,
    callOptions: JSONObject | undefined
  ): JSONValue | Promise<JSONValue> => {
    const agentId = state.reserveAgent()
    const key = runContext.journal?.keyFor(prompt, journalOptions) ?? null
    const replay =
      runContext.resumeEnabled && !runContext.replayMissed && key !== null
        ? (runContext.journal?.replay(key) ?? null)
        : null
    if (replay !== null) {
      state.markReplayedAgent(
        typeof callOptions?.model === "string" ? callOptions.model : "unknown"
      )
      return cloneJSONValue(replay.result, "replayed agent result")
    }
    if (runContext.resumeEnabled && key !== null) {
      runContext.replayMissed = true
    }
    const started =
      key === null || runContext.journal === null
        ? Promise.resolve()
        : runContext.journal.appendStarted({ agentId, key })
    return state.scheduleAgent(async () => {
      await started
      let result: JSONValue
      try {
        result = await runLiveAgent(prompt, callOptions, agentId)
      } catch (error) {
        if (!(error instanceof AgentExecutionError)) {
          throw error
        }
        failures.push({
          agentId,
          index: Math.trunc(
            Number(agentId.match(AGENT_ORDINAL_PATTERN)?.groups?.ordinal ?? "0")
          ),
          kind: "agent",
          message: error.message
        })
        return null
      }
      if (key !== null && runContext.journal !== null) {
        await runContext.journal.appendResult({
          agentId,
          key,
          result: cloneJSONValue(result, "agent result")
        })
      }
      return result
    })
  }

  const agent = makeSafeHostFunction(
    async (prompt: unknown, rawOptions?: unknown) => {
      if (typeof prompt !== "string") {
        throw new TypeError("agent() prompt must be a string")
      }
      let agentOptions: JSONObject | undefined
      if (rawOptions !== undefined) {
        if (!isPlainJSONObject(rawOptions)) {
          throw new TypeError("agent() options must be a plain object")
        }
        agentOptions = cloneJSONValue(rawOptions, "agent options") as JSONObject
      }
      const journalOptions = agentOptions
      let callOptions = agentOptions
      if (callOptions === undefined && currentPhase !== null) {
        callOptions = { phase: currentPhase }
      } else if (
        callOptions !== undefined &&
        callOptions.phase === undefined &&
        currentPhase !== null
      ) {
        callOptions = { ...callOptions, phase: currentPhase }
      }
      const result = await runAgent(prompt, journalOptions, callOptions)
      return marshal(result, "agent result")
    },
    createError
  )

  const runWorkflow = async (
    reference: WorkflowReference,
    childArgs: JSONValue | undefined
  ): Promise<JSONValue> => {
    if (depth >= state.caps.maxWorkflowDepth) {
      throw new Error(NESTING_ERROR)
    }
    if (options.workflow) {
      return options.workflow(reference, childArgs)
    }
    const child = await loadReferencedWorkflow(
      reference,
      fileName,
      runContext.workflowDirectory
    )
    const childExecution = await executeWorkflow(
      child.loaded,
      childArgs,
      child.fileName,
      depth + 1,
      runContext
    )
    failures.push(...childExecution.failures)
    return childExecution.result
  }
  const workflow = makeSafeHostFunction(
    async (rawReference: unknown, rawArgs?: unknown) => {
      if (
        typeof rawReference !== "string" &&
        !isPlainJSONObject(rawReference)
      ) {
        throw new TypeError(
          "workflow() reference must be a name or { scriptPath } object"
        )
      }
      if (
        isPlainJSONObject(rawReference) &&
        typeof rawReference.scriptPath !== "string"
      ) {
        throw new TypeError("workflow() reference.scriptPath must be a string")
      }
      const reference = cloneJSONValue(
        rawReference,
        "workflow reference"
      ) as WorkflowReference
      const childArgs =
        rawArgs === undefined
          ? undefined
          : cloneJSONValue(rawArgs, "workflow args")
      const result = await runWorkflow(reference, childArgs)
      return marshal(result === undefined ? null : result, "workflow result")
    },
    createError
  )

  const phase = makeSafeHostFunction((title: unknown) => {
    if (typeof title !== "string") {
      throw new TypeError("phase() title must be a string")
    }
    currentPhase = title
    const configured = loaded.meta.phases?.find(
      (entry) => entry.title === title
    )
    const event = {
      detail: configured?.detail ?? null,
      title,
      type: "phase" as const
    }
    events.push(event)
    options.onWorkflowEvent?.({ depth, event, fileName })
  }, createError)

  const log = makeSafeHostFunction((message: unknown) => {
    if (typeof message !== "string") {
      throw new TypeError("log() message must be a string")
    }
    const event = { message, type: "log" as const }
    events.push(event)
    options.onWorkflowEvent?.({ depth, event, fileName })
  }, createError)

  const consoleLog = makeSafeHostFunction((...values: unknown[]) => {
    const message = values
      .map((entry) => {
        if (typeof entry === "string") {
          return entry
        }
        if (entry !== null && typeof entry === "object") {
          try {
            return JSON.stringify(entry)
          } catch {
            return String(entry)
          }
        }
        return String(entry)
      })
      .join(" ")
    const event = { message, type: "log" as const }
    events.push(event)
    options.onWorkflowEvent?.({ depth, event, fileName })
  }, createError)

  const assertCollection = (
    name: string,
    collection: unknown
  ): collection is unknown[] => {
    if (!Array.isArray(collection)) {
      throw new TypeError(`${name}() requires an array`)
    }
    if (collection.length > state.caps.maxBoundaryItems) {
      throw new RangeError(
        `array length ${collection.length} exceeds the maximum of ${state.caps.maxBoundaryItems} supported across the workflow VM boundary`
      )
    }
    return true
  }

  const runParallelSlot = async (
    thunk: unknown,
    index: number
  ): Promise<JSONValue> => {
    try {
      // Thunks start on a later microtask, never synchronously inside parallel().
      await Promise.resolve()
      if (typeof thunk !== "function") {
        throw new TypeError("parallel() entries must be thunks")
      }
      const slotValue = await (thunk as () => unknown)()
      return marshal(
        slotValue === undefined ? null : (slotValue as JSONValue),
        `parallel[${index}]`
      )
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        (error as { name?: unknown }).name === "WorkflowCanceledError"
      ) {
        throw error
      }
      failures.push({
        index,
        kind: "parallel",
        message: describeError(error)
      })
      return null
    }
  }

  const parallel = makeSafeHostFunction((thunks: unknown) => {
    assertCollection("parallel", thunks)
    const slots = (thunks as unknown[]).map((thunk, index) =>
      runParallelSlot(thunk, index)
    )
    return Promise.all(slots).then((results) =>
      marshal(results, "parallel result")
    )
  }, createError)

  const pipeline = makeSafeHostFunction(
    (items: unknown, ...stages: unknown[]) => {
      assertCollection("pipeline", items)
      const itemList = items as unknown[]
      const runStages = async (
        original: unknown,
        index: number,
        previous: unknown,
        stage: number
      ): Promise<JSONValue> => {
        if (stage >= stages.length) {
          return marshal(
            previous === undefined ? null : (previous as JSONValue),
            `pipeline[${index}]`
          )
        }
        try {
          const stageFunction = stages[stage]
          if (typeof stageFunction !== "function") {
            throw new TypeError("pipeline() stages must be functions")
          }
          const next = await (
            stageFunction as (
              previous: unknown,
              original: unknown,
              index: number
            ) => unknown
          )(previous, original, index)
          return runStages(original, index, next, stage + 1)
        } catch (error) {
          if (
            typeof error === "object" &&
            error !== null &&
            (error as { name?: unknown }).name === "WorkflowCanceledError"
          ) {
            throw error
          }
          failures.push({
            index,
            kind: "pipeline",
            message: describeError(error),
            stage
          })
          return null
        }
      }
      const results = itemList.map((item, index) =>
        runStages(item, index, item, 0)
      )
      return Promise.all(results).then((values) =>
        marshal(values, "pipeline result")
      )
    },
    createError
  )

  contextRecord.__workflowBindings = {
    agent,
    budget,
    clearTimeout,
    consoleLog,
    log,
    parallel,
    phase,
    pipeline,
    setTimeout,
    workflow
  }
  runInContext(
    `
    (() => {
      const host = __workflowBindings
      globalThis.agent = async (...values) => host.agent(...values)
      globalThis.parallel = async (...values) => host.parallel(...values)
      globalThis.pipeline = async (...values) => host.pipeline(...values)
      globalThis.phase = (...values) => host.phase(...values)
      globalThis.log = (...values) => host.log(...values)
      const consoleMethod = (...values) => host.consoleLog(...values)
      globalThis.console = Object.freeze(Object.assign(Object.create(null), {
        log: consoleMethod,
        info: consoleMethod,
        warn: consoleMethod,
        error: consoleMethod,
        debug: consoleMethod,
      }))
      globalThis.setTimeout = (...values) => host.setTimeout(...values)
      globalThis.clearTimeout = (...values) => host.clearTimeout(...values)
      globalThis.workflow = async (...values) => host.workflow(...values)
      globalThis.budget = Object.freeze(Object.assign(Object.create(null), {
        total: host.budget.total,
        spent: () => host.budget.spent(),
        remaining: () => host.budget.remaining(),
      }))
      delete globalThis.__workflowBindings
    })()
  `,
    context,
    { filename: `${fileName}:bindings` }
  )
  contextRecord.__workflowBindings = undefined

  let script: Script
  try {
    script = new Script(
      `(async function __workflowBody() {\n"use strict";\n${loaded.body}\n})()`,
      { filename: fileName }
    )
  } catch (error) {
    throw new WorkflowLoadError(`${fileName}: ${describeError(error)}`, {
      cause: error
    })
  }

  const value = await script.runInContext(context)
  return {
    events,
    failures,
    meta: loaded.meta,
    result: cloneJSONValue(
      value === undefined ? null : value,
      "workflow result"
    )
  }
}

const loadReferencedWorkflow = async (
  reference: WorkflowReference,
  currentFileName: string,
  workflowDirectory: string
): Promise<{ loaded: LoadedWorkflowScript; fileName: string }> => {
  if (typeof reference === "string") {
    const entries = await readdir(workflowDirectory, {
      withFileTypes: true
    }).catch(() => [])
    const names = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
      .map((entry) => entry.name)
      .toSorted()
    const workflows = await Promise.all(
      names.map(async (name) => {
        const fileName = nodePath.resolve(workflowDirectory, name)
        return {
          fileName,
          loaded: parseWorkflowScript(
            await readFile(fileName, "utf-8"),
            fileName
          )
        }
      })
    )
    const available: string[] = []
    for (const { fileName, loaded } of workflows) {
      available.push(loaded.meta.name)
      if (loaded.meta.name === reference) {
        return { fileName, loaded }
      }
    }
    throw new Error(
      `workflow(${JSON.stringify(reference)}): no workflow with that name. Available: ${available.join(", ")}`
    )
  }
  const fileName = nodePath.isAbsolute(reference.scriptPath)
    ? reference.scriptPath
    : nodePath.resolve(nodePath.dirname(currentFileName), reference.scriptPath)
  return {
    fileName,
    loaded: parseWorkflowScript(await readFile(fileName, "utf-8"), fileName)
  }
}

const waitForCancellation = <T>(
  promise: Promise<T>,
  signal: AbortSignal
): Promise<T> => {
  if (signal.aborted) {
    throw new WorkflowCanceledError()
  }
  const cancellable = Promise.withResolvers<T>()
  const onAbort = () => cancellable.reject(new WorkflowCanceledError())
  signal.addEventListener("abort", onAbort, { once: true })
  const settle = async () => {
    let value: T
    try {
      value = await promise
    } catch (error) {
      signal.removeEventListener("abort", onAbort)
      cancellable.reject(error)
      return
    }
    signal.removeEventListener("abort", onAbort)
    cancellable.resolve(value)
  }
  void settle()
  return cancellable.promise
}

const extractOutputTokens = (
  usage: AppServerJSONValue | null | undefined
): number => {
  if (usage === null || usage === undefined || typeof usage !== "object") {
    return 0
  }
  if (Array.isArray(usage)) {
    return 0
  }
  const { total } = usage
  const nested =
    total !== null && typeof total === "object" && !Array.isArray(total)
      ? total
      : undefined
  return (
    readUsageTokenField(usage, nested, "outputTokens", "output_tokens") +
    readUsageTokenField(
      usage,
      nested,
      "reasoningOutputTokens",
      "reasoning_output_tokens"
    )
  )
}

const readUsageTokenField = (
  usage: Record<string, AppServerJSONValue>,
  nested: Record<string, AppServerJSONValue> | undefined,
  camelCase: string,
  snakeCase: string
): number => {
  for (const value of [
    usage[camelCase],
    usage[snakeCase],
    nested?.[camelCase],
    nested?.[snakeCase]
  ]) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return value
    }
  }
  return 0
}
