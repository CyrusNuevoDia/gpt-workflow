import type { AppServerNormalizedEvent } from "./app-server.js"

export class AsyncEventBuffer implements AsyncIterable<AppServerNormalizedEvent> {
  private readonly pending: ((
    result: IteratorResult<AppServerNormalizedEvent>
  ) => void)[] = []
  private readonly queue: AppServerNormalizedEvent[] = []
  private readonly values: AppServerNormalizedEvent[] = []
  private closed = false

  get history(): readonly AppServerNormalizedEvent[] {
    return this.values
  }

  push(event: AppServerNormalizedEvent): void {
    if (this.closed) {
      return
    }
    const waiter = this.pending.shift()
    if (waiter) {
      waiter({ done: false, value: event })
    } else {
      this.queue.push(event)
    }
    this.values.push(event)
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    while (this.pending.length > 0) {
      this.pending.shift()?.({ done: true, value: undefined })
    }
  }

  next(): Promise<IteratorResult<AppServerNormalizedEvent>> {
    const value = this.queue.shift()
    if (value) {
      return Promise.resolve({ done: false, value })
    }
    if (this.closed) {
      return Promise.resolve({ done: true, value: undefined })
    }
    const { promise, resolve } =
      Promise.withResolvers<IteratorResult<AppServerNormalizedEvent>>()
    this.pending.push(resolve)
    return promise
  }

  [Symbol.asyncIterator](): AsyncIterator<AppServerNormalizedEvent> {
    return this
  }
}
