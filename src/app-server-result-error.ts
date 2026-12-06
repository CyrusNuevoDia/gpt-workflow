import { AppServerError } from "./app-server-error.js"

export class AppServerResultError extends AppServerError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "AppServerResultError"
  }
}
