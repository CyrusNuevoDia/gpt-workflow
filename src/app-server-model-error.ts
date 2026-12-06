import { AppServerError } from "./app-server-error.js"

export class AppServerModelError extends AppServerError {
  constructor(message: string) {
    super(message)
    this.name = "AppServerModelError"
  }
}
