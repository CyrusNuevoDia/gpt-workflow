import { execFile } from "node:child_process"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export type WorkflowWorktree = {
  cleanup: () => Promise<{ removed: boolean; reason?: string }>
  readonly path: string
}

export class WorkflowGitError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "WorkflowGitError"
  }
}

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const git = async (cwd: string, args: string[]): Promise<string> => {
  try {
    const result = await execFileAsync("git", ["-C", cwd, ...args], {
      encoding: "utf-8"
    })
    return result.stdout.trim()
  } catch (error) {
    throw new WorkflowGitError(describeError(error), { cause: error })
  }
}

const safeName = (value: string): string =>
  // Replace per UTF-16 unit: u-mode matches a surrogate pair as one character.
  value.replaceAll(/[^A-Za-z0-9._-]/gu, (character) =>
    "_".repeat(character.length)
  )

export const createWorkflowWorktree = async (
  cwd: string,
  workflowRunId: string,
  index: number
): Promise<WorkflowWorktree> => {
  const repository = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(
    (error: unknown) => {
      throw new WorkflowGitError(
        'Failed to resolve base branch "HEAD": git rev-parse failed',
        { cause: error }
      )
    }
  )
  await git(repository, ["rev-parse", "HEAD"]).catch((error: unknown) => {
    throw new WorkflowGitError(
      'Failed to resolve base branch "HEAD": git rev-parse failed',
      { cause: error }
    )
  })

  const worktreePath = path.resolve(
    repository,
    ".codex",
    "worktrees",
    `${safeName(workflowRunId)}-${index}`
  )
  await mkdir(path.dirname(worktreePath), { recursive: true })
  await git(repository, ["worktree", "add", "--detach", worktreePath, "HEAD"])
  return {
    cleanup: async () => {
      try {
        const status = await git(worktreePath, [
          "status",
          "--porcelain",
          "--untracked-files=all"
        ])
        if (status.length > 0) {
          return { reason: "worktree is dirty", removed: false }
        }
        await git(repository, ["worktree", "remove", worktreePath])
        return { removed: true }
      } catch (error) {
        return { reason: describeError(error), removed: false }
      }
    },
    path: worktreePath
  }
}
