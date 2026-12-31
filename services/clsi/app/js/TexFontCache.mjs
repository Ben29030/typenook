// Ultraleaf: gives new LuaLaTeX compile containers a ready font database.
//
// luaotfload reads its font names database only from the first writable cache
// directory. For the compile user that is TEXMFVAR inside the container, which
// starts empty, because the database shipped with the image lies in TEXMFSYSVAR
// and was built as root. So every new compile container scanned all fonts of
// the image again before the first page (texlive-full: about 57,000 files,
// 10 s and more). Here the database is built once per image, in a container
// with the same limits as a compile but without project files, and copied into
// each new LuaLaTeX container before it starts. Containers share nothing, each
// one gets its own copy.
import Path from 'node:path'
import crypto from 'node:crypto'
import logger from '@overleaf/logger'
import Docker from 'dockerode'

const dockerode = new Docker()

const BUILD_COMMAND = ['luaotfload-tool', '--update']
const BUILD_TIMEOUT_MS = 5 * 60 * 1000
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024

// `${imageId}:${user}:${texmfVar}` -> { promise, failedAt }
const caches = new Map()

function usesLuaLaTeX(options) {
  const command = options.Cmd || []
  return command.includes('latexmk') && command.includes('-lualatex')
}

function getEnv(env, key) {
  const prefix = `${key}=`
  return (env || [])
    .find(entry => entry.startsWith(prefix))
    ?.slice(prefix.length)
}

// Resolves to the archive and the directory to unpack it in, or null when the
// image does not say where its cache lives or the build failed.
async function prepare(buildOptions) {
  const image = await dockerode.getImage(buildOptions.Image).inspect()
  const texmfVar =
    getEnv(buildOptions.Env, 'TEXMFVAR') ??
    getEnv(image.Config?.Env, 'TEXMFVAR')
  if (!texmfVar || !Path.posix.isAbsolute(texmfVar)) {
    return null
  }

  const key = [image.Id, buildOptions.User, texmfVar].join(':')
  let entry = caches.get(key)
  if (
    !entry ||
    (entry.failedAt && Date.now() - entry.failedAt > RETRY_AFTER_FAILURE_MS)
  ) {
    const newEntry = { failedAt: null }
    newEntry.promise = _build(image.Id, texmfVar, buildOptions).catch(err => {
      newEntry.failedAt = Date.now()
      logger.warn(
        { err, image: buildOptions.Image },
        'could not build font cache for compile containers'
      )
      return null
    })
    caches.set(key, newEntry)
    entry = newEntry
  }

  const archive = await entry.promise
  return archive && { archive, path: Path.posix.dirname(texmfVar) }
}

// Never rejects: without the cache the compile still works, only slower.
async function seedContainer(container, buildOptions) {
  try {
    const cache = await prepare(buildOptions)
    if (cache) {
      await container.putArchive(cache.archive, { path: cache.path })
    }
  } catch (err) {
    logger.warn({ err }, 'could not copy font cache into compile container')
  }
}

async function _build(imageId, texmfVar, buildOptions) {
  const startTime = Date.now()
  const name = `tex-font-cache-${crypto
    .createHash('md5')
    .update(`${imageId}:${buildOptions.User}`)
    .digest('hex')}`
  // a build interrupted by a restart may have left its container behind
  await _remove(dockerode.getContainer(name))

  const container = await dockerode.createContainer({
    ...buildOptions,
    name,
    Image: imageId,
  })
  try {
    await container.start()
    const { StatusCode } = await _waitWithTimeout(container, BUILD_TIMEOUT_MS)
    if (StatusCode !== 0) {
      throw new Error(`font cache build exited with code ${StatusCode}`)
    }
    const stream = await container.getArchive({ path: texmfVar })
    const archive = await _readAll(stream, MAX_ARCHIVE_BYTES)
    logger.info(
      { imageId, bytes: archive.length, timeTaken: Date.now() - startTime },
      'built font cache for compile containers'
    )
    return archive
  } finally {
    await _remove(container)
  }
}

function _waitWithTimeout(container, timeout) {
  let timer
  const timedOut = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      container.kill().catch(() => {})
      reject(new Error('font cache build timed out'))
    }, timeout)
  })
  return Promise.race([container.wait(), timedOut]).finally(() =>
    clearTimeout(timer)
  )
}

async function _readAll(stream, maxBytes) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > maxBytes) {
      throw new Error('font cache archive too large')
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function _remove(container) {
  try {
    await container.remove({ force: true, v: true })
  } catch (err) {
    if (err.statusCode !== 404) {
      logger.warn({ err }, 'could not remove font cache container')
    }
  }
}

export default {
  BUILD_COMMAND,
  BUILD_TIMEOUT_MS,
  RETRY_AFTER_FAILURE_MS,
  usesLuaLaTeX,
  prepare,
  seedContainer,
}
