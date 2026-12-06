import { readdir, readFile } from "node:fs/promises"
import path from "node:path"

type Registry = "npm" | "pypi"
type CheckArtifacts = (registryJSON: string) => "complete" | "pending"

const verificationTimeoutMS = 300_000
const requestTimeoutMS = 10_000

const loadNPMArtifact = async (tarball: string): Promise<CheckArtifacts> => {
  const hash = new Bun.CryptoHasher("sha512")
    .update(await readFile(tarball))
    .digest("base64")
  const local = `sha512-${hash}`
  return (registryJSON) => {
    const remote = JSON.parse(registryJSON) as {
      dist?: { integrity?: unknown }
    }
    const integrity = remote.dist?.integrity
    if (typeof integrity !== "string") {
      throw new TypeError("npm registry response omitted dist.integrity")
    }
    if (local !== integrity) {
      throw new Error(
        `npm artifact mismatch for ${path.basename(tarball)}: local=${local} remote=${integrity}`
      )
    }
    return "complete"
  }
}

const loadPyPIArtifacts = async (
  directory: string
): Promise<CheckArtifacts> => {
  const names = await readdir(directory)
  const wheels = names.filter((name) => name.endsWith(".whl"))
  const sdists = names.filter((name) => name.endsWith(".tar.gz"))
  if (wheels.length !== 1 || sdists.length !== 1) {
    throw new Error(
      `expected one wheel and one sdist, found ${[...wheels, ...sdists].join(",")}`
    )
  }
  const local = new Map(
    await Promise.all(
      [...wheels, ...sdists].map(
        async (name) =>
          [
            name,
            new Bun.CryptoHasher("sha256")
              .update(await readFile(path.join(directory, name)))
              .digest("hex")
          ] as const
      )
    )
  )
  return (registryJSON) => {
    const response = JSON.parse(registryJSON) as { urls?: unknown } | null
    if (!Array.isArray(response?.urls)) {
      throw new TypeError("PyPI registry response omitted urls")
    }
    const seen = new Set<string>()
    for (const value of response.urls as (null | {
      digests?: { sha256?: unknown }
      filename?: unknown
    })[]) {
      const filename = value?.filename
      const sha256 = value?.digests?.sha256
      if (typeof filename !== "string" || typeof sha256 !== "string") {
        throw new TypeError(
          "PyPI registry response contained invalid file metadata"
        )
      }
      if (seen.has(filename) || local.get(filename) !== sha256) {
        throw new Error(
          `PyPI artifacts differ for ${filename}: local=${local.get(filename)} remote=${sha256}`
        )
      }
      seen.add(filename)
    }
    return seen.size === local.size ? "complete" : "pending"
  }
}

export const verifyNPMArtifact = async (
  tarball: string,
  registryJSON: string
): Promise<void> => {
  const check = await loadNPMArtifact(tarball)
  check(registryJSON)
}

export const verifyPyPIArtifacts = async (
  directory: string,
  registryJSON: string
): Promise<void> => {
  const check = await loadPyPIArtifacts(directory)
  if (check(registryJSON) === "pending") {
    throw new Error("PyPI registry response is missing expected artifacts")
  }
}

const fetchRegistry = async (
  registryURL: URL,
  timeoutMS: number
): Promise<
  | { kind: "response"; status: number; body: string }
  | { kind: "failure"; message: string }
> => {
  try {
    const response = await fetch(registryURL, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMS)
    })
    if (response.status === 200) {
      return { body: await response.text(), kind: "response", status: 200 }
    }
    await response.body?.cancel()
    return { body: "", kind: "response", status: response.status }
  } catch (error) {
    return { kind: "failure", message: String(error) }
  }
}

export const waitForRegistryArtifacts = async (
  registry: Registry,
  artifact: string,
  registryURL: URL,
  timeoutMS: number
): Promise<void> => {
  const check =
    registry === "npm"
      ? await loadNPMArtifact(artifact)
      : await loadPyPIArtifacts(artifact)
  const deadline = performance.now() + timeoutMS
  let intervalMS = 5000
  let lastObservation = "no response"
  while (performance.now() < deadline) {
    const remainingMS = Math.max(1, Math.floor(deadline - performance.now()))
    // oxlint-disable-next-line no-await-in-loop -- Each probe depends on the outcome of the previous one.
    const result = await fetchRegistry(
      registryURL,
      Math.min(remainingMS, requestTimeoutMS)
    )
    if (result.kind === "failure") {
      lastObservation = result.message
    } else if (result.status === 200) {
      if (check(result.body) === "complete") {
        if (performance.now() < deadline) {
          return
        }
        lastObservation = "matching response arrived after the deadline"
        break
      }
      lastObservation = "registry response is missing expected artifacts"
    } else if (
      result.status === 404 ||
      result.status === 429 ||
      result.status >= 500
    ) {
      lastObservation = `HTTP ${result.status}`
    } else {
      throw new Error(`${registry} registry returned HTTP ${result.status}`)
    }
    const waitMS = Math.min(intervalMS, deadline - performance.now())
    if (waitMS > 0) {
      console.log(`${registry} verification pending (${lastObservation})`)
      // oxlint-disable-next-line no-await-in-loop -- polling backs off between probes
      await Bun.sleep(Math.ceil(waitMS))
    }
    intervalMS = Math.min(2 * intervalMS, 60_000)
  }
  throw new Error(
    `${registry} artifact verification timed out: ${lastObservation}`
  )
}

const main = async (): Promise<void> => {
  const [registry, artifact, response, mode] = process.argv.slice(2)
  if (
    !(artifact && response) ||
    (registry !== "npm" && registry !== "pypi") ||
    (mode !== undefined && mode !== "--wait")
  ) {
    throw new Error(
      "Usage: bun scripts/verify-registry-artifacts.ts <npm|pypi> <artifact> <registry.json|registry URL> [--wait]"
    )
  }
  if (mode === "--wait") {
    await waitForRegistryArtifacts(
      registry,
      path.resolve(artifact),
      new URL(response),
      verificationTimeoutMS
    )
  } else {
    const registryJSON = await readFile(path.resolve(response), "utf-8")
    await (registry === "npm"
      ? verifyNPMArtifact(path.resolve(artifact), registryJSON)
      : verifyPyPIArtifacts(path.resolve(artifact), registryJSON))
  }
  console.log(`${registry} artifact verification: PASS`)
}

if (import.meta.main) {
  try {
    await main()
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
