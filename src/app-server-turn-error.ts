import { AppServerError } from "./app-server-error.js"

export class AppServerTurnError extends AppServerError {
  readonly status: string

  constructor(status: string, message: string) {
    super(message)
    this.name = "AppServerTurnError"
    this.status = status
  }
}
