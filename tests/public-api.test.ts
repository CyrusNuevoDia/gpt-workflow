import { expect, test } from "bun:test"

import * as api from "../src/index.js"

test("publishes only the deliberate runtime and App Server values", () => {
  expect(Object.keys(api).toSorted()).toEqual([
    "AppServerClient",
    "AppServerError",
    "AppServerModelError",
    "AppServerProcessError",
    "AppServerProtocolError",
    "AppServerRemoteError",
    "AppServerResultError",
    "AppServerTimeoutError",
    "AppServerTurnError",
    "BUILTIN_AGENT_DEFINITIONS",
    "JSONBoundaryError",
    "REQUIRED_APP_SERVER_MODELS",
    "WorkflowLoadError",
    "listRunSummaries",
    "parseWorkflowJournalEntry",
    "parseWorkflowScript",
    "readRunStatus",
    "resolveAgentType",
    "runWorkflowScript"
  ])
})
