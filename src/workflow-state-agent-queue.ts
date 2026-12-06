import { WorkflowCanceledError } from "./workflow-state-canceled-error.js"

type ScheduledTask = {
  reject: (error: unknown) => void
  resolve: (value: unknown) => void
  run: () => Promise<unknown>
}

// Settles exactly like `async () => run()` would: a synchronous throw rejects,
// and a returned promise is adopted as a thenable (two extra microtasks), which
// keeps queue release ordering identical to the original implementation.
const callAsPromise = <T>(run: () => Promise<T>): Promise<T> => {
  const { promise, reject, resolve } = Promise.withResolvers<T>()
  try {
    resolve(run())
  } catch (error) {
    reject(error)
  }
  return promise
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
      run: () => callAsPromise(run)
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

  // Mirrors the microtask timing of the former
  // `Promise.resolve().then(run).then(resolve, reject).finally(release)` chain:
  // run() starts on a later microtask (never re-entrantly inside drain()), and
  // the slot is released one microtask after settling, so the caller's
  // continuation still observes it as held.
  private async runTask(task: ScheduledTask): Promise<void> {
    try {
      task.resolve(await Promise.resolve().then(task.run))
    } catch (error) {
      task.reject(error)
    }
    await Promise.resolve()
    this.active -= 1
    this.drain()
  }
}
