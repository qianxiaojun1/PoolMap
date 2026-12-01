/**
 * 由归一化后的地图区域重建泳池几何。
 * 对齐量子 swimming `src/components/PoolMap/geometry.js`
 *
 * 协议里只给了各区域的平面轮廓和斜坡角度，没有池深与深浅高差，
 * 所以高度按下面的规则推导：
 *   - 深水区取 z = 0 作为基准面
 *   - 斜坡区从相邻区域的共享边开始，按 tan(angle) × 垂直跨度 抬升
 *   - 平面区之间直接相接（高低台）时用 stepHeight 常量兜底
 */

import { AREA_KIND, signedArea } from './adapter.js'

const KEY_SCALE = 1e4
const ON_SEGMENT_EPS = 1e-6

const DEFAULT_WELD_TOLERANCE = 0.08
const DEFAULT_COLLINEAR_TOLERANCE = 0.07
/** 真机相邻区域常有几厘米错缝，长边近平行反向时再焊一次端点 */
const DEFAULT_NEAR_EDGE_GAP = 0.12
const NEAR_EDGE_MIN_LEN = 0.12
const SCAN_NOISE_SAG = 0.02
const SCAN_NOISE_EDGE = 0.16

const pointKey = (p) => `${Math.round(p.x * KEY_SCALE)},${Math.round(p.y * KEY_SCALE)}`
const segmentKey = (a, b) => `${pointKey(a)}|${pointKey(b)}`

const HEIGHT_ORDER = {
  [AREA_KIND.DEEP]: 0,
  [AREA_KIND.SLOPE]: 0,
  [AREA_KIND.SHALLOW]: 1,
}

function centroid(polygon) {
  let x = 0
  let y = 0
  for (const p of polygon) {
    x += p.x
    y += p.y
  }
  return { x: x / polygon.length, y: y / polygon.length }
}

function perpendicularDistance(p, a, b) {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len = Math.hypot(dx, dy)
  if (len < 1e-9) return Math.hypot(p.x - a.x, p.y - a.y)
  return Math.abs(dx * (a.y - p.y) - (a.x - p.x) * dy) / len
}

function dropNearCollinear(polygon, tolerance) {
  if (polygon.length < 4) return polygon
  const kept = polygon.slice()
  let changed = true
  while (changed && kept.length > 3) {
    changed = false
    for (let i = 0; i < kept.length; i++) {
      const prev = kept[(i - 1 + kept.length) % kept.length]
      const next = kept[(i + 1) % kept.length]
      if (perpendicularDistance(kept[i], prev, next) <= tolerance) {
        kept.splice(i, 1)
        changed = true
        break
      }
    }
  }
  return kept
}

/** 只去掉短边上的扫描抖动，避免把大轮廓收成几条长边 */
function dropScanNoise(polygon, maxSag, maxEdge) {
  if (polygon.length < 4) return polygon
  const kept = polygon.slice()
  let changed = true
  while (changed && kept.length > 3) {
    changed = false
    for (let i = 0; i < kept.length; i++) {
      const prev = kept[(i - 1 + kept.length) % kept.length]
      const next = kept[(i + 1) % kept.length]
      const dPrev = Math.hypot(kept[i].x - prev.x, kept[i].y - prev.y)
      const dNext = Math.hypot(next.x - kept[i].x, next.y - kept[i].y)
      if (dPrev > maxEdge || dNext > maxEdge) continue
      if (perpendicularDistance(kept[i], prev, next) <= maxSag) {
        kept.splice(i, 1)
        changed = true
        break
      }
    }
  }
  return kept.length >= 3 ? kept : polygon
}

function weldVertices(areas, tolerance, collinearTolerance) {
  const representatives = []
  const toleranceSq = tolerance * tolerance

  const snap = (p) => {
    for (const rep of representatives) {
      const dx = rep.x - p.x
      const dy = rep.y - p.y
      if (dx * dx + dy * dy <= toleranceSq) return { x: rep.x, y: rep.y }
    }
    representatives.push({ x: p.x, y: p.y })
    return { x: p.x, y: p.y }
  }

  return areas
    .map((area) => {
      const snapped = []
      for (const point of area.polygon.map(snap)) {
        const prev = snapped[snapped.length - 1]
        if (prev && pointKey(prev) === pointKey(point)) continue
        snapped.push(point)
      }
      while (snapped.length > 1 && pointKey(snapped[0]) === pointKey(snapped[snapped.length - 1])) {
        snapped.pop()
      }
      return { ...area, polygon: snapped.length >= 3 ? snapped : dropNearCollinear(snapped, collinearTolerance) }
    })
    .filter((area) => area.polygon.length >= 3)
}

