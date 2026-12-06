export class WorkflowCanceledError extends Error {
  constructor() {
    super("workflow run was cancelled")
    this.name = "WorkflowCanceledError"
  }
}
