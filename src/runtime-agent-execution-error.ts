export const describeError = (error: unknown): string => {
  if (typeof error === "object" && error !== null) {
    const { message } = error as { message?: unknown }
    if (typeof message === "string") {
      return message
    }
  }
  if (typeof error === "string") {
    return error
  }
  return String(error)
}

export class AgentExecutionError extends Error {
  constructor(error: unknown, options: ErrorOptions) {
    super(describeError(error), options)
    this.name = "AgentExecutionError"
  }
}
