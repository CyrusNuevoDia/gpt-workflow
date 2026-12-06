import { readdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

export type AgentDefinition = {
  name: string
  description: string
  developerInstructions: string
  model?: string
  effort?: string
  sandbox?: "read-only" | "workspace-write" | "danger-full-access"
  source: "builtin" | "project" | "personal"
}

export class WorkflowArgumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "WorkflowArgumentError"
  }
}

export const BUILTIN_AGENT_DEFINITIONS = {
  default: {
    description: "General-purpose fallback",
    developerInstructions:
      "General-purpose subagent. Complete the delegated task and return the result.",
    name: "default",
    source: "builtin"
  },
  explorer: {
    description: "Read-heavy repository exploration",
    developerInstructions:
      "Act as a read-only repository exploration agent. Do not edit files. When searching, include hidden and ignored directories where relevant (for example, use fd -H -I). Verify filesystem claims with tools before answering.",
    name: "explorer",
    sandbox: "read-only",
    source: "builtin"
  },
  worker: {
    description: "Execution-focused implementation and fixes",
    developerInstructions:
      "Execution-focused subagent for implementation and fixes. Own the delegated change: make the smallest defensible edit, keep unrelated files untouched, and validate only the behavior you changed.",
    name: "worker",
    sandbox: "workspace-write",
    source: "builtin"
  }
} as const satisfies Record<string, AgentDefinition>

const isNodeError = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && "code" in error

const isSandbox = (
  value: unknown
): value is "read-only" | "workspace-write" | "danger-full-access" =>
  value === "read-only" ||
  value === "workspace-write" ||
  value === "danger-full-access"

const parseAgentDefinition = (
  value: Record<string, unknown>,
  source: "project" | "personal"
): AgentDefinition | null => {
  if (
    typeof value.name !== "string" ||
    typeof value.description !== "string" ||
    typeof value.developer_instructions !== "string"
  ) {
    return null
  }
  const sandbox = isSandbox(value.sandbox_mode) ? value.sandbox_mode : undefined
  return {
    description: value.description,
    developerInstructions: value.developer_instructions,
    name: value.name,
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(typeof value.model_reasoning_effort === "string"
      ? { effort: value.model_reasoning_effort }
      : {}),
    ...(sandbox === undefined ? {} : { sandbox }),
    source
  }
}

const loadAgents = async (
  directory: string,
  source: "project" | "personal"
): Promise<AgentDefinition[]> => {
  let filenames: string[]
  try {
    const entries = await readdir(directory)
    filenames = entries
      .filter((filename) => filename.endsWith(".toml"))
      .toSorted()
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return []
    }
    throw error
  }
  const agents = await Promise.all(
    filenames.map(async (filename) => {
      try {
        const parsed = Bun.TOML.parse(
          await readFile(path.join(directory, filename), "utf-8")
        ) as Record<string, unknown>
        return parseAgentDefinition(parsed, source)
      } catch {
        return null
      }
    })
  )
  return agents.filter((agent): agent is AgentDefinition => agent !== null)
}

export const resolveAgentType = async (
  agentType: string,
  options: { cwd?: string; personalDirectory?: string } = {}
): Promise<AgentDefinition> => {
  const projectDirectory = path.join(
    options.cwd ?? process.cwd(),
    ".codex",
    "agents"
  )
  const personalDirectory =
    options.personalDirectory ?? path.join(homedir(), ".codex", "agents")
  const projectAgents = await loadAgents(projectDirectory, "project")
  const projectMatch = projectAgents.find((agent) => agent.name === agentType)
  if (projectMatch) {
    return projectMatch
  }
  const personalAgents = await loadAgents(personalDirectory, "personal")
  const personalMatch = personalAgents.find((agent) => agent.name === agentType)
  if (personalMatch) {
    return personalMatch
  }
  const customAgents = [...projectAgents, ...personalAgents]
  const builtin =
    BUILTIN_AGENT_DEFINITIONS[
      agentType as keyof typeof BUILTIN_AGENT_DEFINITIONS
    ]
  if (builtin) {
    return builtin
  }
  const available = [
    ...new Set([
      ...Object.keys(BUILTIN_AGENT_DEFINITIONS),
      ...customAgents.map((agent) => agent.name)
    ])
  ].toSorted()
  throw new WorkflowArgumentError(
    `unknown agent type "${agentType}"; available agent types: ${available.join(", ")}`
  )
}
