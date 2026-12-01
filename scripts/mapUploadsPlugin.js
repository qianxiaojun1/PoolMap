import { mkdir, readdir, readFile, writeFile, unlink, access } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { constants as fsConstants } from 'node:fs'

function safeJsonName(name) {
  const base = basename(String(name || 'map.json')).replace(/[^\w.\u4e00-\u9fff()-]+/g, '_')
  const withExt = /\.json$/i.test(base) ? base : `${base}.json`
  return withExt || 'map.json'
}

async function ensureDir(dir) {
  await mkdir(dir, { recursive: true })
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res, status, data) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(data))
}

/**
 * 开发/预览时把上传的地图 JSON 落到项目 uploads/ 目录，重启后仍可读取。
 */
export function mapUploadsPlugin(uploadsDir) {
  const attach = (server) => {
    server.middlewares.use(async (req, res, next) => {
      const url = new URL(req.url || '/', 'http://localhost')
      if (!url.pathname.startsWith('/api/maps')) return next()

      try {
        await ensureDir(uploadsDir)

        if (req.method === 'GET' && url.pathname === '/api/maps') {
          const files = (await readdir(uploadsDir))
            .filter((f) => f.toLowerCase().endsWith('.json') && f !== '.gitkeep')
            .sort((a, b) => a.localeCompare(b, 'zh'))
          return sendJson(res, 200, files.map((name) => ({ name, label: name })))
        }

        const one = url.pathname.match(/^\/api\/maps\/([^/]+)$/)
        if (one) {
          const name = safeJsonName(decodeURIComponent(one[1]))
          const filePath = join(uploadsDir, name)

          if (req.method === 'GET') {
            try {
              await access(filePath, fsConstants.R_OK)
            } catch {
              return sendJson(res, 404, { error: '文件不存在' })
            }
            const text = await readFile(filePath, 'utf8')
            res.statusCode = 200
            res.setHeader('Content-Type', 'application/json; charset=utf-8')
            return res.end(text)
          }

          if (req.method === 'DELETE') {
            try {
              await unlink(filePath)
            } catch {
              return sendJson(res, 404, { error: '文件不存在' })
            }
            return sendJson(res, 200, { ok: true, name })
          }
        }

        if (req.method === 'POST' && url.pathname === '/api/maps') {
          const raw = await readBody(req)
          let payload
          try {
            payload = JSON.parse(raw)
          } catch {
            return sendJson(res, 400, { error: '请求体不是合法 JSON' })
          }
          const name = safeJsonName(payload?.name)
          const data = payload?.data
          if (data === undefined || data === null) {
            return sendJson(res, 400, { error: '缺少 data 字段' })
          }
          // 再解析/序列化一遍，确保落盘的是合法 JSON 地图
          const text = JSON.stringify(data, null, 2)
          JSON.parse(text)
          const filePath = join(uploadsDir, name)
          await writeFile(filePath, `${text}\n`, 'utf8')
          return sendJson(res, 200, { ok: true, name })
        }

        return sendJson(res, 405, { error: 'Method Not Allowed' })
      } catch (err) {
        return sendJson(res, 500, { error: err?.message || '服务器错误' })
      }
    })
  }

  return {
    name: 'map-uploads-api',
    configureServer: attach,
    configurePreviewServer: attach,
  }
}