function overlapLength(a1, a2, b1, b2) {
  const ax = a2.x - a1.x
  const ay = a2.y - a1.y
  const len2 = ax * ax + ay * ay
  if (len2 < 1e-12) return 0
  const t = (p) => ((p.x - a1.x) * ax + (p.y - a1.y) * ay) / len2
  const t1 = t(b1)
  const t2 = t(b2)
  const lo = Math.max(0, Math.min(t1, t2))
  const hi = Math.min(1, Math.max(t1, t2))
  return Math.max(0, hi - lo) * Math.sqrt(len2)
}

function snapNearestEndpoints(a1, a2, b1, b2, maxDist) {
  const endsA = [a1, a2]
  const endsB = [b1, b2]
  const usedB = new Set()
  for (const a of endsA) {
    let best = -1
    let bestD = maxDist
    for (let i = 0; i < 2; i++) {
      if (usedB.has(i)) continue
      const d = Math.hypot(a.x - endsB[i].x, a.y - endsB[i].y)
      if (d < bestD) {
        bestD = d
        best = i
      }
    }
    if (best < 0) continue
    usedB.add(best)
    const b = endsB[best]
    const x = (a.x + b.x) / 2
    const y = (a.y + b.y) / 2
    a.x = b.x = x
    a.y = b.y = y
  }
}

/** 把近平行、反向重叠的长边端点焊到一起，让深/坡/浅能识别成共享边 */
function weldNearSharedEdges(areas, gapTol) {
  const candidates = []

  for (let i = 0; i < areas.length; i++) {
    const ringA = areas[i].polygon
    for (let j = i + 1; j < areas.length; j++) {
      const ringB = areas[j].polygon
      for (let ai = 0; ai < ringA.length; ai++) {
        const a1 = ringA[ai]
        const a2 = ringA[(ai + 1) % ringA.length]
        const aLen = Math.hypot(a2.x - a1.x, a2.y - a1.y)
        if (aLen < NEAR_EDGE_MIN_LEN) continue
        const adx = (a2.x - a1.x) / aLen
        const ady = (a2.y - a1.y) / aLen
        for (let bi = 0; bi < ringB.length; bi++) {
          const b1 = ringB[bi]
          const b2 = ringB[(bi + 1) % ringB.length]
          const bLen = Math.hypot(b2.x - b1.x, b2.y - b1.y)
          if (bLen < NEAR_EDGE_MIN_LEN) continue
          const bdx = (b2.x - b1.x) / bLen
          const bdy = (b2.y - b1.y) / bLen
          if (adx * bdx + ady * bdy > -0.7) continue
          if (overlapLength(a1, a2, b1, b2) < NEAR_EDGE_MIN_LEN) continue
          const bMidX = (b1.x + b2.x) / 2
          const bMidY = (b1.y + b2.y) / 2
          const perp = Math.abs((bMidX - a1.x) * ady - (bMidY - a1.y) * adx)
          if (perp > gapTol) continue
          candidates.push({ i, j, ai, bi, perp, overlap: overlapLength(a1, a2, b1, b2) })
        }
      }
    }
  }

  candidates.sort((a, b) => a.perp - b.perp || b.overlap - a.overlap)
  const used = new Set()
  const edgeKey = (areaIndex, edgeIndex) => `${areaIndex}:${edgeIndex}`

  for (const candidate of candidates) {
    const keyA = edgeKey(candidate.i, candidate.ai)
    const keyB = edgeKey(candidate.j, candidate.bi)
    if (used.has(keyA) || used.has(keyB)) continue
    used.add(keyA)
    used.add(keyB)
    const ringA = areas[candidate.i].polygon
    const ringB = areas[candidate.j].polygon
    snapNearestEndpoints(
      ringA[candidate.ai],
      ringA[(candidate.ai + 1) % ringA.length],
      ringB[candidate.bi],
      ringB[(candidate.bi + 1) % ringB.length],
      gapTol * 2,
    )
  }
}

