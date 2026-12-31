import { vi, expect, describe, beforeEach, afterEach, it } from 'vitest'
import sinon from 'sinon'
import Path from 'node:path'
import { Readable } from 'node:stream'

const modulePath = Path.join(
  import.meta.dirname,
  '../../../app/js/TexFontCache'
)

describe('TexFontCache', () => {
  beforeEach(async ctx => {
    ctx.archive = Buffer.from('font cache archive')
    ctx.imageInfo = {
      Id: 'sha256:image-1',
      Config: { Env: ['PATH=/usr/bin', 'TEXMFVAR=/tmp/texmf-var'] },
    }
    ctx.image = {
      inspect: sinon.stub().callsFake(async () => ctx.imageInfo),
    }
    ctx.buildContainer = {
      start: sinon.stub().resolves(),
      wait: sinon.stub().resolves({ StatusCode: 0 }),
      kill: sinon.stub().resolves(),
      getArchive: sinon
        .stub()
        .callsFake(async () => Readable.from([ctx.archive])),
      remove: sinon.stub().resolves(),
    }
    const notFound = new Error('no such container')
    notFound.statusCode = 404
    ctx.leftoverContainer = { remove: sinon.stub().rejects(notFound) }

    ctx.Docker = class Docker {}
    ctx.Docker.prototype.getImage = sinon.stub().returns(ctx.image)
    ctx.Docker.prototype.getContainer = sinon
      .stub()
      .returns(ctx.leftoverContainer)
    ctx.Docker.prototype.createContainer = sinon
      .stub()
      .resolves(ctx.buildContainer)
    ctx.createContainer = ctx.Docker.prototype.createContainer

    vi.doMock('dockerode', () => ({ default: ctx.Docker }))

    ctx.TexFontCache = (await import(modulePath)).default

    ctx.buildOptions = {
      Cmd: ['luaotfload-tool', '--update'],
      Image: 'texlive-full:2026.1',
      User: 'www-data',
      Env: ['HOME=/tmp', 'CLSI=1', 'PATH=/usr/bin'],
      HostConfig: { Binds: [], CapDrop: ['ALL'] },
    }
    ctx.newContainer = () => ({ putArchive: sinon.stub().resolves() })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('usesLuaLaTeX', () => {
    it('should be true for a LuaLaTeX compile', ctx => {
      expect(
        ctx.TexFontCache.usesLuaLaTeX({
          Cmd: ['latexmk', '-cd', '-lualatex', '/compile/main.tex'],
        })
      ).to.equal(true)
    })

    it('should be false for other engines and commands', ctx => {
      for (const Cmd of [
        ['latexmk', '-cd', '-pdf', '/compile/main.tex'],
        ['latexmk', '-cd', '-xelatex', '/compile/main.tex'],
        ['synctex', 'view', '-i', '1:1:/compile/main.tex'],
        undefined,
      ]) {
        expect(ctx.TexFontCache.usesLuaLaTeX({ Cmd })).to.equal(false)
      }
    })
  })

  describe('seedContainer', () => {
    describe('for the first container of an image', () => {
      beforeEach(async ctx => {
        ctx.container = ctx.newContainer()
        await ctx.TexFontCache.seedContainer(ctx.container, ctx.buildOptions)
      })

      it('should build the cache from the image without project files', ctx => {
        sinon.assert.calledOnce(ctx.createContainer)
        const options = ctx.createContainer.firstCall.args[0]
        expect(options.Image).to.equal('sha256:image-1')
        expect(options.Cmd).to.deep.equal(['luaotfload-tool', '--update'])
        expect(options.User).to.equal('www-data')
        expect(options.HostConfig.Binds).to.deep.equal([])
        expect(options.name).to.match(/^tex-font-cache-[0-9a-f]{32}$/)
      })

      it('should read the cache from TEXMFVAR of the image', ctx => {
        sinon.assert.calledWith(ctx.buildContainer.getArchive, {
          path: '/tmp/texmf-var',
        })
      })

      it('should copy the cache into the container', ctx => {
        sinon.assert.calledWith(ctx.container.putArchive, ctx.archive, {
          path: '/tmp',
        })
      })

      it('should remove the build container', ctx => {
        sinon.assert.calledWith(ctx.buildContainer.remove, {
          force: true,
          v: true,
        })
      })

      it('should clear a build container left over from a restart', ctx => {
        const name = ctx.createContainer.firstCall.args[0].name
        sinon.assert.calledWith(ctx.Docker.prototype.getContainer, name)
        sinon.assert.calledOnce(ctx.leftoverContainer.remove)
      })
    })

    it('should build the cache only once for parallel and later containers', async ctx => {
      const containers = [ctx.newContainer(), ctx.newContainer()]
      await Promise.all(
        containers.map(container =>
          ctx.TexFontCache.seedContainer(container, ctx.buildOptions)
        )
      )
      const later = ctx.newContainer()
      await ctx.TexFontCache.seedContainer(later, ctx.buildOptions)

      sinon.assert.calledOnce(ctx.createContainer)
      for (const container of [...containers, later]) {
        sinon.assert.calledWith(container.putArchive, ctx.archive, {
          path: '/tmp',
        })
      }
    })

    it('should build a new cache when the image changes', async ctx => {
      await ctx.TexFontCache.seedContainer(ctx.newContainer(), ctx.buildOptions)
      ctx.imageInfo = { ...ctx.imageInfo, Id: 'sha256:image-2' }
      await ctx.TexFontCache.seedContainer(ctx.newContainer(), ctx.buildOptions)

      sinon.assert.calledTwice(ctx.createContainer)
      expect(ctx.createContainer.secondCall.args[0].Image).to.equal(
        'sha256:image-2'
      )
    })

    it('should prefer TEXMFVAR from the container environment', async ctx => {
      ctx.buildOptions.Env.push('TEXMFVAR=/var/cache/texmf-var')
      const container = ctx.newContainer()
      await ctx.TexFontCache.seedContainer(container, ctx.buildOptions)

      sinon.assert.calledWith(ctx.buildContainer.getArchive, {
        path: '/var/cache/texmf-var',
      })
      sinon.assert.calledWith(container.putArchive, ctx.archive, {
        path: '/var/cache',
      })
    })

    it('should do nothing when the image does not set TEXMFVAR', async ctx => {
      ctx.imageInfo.Config.Env = ['PATH=/usr/bin']
      const container = ctx.newContainer()
      await ctx.TexFontCache.seedContainer(container, ctx.buildOptions)

      sinon.assert.notCalled(ctx.createContainer)
      sinon.assert.notCalled(container.putArchive)
    })

    it('should not fail when copying fails', async ctx => {
      const container = ctx.newContainer()
      container.putArchive.rejects(new Error('read-only file system'))
      await expect(ctx.TexFontCache.seedContainer(container, ctx.buildOptions))
        .to.be.fulfilled
    })

    it('should not fail when the image is missing', async ctx => {
      ctx.image.inspect = sinon.stub().rejects(new Error('no such image'))
      const container = ctx.newContainer()
      await expect(ctx.TexFontCache.seedContainer(container, ctx.buildOptions))
        .to.be.fulfilled
      sinon.assert.notCalled(container.putArchive)
    })

    describe('when the build fails', () => {
      beforeEach(async ctx => {
        ctx.buildContainer.wait.resolves({ StatusCode: 1 })
        ctx.container = ctx.newContainer()
        await ctx.TexFontCache.seedContainer(ctx.container, ctx.buildOptions)
      })

      it('should leave the container without a cache', ctx => {
        sinon.assert.notCalled(ctx.container.putArchive)
      })

      it('should remove the build container', ctx => {
        sinon.assert.calledOnce(ctx.buildContainer.remove)
      })

      it('should not try again right away', async ctx => {
        await ctx.TexFontCache.seedContainer(
          ctx.newContainer(),
          ctx.buildOptions
        )
        sinon.assert.calledOnce(ctx.createContainer)
      })

      it('should try again later', async ctx => {
        const later = Date.now() + ctx.TexFontCache.RETRY_AFTER_FAILURE_MS + 1
        vi.spyOn(Date, 'now').mockReturnValue(later)
        ctx.buildContainer.wait.resolves({ StatusCode: 0 })
        const container = ctx.newContainer()
        await ctx.TexFontCache.seedContainer(container, ctx.buildOptions)

        sinon.assert.calledTwice(ctx.createContainer)
        sinon.assert.calledWith(container.putArchive, ctx.archive)
      })
    })

    it('should stop a build that takes too long', async ctx => {
      vi.useFakeTimers()
      ctx.buildContainer.wait = sinon.stub().returns(new Promise(() => {}))
      const container = ctx.newContainer()
      const seeding = ctx.TexFontCache.seedContainer(
        container,
        ctx.buildOptions
      )
      await vi.advanceTimersByTimeAsync(
        ctx.TexFontCache.BUILD_TIMEOUT_MS + 1000
      )
      await seeding

      sinon.assert.calledOnce(ctx.buildContainer.kill)
      sinon.assert.calledOnce(ctx.buildContainer.remove)
      sinon.assert.notCalled(container.putArchive)
    })
  })

  describe('prepare', () => {
    it('should return the archive and where to unpack it', async ctx => {
      const cache = await ctx.TexFontCache.prepare(ctx.buildOptions)
      expect(cache).to.deep.equal({ archive: ctx.archive, path: '/tmp' })
    })
  })
})
