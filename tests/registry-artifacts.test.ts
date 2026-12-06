import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import {
  verifyNPMArtifact,
  verifyPyPIArtifacts,
  waitForRegistryArtifacts
} from "../scripts/verify-registry-artifacts.js"

const withDirectory = async (
  run: (directory: string) => Promise<void>
): Promise<void> => {
  const directory = await mkdtemp(path.join(tmpdir(), "gpt-workflow-registry-"))
  try {
    await run(directory)
  } finally {
    await rm(directory, { force: true, recursive: true })
  }
}

test("npm verification requires byte-identical integrity", async () => {
  await withDirectory(async (directory) => {
    const tarball = path.join(directory, "gpt-workflow-1.2.3.tgz")
    const bytes = new TextEncoder().encode("npm artifact")
    await writeFile(tarball, bytes)
    const integrity = `sha512-${new Bun.CryptoHasher("sha512").update(bytes).digest("base64")}`

    await expect(
      verifyNPMArtifact(tarball, JSON.stringify({ dist: { integrity } }))
    ).resolves.toBeUndefined()
    await expect(
      verifyNPMArtifact(
        tarball,
        JSON.stringify({ dist: { integrity: "sha512-wrong" } })
      )
    ).rejects.toThrow("npm artifact mismatch")
  })
})

test("PyPI verification requires the exact wheel and sdist hashes", async () => {
  await withDirectory(async (directory) => {
    await mkdir(path.join(directory, "ignored"))
    const files = [
      ["gpt_workflow-1.2.3-py3-none-any.whl", "wheel"],
      ["gpt_workflow-1.2.3.tar.gz", "sdist"]
    ] as const
    await Promise.all(
      files.map(([name, contents]) =>
        writeFile(path.join(directory, name), contents)
      )
    )
    const urls = files.map(([filename, contents]) => ({
      digests: {
        sha256: new Bun.CryptoHasher("sha256").update(contents).digest("hex")
      },
      filename
    }))

    await expect(
      verifyPyPIArtifacts(directory, JSON.stringify({ urls }))
    ).resolves.toBeUndefined()
    const [wheel] = urls
    if (!wheel) {
      throw new Error("missing wheel fixture")
    }
    wheel.digests.sha256 = "wrong"
    await expect(
      verifyPyPIArtifacts(directory, JSON.stringify({ urls }))
    ).rejects.toThrow("PyPI artifacts differ")
  })
})

test.concurrent.each([200, 503])(
  "post-publish npm verification succeeds after initial HTTP %i",
  async (status) => {
    await withDirectory(async (directory) => {
      const tarball = path.join(directory, "gpt-workflow-1.2.3.tgz")
      await writeFile(tarball, "npm artifact")
      const hash = new Bun.CryptoHasher("sha512")
        .update("npm artifact")
        .digest("base64")
      let initialStatus = status
      using server = Bun.serve({
        fetch: () => {
          if (initialStatus === 503) {
            initialStatus = 200
            return new Response(null, { status: 503 })
          }
          return Response.json({ dist: { integrity: `sha512-${hash}` } })
        },
        hostname: "127.0.0.1",
        port: 0
      })
      await waitForRegistryArtifacts(
        "npm",
        tarball,
        server.url,
        status === 200 ? 1000 : 9000
      )
    })
  },
  10_000
)

test.concurrent("post-publish PyPI verification waits for the second matching file", async () => {
  await withDirectory(async (directory) => {
    const files = [
      { contents: "wheel", filename: "package.whl" },
      { contents: "sdist", filename: "package.tar.gz" }
    ]
    await Promise.all(
      files.map(({ filename, contents }) =>
        writeFile(path.join(directory, filename), contents)
      )
    )
    const urls = files.map(({ filename, contents }) => ({
      digests: {
        sha256: new Bun.CryptoHasher("sha256").update(contents).digest("hex")
      },
      filename
    }))
    let probes = 0
    using server = Bun.serve({
      fetch: () => {
        probes += 1
        return Response.json({ urls: urls.slice(0, probes) })
      },
      hostname: "127.0.0.1",
      port: 0
    })

    const start = performance.now()
    await waitForRegistryArtifacts("pypi", directory, server.url, 9000)
    expect(probes).toBe(2)
    expect(performance.now() - start).toBeGreaterThanOrEqual(4900)
  })
}, 10_000)

test("post-publish verification times out when the release stays absent", async () => {
  await withDirectory(async (directory) => {
    const tarball = path.join(directory, "package.tgz")
    await writeFile(tarball, "npm artifact")
    using server = Bun.serve({
      fetch: () => new Response(null, { status: 404 }),
      hostname: "127.0.0.1",
      port: 0
    })
    await expect(
      waitForRegistryArtifacts("npm", tarball, server.url, 500)
    ).rejects.toThrow("npm artifact verification timed out: HTTP 404")
  })
})

test("post-publish verification fails immediately on a different digest", async () => {
  await withDirectory(async (directory) => {
    const tarball = path.join(directory, "package.tgz")
    await writeFile(tarball, "npm artifact")
    let probes = 0
    using server = Bun.serve({
      fetch: () => {
        probes += 1
        return Response.json({ dist: { integrity: "sha512-wrong" } })
      },
      hostname: "127.0.0.1",
      port: 0
    })
    await expect(
      waitForRegistryArtifacts("npm", tarball, server.url, 9000)
    ).rejects.toThrow("npm artifact mismatch")
    expect(probes).toBe(1)
  })
})

test("post-publish verification bounds the time spent reading the response body", async () => {
  await withDirectory(async (directory) => {
    const tarball = path.join(directory, "package.tgz")
    await writeFile(tarball, "npm artifact")
    using server = Bun.serve({
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("{"))
            }
          })
        ),
      hostname: "127.0.0.1",
      port: 0
    })
    await expect(
      waitForRegistryArtifacts("npm", tarball, server.url, 500)
    ).rejects.toThrow("TimeoutError")
  })
})