function isStrictlyBetween(a, b, p) {
  const abx = b.x - a.x
  const aby = b.y - a.y
  const apx = p.x - a.x
  const apy = p.y - a.y
  const lenSq = abx * abx + aby * aby
  if (lenSq === 0) return false
  if (Math.abs(abx * apy - aby * apx) > ON_SEGMENT_EPS * Math.sqrt(lenSq)) return false
  const t = (abx * apx + aby * apy) / lenSq
  return t > ON_SEGMENT_EPS && t < 1 - ON_SEGMENT_EPS
}

function splitEdges(areas) {
  const vertices = []
  for (const area of areas) vertices.push(...area.polygon)

  return areas.map((area, index) => {
    const segments = []
    const n = area.polygon.length
    for (let i = 0; i < n; i++) {
      const p = area.polygon[i]
      const q = area.polygon[(i + 1) % n]

      const seen = new Set()
      const inner = vertices
        .filter((v) => isStrictlyBetween(p, q, v))
        .filter((v) => {
          const k = pointKey(v)
          if (seen.has(k)) return false
          seen.add(k)
          return true
        })
        .sort((m, n2) => (m.x - p.x) ** 2 + (m.y - p.y) ** 2 - ((n2.x - p.x) ** 2 + (n2.y - p.y) ** 2))

      const chain = [p, ...inner, q]
      for (let k = 0; k + 1 < chain.length; k++) {
        segments.push({ area: index, p: chain[k], q: chain[k + 1] })
      }
    }
    return segments
  })
}

function matchSegments(segmentsByArea) {
  const lookup = new Map()
  for (const segments of segmentsByArea) {
    for (const seg of segments) lookup.set(segmentKey(seg.p, seg.q), seg)
  }

  const adjacency = []
  const boundary = []
  const paired = new Set()

  for (const segments of segmentsByArea) {
    for (const seg of segments) {
      const key = segmentKey(seg.p, seg.q)
      const twin = lookup.get(segmentKey(seg.q, seg.p))
      if (!twin || twin.area === seg.area) {
        boundary.push(seg)
        continue
      }
      if (paired.has(key)) continue
      paired.add(key)
      paired.add(segmentKey(seg.q, seg.p))
      adjacency.push({ i: seg.area, j: twin.area, p: seg.p, q: seg.q })
    }
  }

  return { adjacency, boundary }
}

function stitchRing(boundary) {
  if (!boundary.length) return []

  const byStart = new Map()
  for (const seg of boundary) {
    const key = pointKey(seg.p)
    if (!byStart.has(key)) byStart.set(key, [])
    byStart.get(key).push(seg)
  }

  const used = new Set()
  const loops = []

  for (const seed of boundary) {
    if (used.has(seed)) continue
    const loop = []
    let current = seed
    while (current && !used.has(current)) {
      used.add(current)
      loop.push(current.p)
      const next = (byStart.get(pointKey(current.q)) ?? []).find((s) => !used.has(s))
      current = next
    }
    if (loop.length >= 3) loops.push(loop)
  }

  if (!loops.length) return []
  loops.sort((a, b) => Math.abs(signedArea(b)) - Math.abs(signedArea(a)))
  const ring = loops[0]
  return signedArea(ring) < 0 ? ring.reverse() : ring
}

function mergeCollinear(ring, tolerance) {
  if (ring.length < 3) return ring
  const merged = dropNearCollinear(ring, tolerance)
  return merged.length >= 3 ? merged : ring
}

export function planeZ(plane, x, y) {
  return plane.a * x + plane.b * y + plane.c
}

function distPointSeg(p, a, b) {
  const abx = b.x - a.x
  const aby = b.y - a.y
  const apx = p.x - a.x
  const apy = p.y - a.y
  const len2 = abx * abx + aby * aby
  if (len2 < 1e-12) return Math.hypot(apx, apy)
  const t = Math.max(0, Math.min(1, (apx * abx + apy * aby) / len2))
  return Math.hypot(p.x - (a.x + t * abx), p.y - (a.y + t * aby))
}

