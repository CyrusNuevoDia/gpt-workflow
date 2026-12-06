import { AppServerError } from "./app-server-error.js"

export class AppServerRemoteError extends AppServerError {
  readonly code: number | string | undefined

  constructor(message: string, code?: number | string) {
    super(message)
    this.name = "AppServerRemoteError"
    this.code = code
  }
}
