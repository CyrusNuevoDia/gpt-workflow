import { WorkflowCanceledError } from "./workflow-state-canceled-error.js"

type ScheduledTask = {
  reject: (error: unknown) => void
  resolve: (value: unknown) => void
  run: () => Promise<unknown>
}

export class AgentQueue {
  private readonly pending: ScheduledTask[] = []
  private readonly limit: number
  private readonly onPeak: (peak: number) => void
  private active = 0
  private peak = 0
  private canceled: WorkflowCanceledError | null = null

  constructor(limit: number, onPeak: (peak: number) => void) {
    this.limit = limit
    this.onPeak = onPeak
  }

  get activeCount(): number {
    return this.active
  }

  schedule<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
    if (this.canceled !== null || signal.aborted) {
      return Promise.reject(this.canceled ?? new WorkflowCanceledError())
    }
    const { promise, reject, resolve } = Promise.withResolvers<T>()
    this.pending.push({
      reject,
      resolve: (value) => resolve(value as T),
      run
    })
    this.drain()
    return promise
  }

  cancel(error: WorkflowCanceledError): void {
    if (this.canceled !== null) {
      return
    }
    this.canceled = error
    while (this.pending.length > 0) {
      this.pending.shift()?.reject(error)
    }
  }

  private drain(): void {
    while (
      this.active < this.limit &&
      this.pending.length > 0 &&
      this.canceled === null
    ) {
      const task = this.pending.shift()
      if (!task) {
        return
      }
      this.active += 1
      this.peak = Math.max(this.peak, this.active)
      this.onPeak(this.peak)
      void this.runTask(task)
    }
  }

  private async runTask(task: ScheduledTask): Promise<void> {
    try {
      // Yield first so run() never executes re-entrantly inside drain().
      await Promise.resolve()
      task.resolve(await task.run())
    } catch (error) {
      task.reject(error)
    } finally {
      this.active -= 1
      this.drain()
    }
  }
}