export function distPointToPolygon(p, poly) {
  return closestPointOnPolygon(p, poly).d
}

export function closestPointOnPolygon(p, poly) {
  if (!poly?.length) return { x: p.x, y: p.y, d: Infinity }
  let best = Infinity
  let qx = p.x
  let qy = p.y
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]
    const b = poly[(i + 1) % poly.length]
    const abx = b.x - a.x
    const aby = b.y - a.y
    const len2 = abx * abx + aby * aby
    const t = len2 < 1e-12 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby) / len2))
    const x = a.x + t * abx
    const y = a.y + t * aby
    const d = Math.hypot(p.x - x, p.y - y)
    if (d < best) {
      best = d
      qx = x
      qy = y
    }
  }
  return { x: qx, y: qy, d: best }
}

/**
 * 外轮廓 shape 到内部区域的环形缓坡高度：
 * 贴着内部轮廓用该区域底板高度，向外按斜坡角抬升，不超过水面。
 */
export function beachHeight(x, y, areas, outerRing, waterZ, slopeDeg = 20) {
  const p = { x, y }
  let dInner = Infinity
  let zInner = 0
  for (const area of areas) {
    const hit = closestPointOnPolygon(p, area.polygon)
    if (hit.d < dInner) {
      dInner = hit.d
      zInner = planeZ(area.plane, hit.x, hit.y)
    }
  }
  const rise = Math.tan((slopeDeg * Math.PI) / 180) * dInner
  return Math.min(waterZ, zInner + rise)
}

/** 并集环够完整时用单孔，避免相邻区域互为孔洞撕三角 */
export function beachHolePolygons(model) {
  const hole = model.unionRing?.length >= 3 ? model.unionRing : model.ring
  const unionArea = Math.abs(signedArea(hole))
  const sumArea = model.areas.reduce((s, area) => s + Math.abs(signedArea(area.polygon)), 0)
  if (hole.length >= 3 && sumArea > 1e-6 && unionArea > sumArea * 0.8) {
    return [hole]
  }
  return model.areas.map((area) => area.polygon)
}

function slopePlane(area, edge, zBase, tangent, maxRise) {
  const dx = edge.q.x - edge.p.x
  const dy = edge.q.y - edge.p.y
  const len = Math.hypot(dx, dy) || 1
  let nx = -dy / len
  let ny = dx / len

  const c = centroid(area.polygon)
  if ((c.x - edge.p.x) * nx + (c.y - edge.p.y) * ny < 0) {
    nx = -nx
    ny = -ny
  }

  let span = 0
  for (const p of area.polygon) {
    span = Math.max(span, (p.x - edge.p.x) * nx + (p.y - edge.p.y) * ny)
  }

  const effective = span > 1e-6 && tangent * span > maxRise ? maxRise / span : tangent
  area.slopeSpan = span
  area.slopeRise = effective * span

  return {
    a: effective * nx,
    b: effective * ny,
    c: zBase - effective * (nx * edge.p.x + ny * edge.p.y),
  }
}

function assignHeights(areas, adjacency, options) {
  const neighbours = areas.map(() => [])
  for (const edge of adjacency) {
    neighbours[edge.i].push({ other: edge.j, edge })
    neighbours[edge.j].push({ other: edge.i, edge })
  }

  const rootIndex = Math.max(0, areas.findIndex((a) => a.kind === AREA_KIND.DEEP))
  areas[rootIndex].plane = { a: 0, b: 0, c: 0 }

  const queue = [rootIndex]
  const visited = new Set([rootIndex])

  while (queue.length) {
    const index = queue.shift()
    const current = areas[index]

    for (const { other, edge } of neighbours[index]) {
      if (visited.has(other)) continue
      const neighbour = areas[other]
      const mid = { x: (edge.p.x + edge.q.x) / 2, y: (edge.p.y + edge.q.y) / 2 }
      const zEdge = planeZ(current.plane, mid.x, mid.y)

      if (neighbour.kind === AREA_KIND.SLOPE) {
        neighbour.plane = slopePlane(
          neighbour,
          edge,
          zEdge,
          Math.tan((neighbour.angle * Math.PI) / 180),
          options.maxRise,
        )
      } else if (current.kind === AREA_KIND.SLOPE) {
        neighbour.plane = { a: 0, b: 0, c: zEdge }
      } else {
        const direction = Math.sign(HEIGHT_ORDER[neighbour.kind] - HEIGHT_ORDER[current.kind])
        neighbour.plane = { a: 0, b: 0, c: zEdge + direction * options.stepHeight }
      }

      visited.add(other)
      queue.push(other)
    }
  }

  for (const area of areas) {
    if (!area.plane) area.plane = { a: 0, b: 0, c: HEIGHT_ORDER[area.kind] * options.stepHeight }
  }
}

