export class AsyncQueue<T> {
  private readonly values: T[] = []
  private readonly waiters: ((result: IteratorResult<T>) => void)[] = []
  private ended = false

  next(): Promise<IteratorResult<T>> {
    const value = this.values.shift()
    if (value !== undefined) {
      return Promise.resolve({ done: false, value })
    }
    if (this.ended) {
      return Promise.resolve({ done: true, value: undefined })
    }
    const waiter = Promise.withResolvers<IteratorResult<T>>()
    this.waiters.push(waiter.resolve)
    return waiter.promise
  }

  push(value: T): void {
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter({ done: false, value })
    } else {
      this.values.push(value)
    }
  }

  end(): void {
    this.ended = true
    while (this.waiters.length > 0) {
      this.waiters.shift()?.({ done: true, value: undefined })
    }
  }
}
