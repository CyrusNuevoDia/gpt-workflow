import { AppServerError } from "./app-server-error.js"

export class AppServerProtocolError extends AppServerError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "AppServerProtocolError"
  }
}
