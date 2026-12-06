import { AppServerError } from "./app-server-error.js"

export class AppServerTimeoutError extends AppServerError {
  constructor(message: string) {
    super(message)
    this.name = "AppServerTimeoutError"
  }
}
