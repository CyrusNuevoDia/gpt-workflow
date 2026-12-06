import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import {
  checkPythonVersion,
  syncPythonVersion
} from "../scripts/sync-python-version.js"

const withRepository = async (
  run: (repository: string) => Promise<void>
): Promise<void> => {
  const repository = await mkdtemp(path.join(tmpdir(), "gpt-workflow-version-"))
  const sdk = path.join(repository, "sdks/python")
  await mkdir(path.join(sdk, "src/gpt_workflow"), { recursive: true })
  await mkdir(path.join(sdk, "scripts"), { recursive: true })
  await writeFile(
    path.join(repository, "package.json"),
    JSON.stringify({ name: "gpt-workflow", version: "1.2.3" })
  )
  await writeFile(path.join(sdk, "pyproject.toml"), 'version = "0.0.1"\n')
  await writeFile(
    path.join(sdk, "src/gpt_workflow/_version.py"),
    'VERSION = "0.0.1"\n'
  )
  await writeFile(
    path.join(sdk, "scripts/verify-package.py"),
    'EXPECTED_VERSION = "0.0.1"\n'
  )
  await writeFile(
    path.join(sdk, "uv.lock"),
    '[[package]]\nname = "gpt-workflow"\nversion = "0.0.1"\n'
  )
  try {
    await run(repository)
  } finally {
    await rm(repository, { force: true, recursive: true })
  }
}

const updateLock = async (sdk: string, check: boolean): Promise<void> => {
  const lockPath = path.join(sdk, "uv.lock")
  const source = await readFile(lockPath, "utf-8")
  if (check) {
    if (!source.includes('version = "1.2.3"')) {
      throw new Error("lock drift")
    }
    return
  }
  await writeFile(
    lockPath,
    source.replace('version = "0.0.1"', 'version = "1.2.3"')
  )
}

test("sync updates every Python release version and is idempotent", async () => {
  await withRepository(async (repository) => {
    const first = await syncPythonVersion(repository, updateLock)
    expect(first).toEqual({
      changed: [
        "sdks/python/pyproject.toml",
        "sdks/python/src/gpt_workflow/_version.py",
        "sdks/python/scripts/verify-package.py",
        "sdks/python/uv.lock"
      ],
      version: "1.2.3"
    })
    expect(await syncPythonVersion(repository, updateLock)).toEqual({
      changed: [],
      version: "1.2.3"
    })
    await expect(checkPythonVersion(repository, updateLock)).resolves.toEqual({
      changed: [],
      version: "1.2.3"
    })
  })
})

test("check rejects drift without mutating it", async () => {
  await withRepository(async (repository) => {
    await expect(checkPythonVersion(repository, updateLock)).rejects.toThrow(
      "Python version drift"
    )
    expect(
      await readFile(
        path.join(repository, "sdks/python/pyproject.toml"),
        "utf-8"
      )
    ).toBe('version = "0.0.1"\n')
  })
})

test("sync rejects malformed canonical versions", async () => {
  await withRepository(async (repository) => {
    await writeFile(
      path.join(repository, "package.json"),
      JSON.stringify({ name: "gpt-workflow", version: "latest" })
    )
    await expect(syncPythonVersion(repository, updateLock)).rejects.toThrow(
      "stable x.y.z version"
    )
  })
})
