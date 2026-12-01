/**
 * getMapInfo / onMapInfo 报文适配层
 *
 * 对齐量子 swimming `src/components/PoolMap/adapter.js`：
 * 把 { type, slam, deepArea, shallowArea[], slopeAreas[] } 归一成渲染层区域列表。
 * 额外兼容 threeh5 mock：完整信封 `{ body: { data } }`、外层数组。
 */

const DUP_EPS = 1e-9

const MAP_ID_RE = /"mapId"\s*:\s*"?(\d+)"?/

export const AREA_KIND = {
  DEEP: 'deep',
  SHALLOW: 'shallow',
  SLOPE: 'slope',
}

export const MAP_TYPE_LABEL = {
  0: '单平面场景',
  1: '高低台场景',
  2: '斜坡场景',
}

export function extractMapId(rawText) {
  if (typeof rawText !== 'string') return ''
  const matched = rawText.match(MAP_ID_RE)
  return matched ? matched[1] : ''
}

function toNumber(value) {
  const n = typeof value === 'number' ? value : Number.parseFloat(value)
  return Number.isFinite(n) ? n : 0
}

export function signedArea(polygon) {
  let sum = 0
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i]
    const b = polygon[(i + 1) % polygon.length]
    sum += a.x * b.y - b.x * a.y
  }
  return sum / 2
}

/** contour 支持 [["5.00","0.00"], ...] / [[5,0], ...] / [{x,y}, ...] 三种写法 */
function toPolygon(contour) {
  if (!Array.isArray(contour)) return []

  const points = []
  for (const item of contour) {
    let point = null
    if (Array.isArray(item)) point = { x: toNumber(item[0]), y: toNumber(item[1]) }
    else if (item && typeof item === 'object') point = { x: toNumber(item.x), y: toNumber(item.y) }
    if (!point) continue

    const prev = points[points.length - 1]
    if (prev && Math.abs(prev.x - point.x) < DUP_EPS && Math.abs(prev.y - point.y) < DUP_EPS) continue
    points.push(point)
  }

  const first = points[0]
  const last = points[points.length - 1]
  if (points.length > 2 && Math.abs(first.x - last.x) < DUP_EPS && Math.abs(first.y - last.y) < DUP_EPS) {
    points.pop()
  }

  return signedArea(points) < 0 ? points.reverse() : points
}

function pushArea(list, raw, kind) {
  if (!raw) return
  const polygon = toPolygon(raw.contour)
  if (polygon.length < 3) return
  list.push({
    id: raw.id ?? list.length,
    kind,
    polygon,
    angle: kind === AREA_KIND.SLOPE ? Math.abs(toNumber(raw.angle)) : 0,
  })
}

function unwrapPayload(payload) {
  const envelope = Array.isArray(payload) ? payload[0] : payload
  const body = envelope?.body?.data ?? envelope?.data ?? envelope ?? {}
  return Array.isArray(body) ? body[0] ?? {} : body
}

/**
 * @param {object|Array} payload getMapInfo 的 data，兼容信封 / 外层数组
 */
export function normalizeMapInfo(payload) {
  const data = unwrapPayload(payload)

  const areas = []
  pushArea(areas, data.deepArea, AREA_KIND.DEEP)
  for (const item of data.shallowArea ?? []) pushArea(areas, item, AREA_KIND.SHALLOW)
  for (const item of data.slopeAreas ?? []) pushArea(areas, item, AREA_KIND.SLOPE)

  const outerRing = toPolygon(data.shape?.contour)

  return {
    mapId: String(data.mapId ?? ''),
    type: toNumber(data.type),
    slam: toNumber(data.slam),
    areas,
    outerRing,
  }
}

export function parseMapInfoText(rawText) {
  const info = normalizeMapInfo(JSON.parse(rawText))
  return {
    ...info,
    mapId: extractMapId(rawText) || info.mapId,
  }
}
