export class WorkflowCapError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "WorkflowCapError"
  }
}
