import type { ValidateFunction } from "ajv"

import type { AsyncEventBuffer } from "./app-server-event-buffer.js"
import { AppServerTurnError } from "./app-server-turn-error.js"
import type {
  AppServerAgentCall,
  AppServerAgentHandle,
  AppServerJSONObject,
  AppServerJSONValue,
  AppServerNormalizedEvent,
  AppServerNormalizedEventListener,
  AppServerSteerResult,
  AppServerTextInput
} from "./app-server.js"

export type AgentExecutionState =
  | "starting"
  | "active"
  | "interrupting"
  | "completed"
  | "failed"

export type AgentExecution = {
  readonly agentId: string
  readonly approvalPolicy: string
  readonly completedItems: { id: string; text: string }[]
  readonly cwd: string | undefined
  readonly developerInstructions: string
  readonly eventBuffer: AsyncEventBuffer
  readonly eventListeners: Set<AppServerNormalizedEventListener>
  readonly eventSink: AppServerNormalizedEventListener | undefined
  readonly eventTimestamp: () => number
  readonly effort: string | undefined
  interruptPromise: Promise<void> | null
  readonly itemIds: string[]
  readonly label: string | null
  readonly phase: string | null
  rejectResult: (error: unknown) => void
  readonly requestedModel: string
  resolvedModel: string | null
  resolveResult: (call: AppServerAgentCall) => void
  resultPromise: Promise<AppServerAgentCall>
  readonly schema: AppServerJSONObject | undefined
  readonly schemaValidator: ValidateFunction | undefined
  readonly sandbox: "read-only" | "workspace-write" | "danger-full-access"
  settled: boolean
  state: AgentExecutionState
  terminalError: string | null
  terminalStatus: string | null
  readonly threadId: string
  structuredOutputRetries: number
  turnTimeout: ReturnType<typeof setTimeout> | null
  turnId: string | null
  turnStartedEmitted: boolean
  usage: AppServerJSONValue | null
  readonly workflowRunId: string
}

export class AgentHandle implements AppServerAgentHandle {
  private readonly execution: AgentExecution
  private readonly steerCall: (
    execution: AgentExecution,
    input: string | readonly AppServerTextInput[],
    expectedTurnId?: string
  ) => Promise<AppServerSteerResult>
  private readonly interruptCall: (execution: AgentExecution) => Promise<void>

  constructor(
    execution: AgentExecution,
    steerCall: (
      execution: AgentExecution,
      input: string | readonly AppServerTextInput[],
      expectedTurnId?: string
    ) => Promise<AppServerSteerResult>,
    interruptCall: (execution: AgentExecution) => Promise<void>
  ) {
    this.execution = execution
    this.steerCall = steerCall
    this.interruptCall = interruptCall
  }

  get workflowRunId(): string {
    return this.execution.workflowRunId
  }
  get agentId(): string {
    return this.execution.agentId
  }
  get label(): string | null {
    return this.execution.label
  }
  get phase(): string | null {
    return this.execution.phase
  }
  get requestedModel(): string {
    return this.execution.requestedModel
  }
  get resolvedModel(): string {
    return this.execution.resolvedModel ?? this.execution.requestedModel
  }
  get threadId(): string {
    return this.execution.threadId
  }
  get turnId(): string {
    if (this.execution.turnId === null) {
      throw new AppServerTurnError("starting", "agent turn is not active yet")
    }
    return this.execution.turnId
  }
  get events(): AsyncIterable<AppServerNormalizedEvent> {
    return this.execution.eventBuffer
  }
  get eventLog(): readonly AppServerNormalizedEvent[] {
    return this.execution.eventBuffer.history
  }

  subscribe(listener: AppServerNormalizedEventListener): () => void {
    for (const event of this.execution.eventBuffer.history) {
      listener(event)
    }
    if (
      this.execution.state === "completed" ||
      this.execution.state === "failed"
    ) {
      return () => {
        /* empty */
      }
    }
    this.execution.eventListeners.add(listener)
    return () => this.execution.eventListeners.delete(listener)
  }

  steer(
    input: string | readonly AppServerTextInput[],
    expectedTurnId?: string
  ): Promise<AppServerSteerResult> {
    return this.steerCall(this.execution, input, expectedTurnId)
  }

  interrupt(): Promise<void> {
    return this.interruptCall(this.execution)
  }

  result(): Promise<AppServerAgentCall> {
    return this.execution.resultPromise
  }
}
