import { WorkflowCapError } from "./workflow-state-cap-error.js"

export class WorkflowBudgetExceededError extends WorkflowCapError {
  constructor(message: string) {
    super(message)
    this.name = "WorkflowBudgetExceededError"
  }
}
