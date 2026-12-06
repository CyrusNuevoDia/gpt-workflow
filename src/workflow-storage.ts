import type { Dirent } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

const SAFE_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/u

export type StoredWorkflowRun = {
  directory: string
  runId: string
  workflowName: string
}

export const resolveCodexHome = (): string => {
  const configured = process.env.CODEX_HOME
  return path.resolve(
    configured === undefined || configured.length === 0
      ? path.join(homedir(), ".codex")
      : configured
  )
}

export const encodeProjectPath = (projectDirectory: string): string => {
  const encoded = path
    .resolve(projectDirectory)
    .replaceAll("\\", "/")
    .replaceAll(":", "-")
    .replaceAll("/", "-")
  return encoded.startsWith("-") ? encoded : `-${encoded}`
}

export const projectWorkflowsDirectory = (projectDirectory: string): string =>
  path.join(
    resolveCodexHome(),
    "projects",
    encodeProjectPath(projectDirectory),
    "workflows"
  )

export const isSafePathSegment = (value: string): boolean =>
  SAFE_PATH_SEGMENT_PATTERN.test(value) && value !== "." && value !== ".."

export const assertSafePathSegment = (value: string, name: string): void => {
  if (!isSafePathSegment(value)) {
    throw new TypeError(
      `${name} must contain only letters, numbers, periods, underscores, and hyphens, and must not be . or ..`
    )
  }
}

export const workflowRunsDirectory = (
  projectDirectory: string,
  workflowName: string
): string => {
  assertSafePathSegment(workflowName, "workflow name")
  return path.join(
    projectWorkflowsDirectory(projectDirectory),
    workflowName,
    "runs"
  )
}

export const workflowRunDirectory = (
  projectDirectory: string,
  workflowName: string,
  runId: string
): string => {
  assertSafePathSegment(runId, "run ID")
  return path.join(workflowRunsDirectory(projectDirectory, workflowName), runId)
}

const isMissingFile = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  error.code === "ENOENT"

const readDirectories = async (
  directory: string
): Promise<Dirent<string>[]> => {
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory())
  } catch (error) {
    if (isMissingFile(error)) {
      return []
    }
    throw error
  }
}

export const isDirectory = async (directory: string): Promise<boolean> => {
  try {
    const stats = await stat(directory)
    return stats.isDirectory()
  } catch (error) {
    if (isMissingFile(error)) {
      return false
    }
    throw error
  }
}

export const findStoredWorkflowRuns = async (
  projectDirectory: string,
  runId: string
): Promise<StoredWorkflowRun[]> => {
  assertSafePathSegment(runId, "run ID")
  const workflowsDirectory = projectWorkflowsDirectory(projectDirectory)
  const workflows = await readDirectories(workflowsDirectory)
  const matches = await Promise.all(
    workflows.map(async ({ name: workflowName }) => {
      if (!isSafePathSegment(workflowName)) {
        return null
      }
      const directory = workflowRunDirectory(
        projectDirectory,
        workflowName,
        runId
      )
      return (await isDirectory(directory))
        ? { directory, runId, workflowName }
        : null
    })
  )
  return matches.filter((match) => match !== null)
}

export const listStoredWorkflowRuns = async (
  projectDirectory: string
): Promise<StoredWorkflowRun[]> => {
  const workflows = await readDirectories(
    projectWorkflowsDirectory(projectDirectory)
  )
  const grouped = await Promise.all(
    workflows.map(async ({ name: workflowName }) => {
      if (!isSafePathSegment(workflowName)) {
        return []
      }
      const runs = await readDirectories(
        workflowRunsDirectory(projectDirectory, workflowName)
      )
      return runs
        .filter(({ name: runId }) => isSafePathSegment(runId))
        .map(({ name: runId }) => ({
          directory: workflowRunDirectory(
            projectDirectory,
            workflowName,
            runId
          ),
          runId,
          workflowName
        }))
    })
  )
  return grouped.flat()
}
