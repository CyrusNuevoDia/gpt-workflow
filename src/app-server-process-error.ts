import { AppServerError } from "./app-server-error.js"

export class AppServerProcessError extends AppServerError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "AppServerProcessError"
  }
}