function collectRisers(areas, adjacency) {
  const risers = []
  for (const edge of adjacency) {
    const a = areas[edge.i]
    const b = areas[edge.j]
    const zaP = planeZ(a.plane, edge.p.x, edge.p.y)
    const zaQ = planeZ(a.plane, edge.q.x, edge.q.y)
    const zbP = planeZ(b.plane, edge.p.x, edge.p.y)
    const zbQ = planeZ(b.plane, edge.q.x, edge.q.y)
    if (Math.abs(zaP - zbP) < 1e-4 && Math.abs(zaQ - zbQ) < 1e-4) continue
    risers.push({
      p: edge.p,
      q: edge.q,
      lowP: Math.min(zaP, zbP),
      lowQ: Math.min(zaQ, zbQ),
      highP: Math.max(zaP, zbP),
      highQ: Math.max(zaQ, zbQ),
    })
  }
  return risers
}

export function buildPoolModel(mapInfo, options = {}) {
  const opts = {
    wallHeight: 1.5,
    stepHeight: 0.45,
    maxRise: Infinity,
    weldTolerance: DEFAULT_WELD_TOLERANCE,
    collinearTolerance: DEFAULT_COLLINEAR_TOLERANCE,
    nearEdgeGap: DEFAULT_NEAR_EDGE_GAP,
    ...options,
  }

  const raw = (mapInfo?.areas ?? []).map((area) => ({ ...area, plane: null }))
  if (raw.length === 0) return null

  const areas = weldVertices(raw, opts.weldTolerance, opts.collinearTolerance)
  if (areas.length === 0) return null
  weldNearSharedEdges(areas, opts.nearEdgeGap)
  for (const area of areas) {
    const smoothed = dropScanNoise(area.polygon, SCAN_NOISE_SAG, SCAN_NOISE_EDGE)
    if (smoothed.length >= 3) area.polygon = smoothed
  }

  const segmentsByArea = splitEdges(areas)
  const { adjacency, boundary } = matchSegments(segmentsByArea)
  const unionRing = stitchRing(boundary)
  const ring = mergeCollinear(unionRing, opts.collinearTolerance)
  if ((ring.length < 3 ? unionRing : ring).length < 3) return null

  assignHeights(areas, adjacency, opts)
  const risers = collectRisers(areas, adjacency)

  const outerRing = (mapInfo.outerRing ?? []).map((p) => ({ x: p.x, y: p.y }))
  const hasBeach = outerRing.length >= 3
  const shellRing = hasBeach ? outerRing : ring
  const rimRing = mergeCollinear(shellRing, opts.collinearTolerance)

  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity

  const expand = (p, z) => {
    minX = Math.min(minX, p.x)
    maxX = Math.max(maxX, p.x)
    minY = Math.min(minY, p.y)
    maxY = Math.max(maxY, p.y)
    minZ = Math.min(minZ, z)
    maxZ = Math.max(maxZ, z)
  }

  for (const area of areas) {
    for (const p of area.polygon) expand(p, planeZ(area.plane, p.x, p.y))
  }
  for (const p of outerRing) expand(p, 0)

  const center = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 }

  return {
    mapId: mapInfo.mapId,
    type: mapInfo.type,
    slam: mapInfo.slam,
    adjacencyCount: adjacency.length,
    areas,
    ring,
    unionRing: unionRing.length >= 3 ? unionRing : ring,
    outerRing,
    shellRing,
    rimRing,
    hasBeach,
    risers,
    center,
    bounds: { minX, maxX, minY, maxY, minZ, maxZ },
    floorTop: maxZ,
    wallTop: minZ + opts.wallHeight,
    size: { x: maxX - minX, y: maxY - minY },
  }
}
