/**
 * demo.py 泳池建模算法的 JS 移植（纯几何，不依赖 three.js）。
 *
 * 坐标系与 demo.py 一致：x/y 为平面坐标（米），z 向上；浅区/外沿 z=0，深区 z=-drop。
 * 三种场景：
 *   flat-deep         只有一个轮廓（shape 或 deepArea），平底池
 *   split-level-flat  一个浅区 + 深区、无斜坡，两个平台 + 垂直台阶
 *   zoned             shape 外轮廓 + 浅区/斜坡/深区，一张连续池底网格，
 *                     区域约束 + 全局 Laplacian/双调和平滑求解高度场
 * 池壁按观察方位角做"近侧剖切"，所以拆成 buildDemoPool（池底等静态部分）
 * 和 buildDemoPoolShell（随方位角重建的池壁）。
 */
import Delaunator from 'delaunator'

export const DEMO_POOL_DEFAULTS = Object.freeze({
  deepDepth: 0.6,
  useJsonAngle: false,
  meshResolution: 0.05,
  lambdaLaplacian: 0.1,
  lambdaBiharmonic: 1.0,
  featureSmooth: 0,
  azimuth: -12,
  elevation: 29,
  wallFraction: 0.48,
  wallThickness: 0.1,
  wallHeight: 1.5,
  copingHeight: 0.05,
  /** 以下两项为相对 demo.py 的修正，置 false 即还原 demo.py 原版行为 */
  wallFollowsFloor: true,
  lengthWeightedCutaway: true,
  /** 分区池缺 shape.contour 时外轮廓的来源：'union' 分区并集 | 'hull' 分区凸包 | 'off' 同 demo.py 直接报错 */
  shapeFallback: 'union',
  /** 合成外轮廓比分区再向外扩的距离（米），模拟 pool.json 那类分区之外的平台外沿 */
  shapeFallbackMargin: 0,
  /**
   * 仅平滑最外轮廓：抹掉墙面折皱，但保留结构转弯。
   * 拐角判定 = 单点转角或局部窗口转向 ≥ outerSmoothCornerDeg。
   */
  outerSmooth: true,
  outerSmoothCornerDeg: 36,
  /** 识别缓变直角时沿轮廓看的弧长窗口（米） */
  outerSmoothWindow: 0.42,
  outerSmoothPasses: 14,
  /** Laplacian 混合系数 0~1，越大越光滑 */
  outerSmoothAlpha: 0.75,
  /** 拐角之间再做几轮 Chaikin，进一步抹平折皱 */
  outerSmoothChaikin: 3,
  /** 透明水面层：相对池壁顶（wallHeight）往下 waterBelowWall 米 */
  showWater: true,
  waterBelowWall: 0.2,
  /** 水体相对外轮廓内缩（米），避免与内墙共面闪烁 */
  waterInset: 0.06,
  /** 内墙面颜色（池壁朝池内一侧） */
  wallInnerColor: '#f1f5f9',
})

/** 区域离外轮廓不超过该距离（米）视为贴墙：约两格 0.05m 栅格，远小于 pool.json 等样例里刻意留出的外沿 */
const OUTER_CONTACT_TOL = 0.12

/** 合成外轮廓时用闭运算抹平的分区间缝隙半径（米）：宽度 2 倍以内的缝隙和凹口会被填上 */
const FALLBACK_GAP_BRIDGE = 0.25

export const DEMO_POOL_COLORS = Object.freeze({
  shallowFloor: '#bfe8f8',
  deepFloor: '#309dce',
  riser: '#258fbd',
  wallInner: '#f1f5f9',
  wallOuter: '#f7f9fc',
  copingTop: '#f9fcff',
  copingInner: '#e4edf7',
  copingOuter: '#f2f7fc',
  sectionTop: '#f7fbff',
  sectionSide: '#d9e7f3',
  cap: '#eef5fd',
  waterSurface: '#6ec4e8',
  featureLine: [0.075, 0.34, 0.48],
})

// ---------------------------------------------------------------------------
// 基础几何
// ---------------------------------------------------------------------------

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1])

function rgb(code) {
  return [1, 3, 5].map((i) => parseInt(code.slice(i, i + 2), 16) / 255)
}

function signedArea(a) {
  let s = 0
  for (let i = 0; i < a.length; i++) {
    const p = a[i]
    const q = a[(i + 1) % a.length]
    s += p[0] * q[1] - q[0] * p[1]
  }
  return s * 0.5
}

function ringBounds(a) {
  const lo = [Infinity, Infinity]
  const hi = [-Infinity, -Infinity]
  for (const p of a) {
    lo[0] = Math.min(lo[0], p[0])
    lo[1] = Math.min(lo[1], p[1])
    hi[0] = Math.max(hi[0], p[0])
    hi[1] = Math.max(hi[1], p[1])
  }
  return [lo, hi]
}

function ringDiagonal(a) {
  const [lo, hi] = ringBounds(a)
  return Math.hypot(hi[0] - lo[0], hi[1] - lo[1])
}

function ccw(a) {
  return signedArea(a) < 0 ? a.slice().reverse() : a
}

function toFlat(points) {
  const out = new Float64Array(points.length * 2)
  points.forEach((p, i) => {
    out[2 * i] = p[0]
    out[2 * i + 1] = p[1]
  })
  return out
}

function weightedQuantile(values, weights, q) {
  const order = values.map((_, i) => i).sort((a, b) => values[a] - values[b])
  const total = weights.reduce((s, w) => s + w, 0)
  if (!(total > 0)) return quantile(values, q)
  let cum = 0
  for (const i of order) {
    cum += weights[i]
    if (cum >= q * total) return values[i]
  }
  return values[order[order.length - 1]]
}

function quantile(values, q) {
  const s = Array.from(values).sort((a, b) => a - b)
  const pos = (s.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.min(lo + 1, s.length - 1)
  return s[lo] + (s[hi] - s[lo]) * (pos - lo)
}

function parsePoints(raw, name) {
  if (!Array.isArray(raw)) throw new Error(`${name}: requires at least 3 finite [x,y] points`)
  const src = raw.map((p) => {
    if (!Array.isArray(p) || p.length !== 2) throw new Error(`${name}: expected numeric [x,y] coordinates`)
    const x = Number(p[0])
    const y = Number(p[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`${name}: requires at least 3 finite [x,y] points`)
    return [x, y]
  })
  if (src.length < 3) throw new Error(`${name}: requires at least 3 finite [x,y] points`)
  let a = src.filter((p, i) => i === 0 || dist(p, src[i - 1]) > 1e-8)
  if (dist(a[0], a[a.length - 1]) < 1e-8) a = a.slice(0, -1)
  if (a.length < 3 || Math.abs(signedArea(a)) < 1e-9) throw new Error(`${name}: contour has zero area`)
  return a
}

const orient = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])

function selfIntersections(a) {
  const n = a.length
  let hits = 0
  for (let i = 0; i < n; i++) {
    const p = a[i]
    const q = a[(i + 1) % n]
    for (let j = i + 2; j < n; j++) {
      if ((j + 1) % n === i) continue
      const r = a[j]
      const s = a[(j + 1) % n]
      if (orient(p, q, r) * orient(p, q, s) < 0 && orient(r, s, p) * orient(r, s, q) < 0) hits++
    }
  }
  return hits
}

/** 去掉轮廓上的小回环（采集毛刺造成的自相交）：每处交叉保留面积大的一侧，交点替换被删的那段。 */
function untangleRing(src) {
  let a = src
  let removed = 0
  search: for (let iter = 0; iter < 32; iter++) {
    const n = a.length
    for (let i = 0; i < n; i++) {
      const p = a[i]
      const q = a[(i + 1) % n]
      for (let j = i + 2; j < n; j++) {
        if ((j + 1) % n === i) continue
        const r = a[j]
        const s = a[(j + 1) % n]
        const o1 = orient(p, q, r)
        const o2 = orient(p, q, s)
        if (!(o1 * o2 < 0 && orient(r, s, p) * orient(r, s, q) < 0)) continue
        const t = o1 / (o1 - o2)
        const x = [r[0] + (s[0] - r[0]) * t, r[1] + (s[1] - r[1]) * t]
        const loop = [x, ...a.slice(i + 1, j + 1)]
        const rest = [...a.slice(0, i + 1), x, ...a.slice(j + 1)]
        a = Math.abs(signedArea(loop)) > Math.abs(signedArea(rest)) ? loop : rest
        removed++
        continue search
      }
    }
    break
  }
  return { ring: a, removed }
}

/** 轮廓边的空间索引：按 y 分行（点在内判断）+ 二维网格（贴边判断），结果与逐边遍历一致。 */
const ringIndexCache = new WeakMap()

function ringIndex(ring) {
  let index = ringIndexCache.get(ring)
  if (index) return index
  const m = ring.length
  const [lo, hi] = ringBounds(ring)
  const rows = Math.max(1, Math.ceil(m / 2))
  const rowH = Math.max((hi[1] - lo[1]) / rows, 1e-9)
  const rowEdges = Array.from({ length: rows }, () => [])
  const cell = Math.max(Math.hypot(hi[0] - lo[0], hi[1] - lo[1]) / Math.sqrt(m) / 2, 1e-6)
  const cells = new Map()
  for (let e = 0; e < m; e++) {
    const a = ring[e]
    const b = ring[(e + 1) % m]
    const r0 = Math.max(0, Math.floor((Math.min(a[1], b[1]) - lo[1]) / rowH))
    const r1 = Math.min(rows - 1, Math.floor((Math.max(a[1], b[1]) - lo[1]) / rowH))
    for (let r = r0; r <= r1; r++) rowEdges[r].push(e)
    for (let ix = Math.floor(Math.min(a[0], b[0]) / cell); ix <= Math.floor(Math.max(a[0], b[0]) / cell); ix++) {
      for (let iy = Math.floor(Math.min(a[1], b[1]) / cell); iy <= Math.floor(Math.max(a[1], b[1]) / cell); iy++) {
        const k = ix * 1000003 + iy
        let bucket = cells.get(k)
        if (!bucket) cells.set(k, (bucket = []))
        bucket.push(e)
      }
    }
  }
  index = { lo, hi, rows, rowH, rowEdges, cell, cells }
  ringIndexCache.set(ring, index)
  return index
}

/** 偶奇规则点在多边形内判断；query 为扁平 [x0,y0,x1,y1,...]。 */
function inside(query, ring) {
  const n = query.length / 2
  const hit = new Uint8Array(n)
  const { lo, hi, rows, rowH, rowEdges } = ringIndex(ring)
  const m = ring.length
  for (let i = 0; i < n; i++) {
    const x = query[2 * i]
    const y = query[2 * i + 1]
    if (y < lo[1] || y > hi[1] || x > hi[0]) continue
    const r = Math.min(rows - 1, Math.floor((y - lo[1]) / rowH))
    let h = 0
    for (const e of rowEdges[r]) {
      const a = ring[e]
      const b = ring[(e + 1) % m]
      const dy = b[1] - a[1]
      if (Math.abs(dy) < 1e-15) continue
      if (a[1] > y !== b[1] > y && x < ((b[0] - a[0]) * (y - a[1])) / dy + a[0]) h ^= 1
    }
    hit[i] = h
  }
  return hit
}

/** 是否在边界 tolerance 范围内（tolerance 需远小于网格单元）。 */
function nearBoundary(query, ring, tolerance) {
  const n = query.length / 2
  const out = new Uint8Array(n)
  const { cell, cells } = ringIndex(ring)
  const m = ring.length
  const tol2 = tolerance * tolerance
  for (let i = 0; i < n; i++) {
    const x = query[2 * i]
    const y = query[2 * i + 1]
    const ix0 = Math.floor((x - tolerance) / cell)
    const ix1 = Math.floor((x + tolerance) / cell)
    const iy0 = Math.floor((y - tolerance) / cell)
    const iy1 = Math.floor((y + tolerance) / cell)
    search: for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = cells.get(ix * 1000003 + iy)
        if (!bucket) continue
        for (const e of bucket) {
          const a = ring[e]
          const b = ring[(e + 1) % m]
          const ex = b[0] - a[0]
          const ey = b[1] - a[1]
          const den = ex * ex + ey * ey
          if (den < 1e-15) continue
          let t = ((x - a[0]) * ex + (y - a[1]) * ey) / den
          t = t < 0 ? 0 : t > 1 ? 1 : t
          if ((x - a[0] - t * ex) ** 2 + (y - a[1] - t * ey) ** 2 <= tol2) {
            out[i] = 1
            break search
          }
        }
      }
    }
  }
  return out
}

/** 到闭合多边形边界的最近距离（可选返回最近点）。 */
function closestBoundary(query, ring, wantPoint = false) {
  const n = query.length / 2
  const d2 = new Float64Array(n).fill(Infinity)
  const closest = wantPoint ? new Float64Array(2 * n) : null
  const m = ring.length
  for (let e = 0; e < m; e++) {
    const a = ring[e]
    const b = ring[(e + 1) % m]
    const ex = b[0] - a[0]
    const ey = b[1] - a[1]
    const den = ex * ex + ey * ey
    if (den < 1e-15) continue
    for (let i = 0; i < n; i++) {
      const qx = query[2 * i]
      const qy = query[2 * i + 1]
      let t = ((qx - a[0]) * ex + (qy - a[1]) * ey) / den
      t = t < 0 ? 0 : t > 1 ? 1 : t
      const px = a[0] + t * ex
      const py = a[1] + t * ey
      const dd = (qx - px) ** 2 + (qy - py) ** 2
      if (dd < d2[i]) {
        d2[i] = dd
        if (closest) {
          closest[2 * i] = px
          closest[2 * i + 1] = py
        }
      }
    }
  }
  const distance = new Float64Array(n)
  for (let i = 0; i < n; i++) distance[i] = Math.sqrt(d2[i])
  return { distance, closest }
}

function insideOrOn(query, ring, tolerance = 1e-7) {
  const hit = inside(query, ring)
  if (tolerance <= 0) return hit
  const missIdx = []
  for (let i = 0; i < hit.length; i++) if (!hit[i]) missIdx.push(i)
  if (!missIdx.length) return hit
  const miss = new Float64Array(missIdx.length * 2)
  missIdx.forEach((idx, k) => {
    miss[2 * k] = query[2 * idx]
    miss[2 * k + 1] = query[2 * idx + 1]
  })
  const near = nearBoundary(miss, ring, tolerance)
  missIdx.forEach((idx, k) => {
    if (near[k]) hit[idx] = 1
  })
  return hit
}

/** 轮廓点落在外轮廓内（含边界容差）的比例，以及外侧点离外轮廓的最远距离。 */
function containment(ring, outer, tolerance) {
  const flat = toFlat(ring)
  const hit = insideOrOn(flat, outer, tolerance)
  const { distance } = closestBoundary(flat, outer)
  let inCount = 0
  let maxOutside = 0
  hit.forEach((h, i) => {
    if (h) inCount++
    else maxOutside = Math.max(maxOutside, distance[i])
  })
  return { fraction: inCount / hit.length, outsideCount: hit.length - inCount, total: hit.length, maxOutside }
}

/** 去掉栅格化轮廓上的"发卡"回折（窄而长的来回毛刺）。 */
function cleanHairpins(src, diagonal) {
  let a = src.slice()
  for (let iter = 0; iter < 8; iter++) {
    let best = null
    for (let i = 0; i < a.length - 3; i++) {
      let arc = 0
      for (let j = i + 1; j < Math.min(i + 42, a.length); j++) {
        arc += dist(a[j], a[j - 1])
        if (arc > diagonal * 0.23) break
        const chord = dist(a[j], a[i])
        if (j - i >= 3 && chord < diagonal * 0.035 && arc > Math.max(chord * 2.7, diagonal * 0.045)) {
          if (!best || arc - chord > best[0]) best = [arc - chord, i, j]
        }
      }
    }
    if (!best) break
    const [, i, j] = best
    a = [...a.slice(0, i + 1), ...a.slice(j)]
  }
  return a
}

/** Chaikin 切角平滑，不会越出原轮廓凸包。 */
function chaikinRing(src, iterations = 2) {
  let a = cleanHairpins(src, ringDiagonal(src))
  for (let it = 0; it < iterations; it++) {
    const next = []
    for (let i = 0; i < a.length; i++) {
      const p = a[i]
      const q = a[(i + 1) % a.length]
      next.push([0.75 * p[0] + 0.25 * q[0], 0.75 * p[1] + 0.25 * q[1]])
      next.push([0.25 * p[0] + 0.75 * q[0], 0.25 * p[1] + 0.75 * q[1]])
    }
    a = next
  }
  return ccw(a)
}

/** 顶点处有向转角（弧度），正值左拐。 */
function vertexTurn(ring, i) {
  const n = ring.length
  const a = ring[(i - 1 + n) % n]
  const b = ring[i]
  const c = ring[(i + 1) % n]
  const ux = b[0] - a[0]
  const uy = b[1] - a[1]
  const vx = c[0] - b[0]
  const vy = c[1] - b[1]
  const ul = Math.hypot(ux, uy) || 1
  const vl = Math.hypot(vx, vy) || 1
  const cross = (ux / ul) * (vy / vl) - (uy / ul) * (vx / vl)
  const dot = Math.max(-1, Math.min(1, (ux / ul) * (vx / vl) + (uy / ul) * (vy / vl)))
  return Math.atan2(cross, dot)
}

/** 沿轮廓回退 / 前进给定弧长后的点。 */
function walkAlongRing(ring, start, arcLen, forward) {
  const n = ring.length
  let left = Math.max(0, arcLen)
  let i = start
  let x = ring[start][0]
  let y = ring[start][1]
  const step = forward ? 1 : -1
  while (left > 1e-9) {
    const j = (i + step + n) % n
    const dx = ring[j][0] - x
    const dy = ring[j][1] - y
    const seg = Math.hypot(dx, dy) || 1e-12
    if (seg >= left) {
      const t = left / seg
      return [x + dx * t, y + dy * t]
    }
    left -= seg
    x = ring[j][0]
    y = ring[j][1]
    i = j
    if (i === start && left < arcLen - 1e-9) break
  }
  return [x, y]
}

/** 以弧长窗口看局部走向变化，用于识别被折线拆散的直角。 */
function windowTurn(ring, i, halfLen) {
  const back = walkAlongRing(ring, i, halfLen, false)
  const fwd = walkAlongRing(ring, i, halfLen, true)
  const p = ring[i]
  const ux = p[0] - back[0]
  const uy = p[1] - back[1]
  const vx = fwd[0] - p[0]
  const vy = fwd[1] - p[1]
  const ul = Math.hypot(ux, uy) || 1
  const vl = Math.hypot(vx, vy) || 1
  const cross = (ux / ul) * (vy / vl) - (uy / ul) * (vx / vl)
  const dot = Math.max(-1, Math.min(1, (ux / ul) * (vx / vl) + (uy / ul) * (vy / vl)))
  return Math.atan2(cross, dot)
}

/**
 * 标记结构拐角（宁少勿多，避免把折皱钉死）：
 * - 局部弧长窗口转向 ≥ 阈值，且为非极大值
 * - 单点超大转角（≥ 50°）
 * - 很大容差的 DP 锚点（只保 L/矩形等宏观转弯）
 */
function markOuterCorners(ring, cornerDeg, windowLen) {
  const n = ring.length
  const thresh = (Math.max(12, cornerDeg) * Math.PI) / 180
  const sharp = (50 * Math.PI) / 180
  const half = Math.max(0.12, windowLen * 0.5)
  const score = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const pt = Math.abs(vertexTurn(ring, i))
    const wt = Math.abs(windowTurn(ring, i, half))
    score[i] = Math.max(pt >= sharp ? pt : 0, wt >= thresh ? wt : 0)
  }
  const corner = new Uint8Array(n)
  const nms = Math.max(4, Math.round(n * 0.012))
  for (let i = 0; i < n; i++) {
    if (score[i] < thresh) continue
    let peak = true
    for (let d = 1; d <= nms; d++) {
      if (score[(i - d + n) % n] > score[i] || score[(i + d) % n] > score[i]) {
        peak = false
        break
      }
    }
    if (peak) corner[i] = 1
  }
  const diag = ringDiagonal(ring)
  const anchors = simplifyRing(ring, Math.max(0.28, Math.min(0.55, diag * 0.045)))
  for (const a of anchors) {
    let best = 0
    let bestD = Infinity
    for (let i = 0; i < n; i++) {
      const d = dist(ring[i], a)
      if (d < bestD) {
        bestD = d
        best = i
      }
    }
    corner[best] = 1
  }
  return corner
}

/** 开折线 Chaikin，端点保持不动。 */
function chaikinOpen(pts, iterations) {
  if (pts.length < 3 || iterations <= 0) return pts.map((p) => [p[0], p[1]])
  let a = pts.map((p) => [p[0], p[1]])
  for (let it = 0; it < iterations; it++) {
    if (a.length < 3) break
    const next = [[a[0][0], a[0][1]]]
    for (let i = 0; i + 1 < a.length; i++) {
      const p = a[i]
      const q = a[i + 1]
      next.push([0.75 * p[0] + 0.25 * q[0], 0.75 * p[1] + 0.25 * q[1]])
      next.push([0.25 * p[0] + 0.75 * q[0], 0.25 * p[1] + 0.75 * q[1]])
    }
    next.push([a[a.length - 1][0], a[a.length - 1][1]])
    a = next
  }
  return a
}

/** 按弧长把开折线重采样为约 count 个点（含端点）。 */
function resampleOpen(pts, count) {
  if (pts.length < 2 || count < 2) return pts.map((p) => [p[0], p[1]])
  const seg = []
  let total = 0
  for (let i = 0; i + 1 < pts.length; i++) {
    const d = dist(pts[i], pts[i + 1])
    seg.push(d)
    total += d
  }
  if (total < 1e-9) return [[pts[0][0], pts[0][1]], [pts[pts.length - 1][0], pts[pts.length - 1][1]]]
  const out = [[pts[0][0], pts[0][1]]]
  for (let k = 1; k < count - 1; k++) {
    let target = (total * k) / (count - 1)
    let acc = 0
    for (let i = 0; i < seg.length; i++) {
      if (acc + seg[i] >= target || i === seg.length - 1) {
        const t = seg[i] < 1e-12 ? 0 : (target - acc) / seg[i]
        const p = pts[i]
        const q = pts[i + 1]
        out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t])
        break
      }
      acc += seg[i]
    }
  }
  out.push([pts[pts.length - 1][0], pts[pts.length - 1][1]])
  return out
}

/**
 * 外轮廓强平滑：Laplacian（双邻域）+ 拐角间 Chaikin。
 * 结构拐角钉住；freezeMask 可再钉住共享边。
 */
function smoothOuterContour(ring, opt, freezeMask = null) {
  const cleaned = ccw(cleanHairpins(ring, ringDiagonal(ring)))
  if (!opt.outerSmooth || cleaned.length < 4) {
    return { ring: cleaned, corners: 0, soft: 0, applied: false }
  }
  const cornerDeg = opt.outerSmoothCornerDeg ?? DEMO_POOL_DEFAULTS.outerSmoothCornerDeg
  const windowLen = opt.outerSmoothWindow ?? DEMO_POOL_DEFAULTS.outerSmoothWindow
  const passes = Math.max(1, Math.round(opt.outerSmoothPasses ?? DEMO_POOL_DEFAULTS.outerSmoothPasses))
  const alpha = Math.min(0.95, Math.max(0.05, opt.outerSmoothAlpha ?? DEMO_POOL_DEFAULTS.outerSmoothAlpha))
  const chaikinIts = Math.max(0, Math.round(opt.outerSmoothChaikin ?? DEMO_POOL_DEFAULTS.outerSmoothChaikin))
  const isCorner = markOuterCorners(cleaned, cornerDeg, windowLen)
  if (freezeMask && freezeMask.length === cleaned.length) {
    for (let i = 0; i < cleaned.length; i++) if (freezeMask[i]) isCorner[i] = 1
  }
  let corners = 0
  for (const v of isCorner) if (v) corners++
  let a = cleaned.map((p) => [p[0], p[1]])
  const n = a.length
  if (corners >= n - 1) {
    return { ring: cleaned, corners, soft: 0, applied: false }
  }

  // 1) 强 Laplacian：当前点 + 左右各两点
  //    两个关键约束（L 类型测试等采样极不均匀的轮廓会因此出尖角）：
  //    a) 拐角是屏障：邻域走到拐角为止，不跨到拐角另一条边。否则拐角旁的点会
  //       被另一条边上数米外的点拽过拐角（旧实现中 ±2 邻居跨拐角，偏差达 1.3 m）。
  //    b) 邻居按距离加权（近点权重高、远点权重低）：同一条边上 0.1 m 的近邻与
  //       数米外的远邻不能等权平均，否则长边端点附近的点会被远邻拉偏。
  for (let pass = 0; pass < passes; pass++) {
    const next = new Array(n)
    for (let i = 0; i < n; i++) {
      if (isCorner[i]) {
        next[i] = [a[i][0], a[i][1]]
        continue
      }
      const neighbours = []
      for (const step of [-1, -2]) {
        const j = (i + step + n) % n
        neighbours.push([j, step === -1 ? 2 : 1])
        if (isCorner[j]) break
      }
      for (const step of [1, 2]) {
        const j = (i + step) % n
        neighbours.push([j, step === 1 ? 2 : 1])
        if (isCorner[j]) break
      }
      let weightSum = 0
      let mx = 0
      let my = 0
      for (const [j, baseWeight] of neighbours) {
        const d = Math.hypot(a[j][0] - a[i][0], a[j][1] - a[i][1])
        const w = baseWeight / (d + 0.02)
        weightSum += w
        mx += w * a[j][0]
        my += w * a[j][1]
      }
      if (!(weightSum > 0)) {
        next[i] = [a[i][0], a[i][1]]
        continue
      }
      mx /= weightSum
      my /= weightSum
      next[i] = [a[i][0] * (1 - alpha) + alpha * mx, a[i][1] * (1 - alpha) + alpha * my]
    }
    a = next
  }

  // 2) 相邻结构拐角之间做 Chaikin，端点钉住，显著抹平段内折皱
  if (chaikinIts > 0) {
    const cornerIdx = []
    for (let i = 0; i < n; i++) if (isCorner[i]) cornerIdx.push(i)
    if (cornerIdx.length >= 1) {
      const rebuilt = []
      for (let c = 0; c < cornerIdx.length; c++) {
        const i0 = cornerIdx[c]
        const i1 = cornerIdx[(c + 1) % cornerIdx.length]
        const span = [[a[i0][0], a[i0][1]]]
        let i = (i0 + 1) % n
        while (i !== i1) {
          span.push([a[i][0], a[i][1]])
          i = (i + 1) % n
          if (span.length > n + 2) break
        }
        span.push([a[i1][0], a[i1][1]])
        const targetCount = Math.max(2, span.length)
        const smoothed = resampleOpen(chaikinOpen(span, chaikinIts), targetCount)
        for (let k = 0; k + 1 < smoothed.length; k++) rebuilt.push(smoothed[k])
      }
      if (rebuilt.length >= 3) a = rebuilt
    }
  }

  a = ccw(a)
  if (a.length < 3 || Math.abs(signedArea(a)) < 1e-9 || selfIntersections(a)) {
    return { ring: cleaned, corners, soft: Math.max(0, n - corners), applied: false, failed: true }
  }
  return { ring: a, corners, soft: Math.max(0, n - corners), applied: true }
}

/** 清洗 + 可选外轮廓平滑，供 flat / zoned 共用。 */
function finalizeOuter(raw, opt, warnings, sourceName = 'outer') {
  const base = ccw(cleanHairpins(raw, ringDiagonal(raw)))
  if (selfIntersections(base)) throw new Error(`${sourceName} self-intersects after cleaning`)
  const smooth = smoothOuterContour(base, opt)
  if (smooth.failed) warnings.push(`${sourceName} 外轮廓平滑后自相交，已回退未平滑结果`)
  else if (smooth.applied) {
    warnings.push(
      `${sourceName} 外轮廓平滑：保留 ${smooth.corners} 个结构拐角，柔化 ${smooth.soft} 个折皱点`,
    )
  }
  return { ring: smooth.ring, outerSmooth: smooth }
}

function resampleRing(a, spacing) {
  const out = []
  for (let i = 0; i < a.length; i++) {
    const p = a[i]
    const q = a[(i + 1) % a.length]
    const count = Math.max(1, Math.ceil(dist(p, q) / spacing))
    for (let t = 0; t < count; t++) {
      out.push([p[0] + ((q[0] - p[0]) * t) / count, p[1] + ((q[1] - p[1]) * t) / count])
    }
  }
  return out
}

/** CCW 轮廓的逐点外法线（用前后点切线，壁面着色更平滑）。 */
function outward(ring) {
  const n = ring.length
  return ring.map((_, i) => {
    const prev = ring[(i - 1 + n) % n]
    const next = ring[(i + 1) % n]
    const tx = next[0] - prev[0]
    const ty = next[1] - prev[1]
    const len = Math.hypot(tx, ty) || 1
    return [ty / len, -tx / len]
  })
}

/** 均匀网格空间索引，替代 cKDTree。 */
class PointGrid {
  constructor(flat, cell) {
    this.flat = flat
    this.cell = cell
    this.map = new Map()
    for (let i = 0; i < flat.length / 2; i++) {
      const key = this.key(Math.floor(flat[2 * i] / cell), Math.floor(flat[2 * i + 1] / cell))
      let bucket = this.map.get(key)
      if (!bucket) this.map.set(key, (bucket = []))
      bucket.push(i)
    }
  }

  key(ix, iy) {
    return ix * 1000003 + iy
  }

  anyWithin(x, y, r) {
    const { cell, flat } = this
    const cx = Math.floor(x / cell)
    const cy = Math.floor(y / cell)
    const span = Math.ceil(r / cell)
    const r2 = r * r
    for (let ix = cx - span; ix <= cx + span; ix++) {
      for (let iy = cy - span; iy <= cy + span; iy++) {
        const bucket = this.map.get(this.key(ix, iy))
        if (!bucket) continue
        for (const i of bucket) {
          if ((flat[2 * i] - x) ** 2 + (flat[2 * i + 1] - y) ** 2 < r2) return true
        }
      }
    }
    return false
  }

  nearest(x, y) {
    const { cell, flat } = this
    const cx = Math.floor(x / cell)
    const cy = Math.floor(y / cell)
    let best = -1
    let bestD2 = Infinity
    for (let ring = 0; ring < 4096; ring++) {
      for (let ix = cx - ring; ix <= cx + ring; ix++) {
        for (let iy = cy - ring; iy <= cy + ring; iy++) {
          if (Math.max(Math.abs(ix - cx), Math.abs(iy - cy)) !== ring) continue
          const bucket = this.map.get(this.key(ix, iy))
          if (!bucket) continue
          for (const i of bucket) {
            const d2 = (flat[2 * i] - x) ** 2 + (flat[2 * i + 1] - y) ** 2
            if (d2 < bestD2) {
              bestD2 = d2
              best = i
            }
          }
        }
      }
      if (best >= 0 && (ring * cell) ** 2 >= bestD2) break
    }
    return best
  }
}

// ---------------------------------------------------------------------------
// 网格容器
// ---------------------------------------------------------------------------

class MeshBuilder {
  constructor() {
    this.positions = []
    this.normals = []
    this.colors = []
    this.indices = []
  }

  get vertexCount() {
    return this.positions.length / 3
  }

  /** 三角形绕序与给定法线对齐（WebGL 双面材质按绕序判断正反面，demo.py 光栅器不区分）。 */
  add(vertices, normals, color, faces) {
    const offset = this.vertexCount
    const vn = vertices.map((_, i) => (Array.isArray(normals[0]) ? normals[i] : normals))
    vertices.forEach((v, i) => {
      this.positions.push(v[0], v[1], v[2])
      this.normals.push(vn[i][0], vn[i][1], vn[i][2])
      const c = Array.isArray(color[0]) ? color[i] : color
      this.colors.push(c[0], c[1], c[2])
    })
    for (const [a, b, c] of faces) {
      const p = vertices[a]
      const u = [vertices[b][0] - p[0], vertices[b][1] - p[1], vertices[b][2] - p[2]]
      const w = [vertices[c][0] - p[0], vertices[c][1] - p[1], vertices[c][2] - p[2]]
      const cr = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]
      let dot = 0
      for (const k of [a, b, c]) dot += cr[0] * vn[k][0] + cr[1] * vn[k][1] + cr[2] * vn[k][2]
      if (dot < 0) this.indices.push(a + offset, c + offset, b + offset)
      else this.indices.push(a + offset, b + offset, c + offset)
    }
  }

  /** 单张池底：统一朝上，面积加权顶点法线。 */
  floor(xy, z, faces, colors) {
    const n = z.length
    const f = Uint32Array.from(faces)
    const normals = new Float64Array(n * 3)
    for (let t = 0; t < f.length; t += 3) {
      let a = f[t]
      let b = f[t + 1]
      let c = f[t + 2]
      let cx = (xy[2 * b] - xy[2 * a]) * (xy[2 * c + 1] - xy[2 * a + 1]) - (xy[2 * b + 1] - xy[2 * a + 1]) * (xy[2 * c] - xy[2 * a])
      if (cx < 0) {
        f[t + 1] = c
        f[t + 2] = b
        ;[b, c] = [c, b]
      }
      const ux = xy[2 * b] - xy[2 * a]
      const uy = xy[2 * b + 1] - xy[2 * a + 1]
      const uz = z[b] - z[a]
      const vx = xy[2 * c] - xy[2 * a]
      const vy = xy[2 * c + 1] - xy[2 * a + 1]
      const vz = z[c] - z[a]
      const nx = uy * vz - uz * vy
      const ny = uz * vx - ux * vz
      const nz = ux * vy - uy * vx
      for (const k of [a, b, c]) {
        normals[3 * k] += nx
        normals[3 * k + 1] += ny
        normals[3 * k + 2] += nz
      }
    }
    const offset = this.vertexCount
    for (let i = 0; i < n; i++) {
      const len = Math.hypot(normals[3 * i], normals[3 * i + 1], normals[3 * i + 2]) || 1
      this.positions.push(xy[2 * i], xy[2 * i + 1], z[i])
      this.normals.push(normals[3 * i] / len, normals[3 * i + 1] / len, normals[3 * i + 2] / len)
      this.colors.push(colors[3 * i], colors[3 * i + 1], colors[3 * i + 2])
    }
    for (let t = 0; t < f.length; t++) this.indices.push(f[t] + offset)
  }

  /** 两条对应闭合环之间的条带；normals 为逐环点法线（曲面壁）或缺省为平面法线。 */
  band(a, b, color, normals = null, mask = null) {
    const count = a.length
    const c = rgb(color)
    for (let i = 0; i < count; i++) {
      if (mask && !mask[i]) continue
      const j = (i + 1) % count
      const v = [a[i], a[j], b[j], b[i]]
      let n
      if (normals) {
        n = [normals[i], normals[j], normals[j], normals[i]]
      } else {
        const u = [v[1][0] - v[0][0], v[1][1] - v[0][1], v[1][2] - v[0][2]]
        const w = [v[2][0] - v[0][0], v[2][1] - v[0][1], v[2][2] - v[0][2]]
        const cr = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]
        const len = Math.hypot(...cr) || 1
        n = [cr[0] / len, cr[1] / len, cr[2] / len]
      }
      this.add(v, n, c, [
        [0, 1, 2],
        [0, 2, 3],
      ])
    }
  }

  result() {
    return {
      positions: Float32Array.from(this.positions),
      normals: Float32Array.from(this.normals),
      colors: Float32Array.from(this.colors),
      indices: Uint32Array.from(this.indices),
    }
  }
}

const lift = (ring, z) => ring.map((p, i) => [p[0], p[1], Array.isArray(z) || ArrayBuffer.isView(z) ? z[i] : z])

// ---------------------------------------------------------------------------
// 池底三角化
// ---------------------------------------------------------------------------

/**
 * 整个外轮廓一张三角网：规则网格点 + 各区域轮廓的稠密采样点做 Delaunay，
 * 顶点/边中点/重心任一落到外轮廓外的三角形丢弃，避免凹边处三角形溢出。
 */
function triangulateFloor(outer, featureRings, spacing) {
  const [lo, hi] = ringBounds(outer)
  const x0 = lo[0] + spacing * 0.5
  const y0 = lo[1] + spacing * 0.5
  const nx = Math.max(0, Math.ceil((hi[0] - x0) / spacing))
  const ny = Math.max(0, Math.ceil((hi[1] - y0) / spacing))
  const grid = new Float64Array(nx * ny * 2)
  let g = 0
  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      grid[g++] = x0 + ix * spacing
      grid[g++] = y0 + iy * spacing
    }
  }
  const gridInside = inside(grid, outer)
  const boundarySamples = [outer, ...featureRings].map((r) => resampleRing(r, spacing))
  const boundaryFlat = toFlat(boundarySamples.flat())
  const boundaryIndex = new PointGrid(boundaryFlat, spacing)

  const seen = new Map()
  const pts = []
  const pushPoint = (x, y) => {
    const rx = Math.round(x * 1e9)
    const ry = Math.round(y * 1e9)
    const key = `${rx}_${ry}`
    if (seen.has(key)) return
    seen.set(key, pts.length / 2)
    pts.push(rx / 1e9, ry / 1e9)
  }
  for (let i = 0; i < gridInside.length; i++) {
    if (!gridInside[i]) continue
    const x = grid[2 * i]
    const y = grid[2 * i + 1]
    if (boundaryIndex.anyWithin(x, y, spacing * 0.24)) continue
    pushPoint(x, y)
  }
  for (let i = 0; i < boundaryFlat.length; i += 2) pushPoint(boundaryFlat[i], boundaryFlat[i + 1])
  if (pts.length < 6) throw new Error('Not enough points to triangulate pool floor')

  const points = Float64Array.from(pts)
  const triangles = new Delaunator(points).triangles
  const tol = Math.max(spacing * 1e-5, 1e-8)
  const vertexInside = insideOrOn(points, outer, tol)

  const candidates = []
  for (let t = 0; t < triangles.length; t += 3) {
    if (vertexInside[triangles[t]] && vertexInside[triangles[t + 1]] && vertexInside[triangles[t + 2]]) candidates.push(t)
  }
  const probes = [0, 1, 2, 3].map(() => new Float64Array(candidates.length * 2))
  candidates.forEach((t, k) => {
    const a = triangles[t]
    const b = triangles[t + 1]
    const c = triangles[t + 2]
    const ax = points[2 * a]
    const ay = points[2 * a + 1]
    const bx = points[2 * b]
    const by = points[2 * b + 1]
    const cx = points[2 * c]
    const cy = points[2 * c + 1]
    probes[0][2 * k] = (ax + bx + cx) / 3
    probes[0][2 * k + 1] = (ay + by + cy) / 3
    probes[1][2 * k] = (ax + bx) / 2
    probes[1][2 * k + 1] = (ay + by) / 2
    probes[2][2 * k] = (bx + cx) / 2
    probes[2][2 * k + 1] = (by + cy) / 2
    probes[3][2 * k] = (cx + ax) / 2
    probes[3][2 * k + 1] = (cy + ay) / 2
  })
  const probeHits = probes.map((p) => insideOrOn(p, outer, tol))

  const minTwiceArea = spacing * spacing * 1e-7
  const kept = []
  candidates.forEach((t, k) => {
    if (!probeHits.every((h) => h[k])) return
    const a = triangles[t]
    const b = triangles[t + 1]
    const c = triangles[t + 2]
    const twice = Math.abs(
      (points[2 * b] - points[2 * a]) * (points[2 * c + 1] - points[2 * a + 1]) -
        (points[2 * b + 1] - points[2 * a + 1]) * (points[2 * c] - points[2 * a]),
    )
    if (twice > minTwiceArea) kept.push(a, b, c)
  })
  if (!kept.length) throw new Error('Pool outline produced no interior triangles')

  const remap = new Int32Array(points.length / 2).fill(-1)
  let used = 0
  for (const v of kept) if (remap[v] < 0) remap[v] = used++
  const xy = new Float64Array(used * 2)
  for (let v = 0; v < remap.length; v++) {
    if (remap[v] < 0) continue
    xy[2 * remap[v]] = points[2 * v]
    xy[2 * remap[v] + 1] = points[2 * v + 1]
  }
  const faces = Uint32Array.from(kept, (v) => remap[v])
  return { xy, faces }
}

// ---------------------------------------------------------------------------
// 高度场求解
// ---------------------------------------------------------------------------

/** 池底网格上的对称图 Laplacian（CSR）。 */
function meshLaplacian(xy, faces, spacing) {
  const n = xy.length / 2
  const keys = new Float64Array(faces.length)
  for (let t = 0; t < faces.length; t += 3) {
    for (let e = 0; e < 3; e++) {
      const a = faces[t + e]
      const b = faces[t + ((e + 1) % 3)]
      keys[t + e] = a < b ? a * n + b : b * n + a
    }
  }
  keys.sort()
  const ea = []
  const eb = []
  for (let i = 0; i < keys.length; i++) {
    if (i && keys[i] === keys[i - 1]) continue
    const a = Math.floor(keys[i] / n)
    ea.push(a)
    eb.push(keys[i] - a * n)
  }
  const degree = new Int32Array(n)
  for (let e = 0; e < ea.length; e++) {
    degree[ea[e]]++
    degree[eb[e]]++
  }
  const rowPtr = new Int32Array(n + 1)
  for (let i = 0; i < n; i++) rowPtr[i + 1] = rowPtr[i] + degree[i]
  const col = new Int32Array(rowPtr[n])
  const w = new Float64Array(rowPtr[n])
  const fill = rowPtr.slice(0, n)
  const diag = new Float64Array(n)
  const diag2 = new Float64Array(n)
  for (let e = 0; e < ea.length; e++) {
    const a = ea[e]
    const b = eb[e]
    const len = Math.hypot(xy[2 * a] - xy[2 * b], xy[2 * a + 1] - xy[2 * b + 1])
    const weight = spacing / Math.max(len, spacing * 1e-6)
    col[fill[a]] = b
    w[fill[a]++] = weight
    col[fill[b]] = a
    w[fill[b]++] = weight
    diag[a] += weight
    diag[b] += weight
    diag2[a] += weight * weight
    diag2[b] += weight * weight
  }
  return { n, rowPtr, col, w, diag, diag2 }
}

const RIDGE = 1e-10

/** out[k] = (A v)[F[k]]，A = λ1·L + λ2·LᵀL + ridge·I；只在 F 及其一环邻域上计算。 */
function applyA(L, l1, l2, v, F, F1, t, out) {
  const { rowPtr, col, w, diag } = L
  for (const j of F1) {
    let s = diag[j] * v[j]
    for (let k = rowPtr[j]; k < rowPtr[j + 1]; k++) s -= w[k] * v[col[k]]
    t[j] = s
  }
  for (let k = 0; k < F.length; k++) {
    const i = F[k]
    let s = diag[i] * t[i]
    for (let m = rowPtr[i]; m < rowPtr[i + 1]; m++) s -= w[m] * t[col[m]]
    out[k] = l1 * t[i] + l2 * s + RIDGE * v[i]
  }
}

function neighborhood(L, F) {
  const mark = new Uint8Array(L.n)
  const out = []
  const push = (i) => {
    if (!mark[i]) {
      mark[i] = 1
      out.push(i)
    }
  }
  for (const i of F) {
    push(i)
    for (let k = L.rowPtr[i]; k < L.rowPtr[i + 1]; k++) push(L.col[k])
  }
  return Int32Array.from(out)
}

/**
 * 在自由集 F 上做 Jacobi 预条件共轭梯度，其余顶点视为固定值；原地更新 z（z 在 F 上即初值）。
 * 收敛判据 ||r|| <= relTol·||b||，b 为固定顶点贡献的右端项，与初值好坏无关。
 */
function pcgSolve(L, l1, l2, z, F, work, relTol = 1e-6, maxIter = 6000) {
  const m = F.length
  if (!m) return 0
  const F1 = neighborhood(L, F)
  const { t, pFull } = work
  const r = new Float64Array(m)
  const saved = new Float64Array(m)
  for (let k = 0; k < m; k++) {
    saved[k] = z[F[k]]
    z[F[k]] = 0
  }
  applyA(L, l1, l2, z, F, F1, t, r)
  let b2 = 0
  for (let k = 0; k < m; k++) {
    b2 += r[k] * r[k]
    z[F[k]] = saved[k]
  }
  applyA(L, l1, l2, z, F, F1, t, r)
  for (let k = 0; k < m; k++) r[k] = -r[k]
  const minv = new Float64Array(m)
  for (let k = 0; k < m; k++) {
    const i = F[k]
    minv[k] = 1 / (l1 * L.diag[i] + l2 * (L.diag[i] ** 2 + L.diag2[i]) + RIDGE)
  }
  const zc = new Float64Array(m)
  const p = new Float64Array(m)
  const q = new Float64Array(m)
  let rz = 0
  let r0 = 0
  for (let k = 0; k < m; k++) {
    zc[k] = r[k] * minv[k]
    p[k] = zc[k]
    rz += r[k] * zc[k]
    r0 += r[k] * r[k]
  }
  const tol2 = Math.max(b2 * relTol * relTol, 1e-24)
  pFull.fill(0)
  let iter = 0
  for (; iter < maxIter && r0 > tol2; iter++) {
    for (let k = 0; k < m; k++) pFull[F[k]] = p[k]
    applyA(L, l1, l2, pFull, F, F1, t, q)
    let pq = 0
    for (let k = 0; k < m; k++) pq += p[k] * q[k]
    if (!(pq > 0)) break
    const alpha = rz / pq
    let rr = 0
    for (let k = 0; k < m; k++) {
      z[F[k]] += alpha * p[k]
      r[k] -= alpha * q[k]
      rr += r[k] * r[k]
    }
    if (rr <= tol2) {
      iter++
      break
    }
    let rzNew = 0
    for (let k = 0; k < m; k++) {
      zc[k] = r[k] * minv[k]
      rzNew += r[k] * zc[k]
    }
    const beta = rzNew / rz
    rz = rzNew
    for (let k = 0; k < m; k++) p[k] = zc[k] + beta * p[k]
  }
  return iter
}

/**
 * 盒约束 [-drop, 0] 的凸二次规划：先无约束 PCG，越界点钉在边界上重解，
 * 再按梯度符号释放可回到内部的点（主动集法），对应 demo.py 的 L-BFGS-B。
 */
function solveBounded(L, l1, l2, z, unknown, lower, upper, warmStart = false) {
  const n = L.n
  const work = { t: new Float64Array(n), pFull: new Float64Array(n) }
  const state = new Int8Array(n)
  if (warmStart) {
    for (const i of unknown) {
      if (z[i] <= lower + 1e-9) state[i] = -1
      else if (z[i] >= upper - 1e-9) state[i] = 1
    }
  }
  let iterations = 0
  let rounds = 0
  const gtol = 1e-8
  for (; rounds < 24; rounds++) {
    const F = Int32Array.from(unknown.filter((i) => state[i] === 0))
    iterations += pcgSolve(L, l1, l2, z, F, work)
    let changed = 0
    for (const i of F) {
      if (z[i] < lower) {
        z[i] = lower
        state[i] = -1
        changed++
      } else if (z[i] > upper) {
        z[i] = upper
        state[i] = 1
        changed++
      }
    }
    if (changed) continue
    const B = Int32Array.from(unknown.filter((i) => state[i] !== 0))
    if (!B.length) break
    const g = new Float64Array(B.length)
    applyA(L, l1, l2, z, B, neighborhood(L, B), work.t, g)
    B.forEach((i, k) => {
      if ((state[i] === -1 && g[k] < -gtol) || (state[i] === 1 && g[k] > gtol)) {
        state[i] = 0
        changed++
      }
    })
    if (!changed) break
  }
  let activeBounds = 0
  for (const i of unknown) if (z[i] <= lower + 1e-6 || z[i] >= upper - 1e-6) activeBounds++
  return { iterations, rounds: rounds + 1, activeBounds }
}

/** 斜坡参数：浅区边界处 0，深区边界处 1（按到两条边界的相对距离）。 */
function slopeParameter(query, shallow, deep) {
  const ds = closestBoundary(query, shallow).distance
  const dd = closestBoundary(query, deep).distance
  return ds.map((s, i) => {
    const den = s + dd[i]
    return den > 1e-12 ? s / den : 0.5
  })
}

const REGION = { UNKNOWN: -1, OUTER: 0, SHALLOW: 1, DEEP: 2, SLOPE: 10 }

/**
 * 外沿顶点的高度。demo.py 一律钉 0；wallFollowsFloor 时，落在区域内或离区域不超过
 * OUTER_CONTACT_TOL 的外沿顶点取该区域的高度（贴墙的深区不再在墙根陡升到 0）。
 */
function assignOuterHeights(xy, outerIdx, shallows, slopeSpecs, deep, drop, z, fixed, region, followFloor) {
  const pending = followFloor ? outerIdx.filter((i) => region[i] === REGION.UNKNOWN) : outerIdx
  let followed = followFloor ? outerIdx.length - pending.length : 0
  const query = new Float64Array(pending.length * 2)
  pending.forEach((i, k) => {
    query[2 * k] = xy[2 * i]
    query[2 * k + 1] = xy[2 * i + 1]
  })
  const best = new Float64Array(pending.length).fill(Infinity)
  const owner = new Int16Array(pending.length).fill(REGION.OUTER)
  if (followFloor) {
    const candidates = [
      ...shallows.map((ring) => [ring, REGION.SHALLOW]),
      ...slopeSpecs.map((spec, index) => [spec.ring, REGION.SLOPE + index]),
      [deep, REGION.DEEP],
    ]
    for (const [ring, code] of candidates) {
      const { distance } = closestBoundary(query, ring)
      distance.forEach((d, k) => {
        if (d <= OUTER_CONTACT_TOL && d < best[k]) {
          best[k] = d
          owner[k] = code
        }
      })
    }
  }
  pending.forEach((i, k) => {
    const code = owner[k]
    fixed[i] = 1
    region[i] = code
    if (code === REGION.OUTER || code === REGION.SHALLOW) {
      z[i] = 0
    } else if (code === REGION.DEEP) {
      z[i] = -drop
    } else {
      const spec = slopeSpecs[code - REGION.SLOPE]
      const t = slopeParameter(query.subarray(2 * k, 2 * k + 2), shallows[spec.matchedShallowIndex], deep)
      z[i] = -drop * t[0]
    }
    if (code !== REGION.OUTER) followed++
  })
  return followed
}

function solveHeightField(xy, faces, outer, shallows, slopeSpecs, deep, drop, spacing, l1, l2, initial = null, followFloor = false) {
  const n = xy.length / 2
  const tol = Math.max(spacing * 1e-5, 1e-8)
  const onOuter = nearBoundary(xy, outer, tol)
  const inShallow = new Uint8Array(n)
  for (const s of shallows) {
    const hit = insideOrOn(xy, s, tol)
    for (let i = 0; i < n; i++) inShallow[i] |= hit[i]
  }
  const inDeep = insideOrOn(xy, deep, tol)

  // 优先级与 demo.py 一致：浅区 → 各斜坡（后者覆盖前者）→ 深区 → 外沿
  const fixed = new Uint8Array(n)
  const z = new Float64Array(n)
  const region = new Int16Array(n).fill(REGION.UNKNOWN)
  for (let i = 0; i < n; i++) {
    if (inShallow[i]) {
      z[i] = 0
      fixed[i] = 1
      region[i] = REGION.SHALLOW
    }
  }
  const slopeOverlap = new Uint8Array(n)
  slopeSpecs.forEach((spec, index) => {
    const hit = insideOrOn(xy, spec.ring, tol)
    const idx = []
    for (let i = 0; i < n; i++) if (hit[i]) idx.push(i)
    const query = new Float64Array(idx.length * 2)
    idx.forEach((i, k) => {
      query[2 * k] = xy[2 * i]
      query[2 * k + 1] = xy[2 * i + 1]
    })
    const t = slopeParameter(query, shallows[spec.matchedShallowIndex], deep)
    idx.forEach((i, k) => {
      slopeOverlap[i]++
      z[i] = -drop * t[k]
      fixed[i] = 1
      region[i] = REGION.SLOPE + index
    })
  })
  const outerIdx = []
  for (let i = 0; i < n; i++) {
    if (inDeep[i]) {
      z[i] = -drop
      fixed[i] = 1
      region[i] = REGION.DEEP
    }
    if (onOuter[i]) outerIdx.push(i)
  }
  const outerFollowed = assignOuterHeights(xy, outerIdx, shallows, slopeSpecs, deep, drop, z, fixed, region, followFloor)
  const unknown = []
  for (let i = 0; i < n; i++) if (!fixed[i]) unknown.push(i)
  if (unknown.length === n) throw new Error('No fixed height constraints were found')
  if (initial) {
    for (const i of unknown) z[i] = Math.min(0, Math.max(-drop, initial(xy[2 * i], xy[2 * i + 1])))
  }

  const L = meshLaplacian(xy, faces, spacing)
  const stats = solveBounded(L, l1, l2, z, unknown, -drop, 0, !!initial)
  let overlapping = 0
  for (const c of slopeOverlap) if (c > 1) overlapping++
  return {
    z,
    region,
    solver: {
      fixedVertices: n - unknown.length,
      unknownVertices: unknown.length,
      activeBoundVertices: stats.activeBounds,
      iterations: stats.iterations,
      activeSetRounds: stats.rounds,
      lambdaLaplacian: l1,
      lambdaBiharmonic: l2,
      overlappingSlopeVertices: overlapping,
      outerFollowedVertices: outerFollowed,
    },
  }
}

/** 在粗网格上按重心坐标插值高度，落在网格外时取最近顶点。 */
function meshInterpolator({ xy, faces, z, spacing }) {
  const cell = spacing * 2
  const buckets = new Map()
  const key = (ix, iy) => ix * 1000003 + iy
  for (let t = 0; t < faces.length; t += 3) {
    const xs = [xy[2 * faces[t]], xy[2 * faces[t + 1]], xy[2 * faces[t + 2]]]
    const ys = [xy[2 * faces[t] + 1], xy[2 * faces[t + 1] + 1], xy[2 * faces[t + 2] + 1]]
    for (let ix = Math.floor(Math.min(...xs) / cell); ix <= Math.floor(Math.max(...xs) / cell); ix++) {
      for (let iy = Math.floor(Math.min(...ys) / cell); iy <= Math.floor(Math.max(...ys) / cell); iy++) {
        const k = key(ix, iy)
        let bucket = buckets.get(k)
        if (!bucket) buckets.set(k, (bucket = []))
        bucket.push(t)
      }
    }
  }
  const vertexIndex = new PointGrid(xy, spacing)
  return (x, y) => {
    const bucket = buckets.get(key(Math.floor(x / cell), Math.floor(y / cell)))
    if (bucket) {
      for (const t of bucket) {
        const [a, b, c] = [faces[t], faces[t + 1], faces[t + 2]]
        const ax = xy[2 * a]
        const ay = xy[2 * a + 1]
        const v0x = xy[2 * b] - ax
        const v0y = xy[2 * b + 1] - ay
        const v1x = xy[2 * c] - ax
        const v1y = xy[2 * c + 1] - ay
        const det = v0x * v1y - v1x * v0y
        if (Math.abs(det) < 1e-15) continue
        const px = x - ax
        const py = y - ay
        const u = (px * v1y - v1x * py) / det
        const v = (v0x * py - px * v0y) / det
        if (u >= -1e-9 && v >= -1e-9 && u + v <= 1 + 1e-9) return z[a] + u * (z[b] - z[a]) + v * (z[c] - z[a])
      }
    }
    return z[vertexIndex.nearest(x, y)]
  }
}

/**
 * 由粗到细逐级求解高度场（cascadic）：粗网格解插值为细网格初值，CG 迭代次数大幅下降。
 * 图 Laplacian 下能量约为 λ1∫|∇z|² + λ2·h²∫(Δz)²，粗层按 (h_f/h_c)² 缩放 λ2 以逼近同一连续问题。
 */
function solveHeightFieldCascade(outer, featureRings, shallows, slopeSpecs, deep, drop, opt) {
  const fine = opt.meshResolution
  const levels = [fine]
  while (levels.length < 4 && levels[levels.length - 1] * 2 <= 0.4 + 1e-9) levels.push(levels[levels.length - 1] * 2)
  levels.reverse()
  let coarse = null
  const levelStats = []
  for (const h of levels) {
    const isFine = h === fine
    let tri
    try {
      tri = triangulateFloor(outer, featureRings, h)
    } catch (e) {
      if (isFine) throw e
      continue
    }
    const l2 = opt.lambdaBiharmonic * (fine / h) ** 2
    const sol = solveHeightField(
      tri.xy,
      tri.faces,
      outer,
      shallows,
      slopeSpecs,
      deep,
      drop,
      h,
      opt.lambdaLaplacian,
      l2,
      coarse ? meshInterpolator(coarse) : null,
      opt.wallFollowsFloor,
    )
    levelStats.push({ spacing: h, unknown: sol.solver.unknownVertices, iterations: sol.solver.iterations, rounds: sol.solver.activeSetRounds })
    if (isFine) {
      sol.solver.iterations = levelStats.reduce((s, l) => s + l.iterations, 0)
      sol.solver.levels = levelStats
      sol.solver.lambdaBiharmonic = opt.lambdaBiharmonic
      return { ...tri, ...sol }
    }
    coarse = { xy: tri.xy, faces: tri.faces, z: sol.z, spacing: h }
  }
  throw new Error('Height field cascade produced no fine level')
}

function slopeMeshAngles(xy, faces, z, slopeSpecs) {
  const centers = new Float64Array((faces.length / 3) * 2)
  for (let t = 0, k = 0; t < faces.length; t += 3, k++) {
    centers[2 * k] = (xy[2 * faces[t]] + xy[2 * faces[t + 1]] + xy[2 * faces[t + 2]]) / 3
    centers[2 * k + 1] = (xy[2 * faces[t] + 1] + xy[2 * faces[t + 1] + 1] + xy[2 * faces[t + 2] + 1]) / 3
  }
  return slopeSpecs.map((spec) => {
    const hit = inside(centers, spec.ring)
    const angles = []
    for (let k = 0; k < hit.length; k++) {
      if (!hit[k]) continue
      const [a, b, c] = [faces[3 * k], faces[3 * k + 1], faces[3 * k + 2]]
      const m00 = xy[2 * b] - xy[2 * a]
      const m01 = xy[2 * b + 1] - xy[2 * a + 1]
      const m10 = xy[2 * c] - xy[2 * a]
      const m11 = xy[2 * c + 1] - xy[2 * a + 1]
      const det = m00 * m11 - m01 * m10
      if (Math.abs(det) < 1e-12) continue
      const dz1 = z[b] - z[a]
      const dz2 = z[c] - z[a]
      const gx = (dz1 * m11 - dz2 * m01) / det
      const gy = (m00 * dz2 - m10 * dz1) / det
      angles.push((Math.atan(Math.hypot(gx, gy)) * 180) / Math.PI)
    }
    angles.sort((p, q) => p - q)
    return {
      meshMean: angles.length ? angles.reduce((s, v) => s + v, 0) / angles.length : null,
      meshP95: angles.length ? quantile(angles, 0.95) : null,
      triangleCount: angles.length,
    }
  })
}

function floorArea(xy, faces) {
  let s = 0
  for (let t = 0; t < faces.length; t += 3) {
    const [a, b, c] = [faces[t], faces[t + 1], faces[t + 2]]
    s += Math.abs((xy[2 * b] - xy[2 * a]) * (xy[2 * c + 1] - xy[2 * a + 1]) - (xy[2 * b + 1] - xy[2 * a + 1]) * (xy[2 * c] - xy[2 * a]))
  }
  return s * 0.5
}

function solidColors(count, code) {
  const c = rgb(code)
  const out = new Float64Array(count * 3)
  for (let i = 0; i < count; i++) out.set(c, 3 * i)
  return out
}

function coverageWarning(coverage, warnings) {
  if (coverage < 0.97 || coverage > 1.03) {
    warnings.push(`池底三角网覆盖率 ${coverage.toFixed(3)}，期望约 1.0`)
  }
}

// ---------------------------------------------------------------------------
// 缺 shape 时合成外轮廓
// ---------------------------------------------------------------------------

/** 一维平方距离变换（Felzenszwalb–Huttenlocher），f/d 均为平方距离。 */
function edt1d(f, len, d, v, z) {
  let k = 0
  v[0] = 0
  z[0] = -Infinity
  z[1] = Infinity
  for (let q = 1; q < len; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k])
    while (s <= z[k]) {
      k--
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k])
    }
    k++
    v[k] = q
    z[k] = s
    z[k + 1] = Infinity
  }
  k = 0
  for (let q = 0; q < len; q++) {
    while (z[k + 1] < q) k++
    d[q] = (q - v[k]) ** 2 + f[v[k]]
  }
}

/** 精确欧氏距离变换：每格到最近 seed 格中心的距离（单位：格）。 */
function distanceTransform(seed, nx, ny) {
  const BIG = 1e20
  const grid = new Float64Array(nx * ny)
  for (let i = 0; i < grid.length; i++) grid[i] = seed[i] ? 0 : BIG
  const n = Math.max(nx, ny)
  const f = new Float64Array(n)
  const d = new Float64Array(n)
  const v = new Int32Array(n)
  const z = new Float64Array(n + 1)
  for (let ix = 0; ix < nx; ix++) {
    for (let iy = 0; iy < ny; iy++) f[iy] = grid[iy * nx + ix]
    edt1d(f, ny, d, v, z)
    for (let iy = 0; iy < ny; iy++) grid[iy * nx + ix] = d[iy]
  }
  for (let iy = 0; iy < ny; iy++) {
    const row = iy * nx
    for (let ix = 0; ix < nx; ix++) f[ix] = grid[row + ix]
    edt1d(f, nx, d, v, z)
    for (let ix = 0; ix < nx; ix++) grid[row + ix] = Math.sqrt(d[ix])
  }
  return grid
}

/**
 * 标量场 field（nx×ny 个格点）在 0 等值线处的闭合环，field > 0 为内部。
 * 调用方保证最外一圈格点都在外部，所以每条等值线都闭合。
 */
function marchingSquares(field, nx, ny, x0, y0, h) {
  const at = (ix, iy) => field[iy * nx + ix]
  const points = new Map()
  const links = new Map()
  // 四条边：0 下、1 右、2 上、3 左；边按其起点格点 + 方向编码，相邻方格共享
  const edgeKey = (ix, iy, e) => {
    if (e === 0) return 2 * (iy * nx + ix)
    if (e === 2) return 2 * ((iy + 1) * nx + ix)
    if (e === 3) return 2 * (iy * nx + ix) + 1
    return 2 * (iy * nx + ix + 1) + 1
  }
  const edgePoint = (ix, iy, e) => {
    const [ax, ay, bx, by] = [
      [ix, iy, ix + 1, iy],
      [ix + 1, iy, ix + 1, iy + 1],
      [ix, iy + 1, ix + 1, iy + 1],
      [ix, iy, ix, iy + 1],
    ][e]
    const fa = at(ax, ay)
    const fb = at(bx, by)
    const t = fa / (fa - fb)
    return [x0 + (ax + (bx - ax) * t) * h, y0 + (ay + (by - ay) * t) * h]
  }
  const link = (ix, iy, e0, e1) => {
    const k0 = edgeKey(ix, iy, e0)
    const k1 = edgeKey(ix, iy, e1)
    if (!points.has(k0)) points.set(k0, edgePoint(ix, iy, e0))
    if (!points.has(k1)) points.set(k1, edgePoint(ix, iy, e1))
    for (const [a, b] of [
      [k0, k1],
      [k1, k0],
    ]) {
      let list = links.get(a)
      if (!list) links.set(a, (list = []))
      list.push(b)
    }
  }
  const SEGMENTS = [[], [[3, 0]], [[0, 1]], [[3, 1]], [[1, 2]], null, [[0, 2]], [[3, 2]], [[2, 3]], [[0, 2]], null, [[1, 2]], [[3, 1]], [[0, 1]], [[3, 0]], []]
  for (let iy = 0; iy < ny - 1; iy++) {
    for (let ix = 0; ix < nx - 1; ix++) {
      const a = at(ix, iy) > 0
      const b = at(ix + 1, iy) > 0
      const c = at(ix + 1, iy + 1) > 0
      const d = at(ix, iy + 1) > 0
      const code = (a ? 1 : 0) | (b ? 2 : 0) | (c ? 4 : 0) | (d ? 8 : 0)
      let segs = SEGMENTS[code]
      if (!segs) {
        // 鞍点：按方格中心的值决定对角两角是否连通
        const center = (at(ix, iy) + at(ix + 1, iy) + at(ix + 1, iy + 1) + at(ix, iy + 1)) / 4 > 0
        const aAndC = code === 5
        segs =
          center === aAndC
            ? [
                [0, 1],
                [2, 3],
              ]
            : [
                [3, 0],
                [1, 2],
              ]
      }
      for (const [e0, e1] of segs) link(ix, iy, e0, e1)
    }
  }

  const visited = new Set()
  const rings = []
  for (const start of links.keys()) {
    if (visited.has(start)) continue
    const ring = []
    let prev = -1
    let cur = start
    while (!visited.has(cur)) {
      visited.add(cur)
      ring.push(points.get(cur))
      const [p, q] = links.get(cur)
      const next = p !== prev ? p : q
      prev = cur
      cur = next
    }
    if (ring.length >= 3) rings.push(ring)
  }
  return rings
}

/** 闭合环的 Douglas–Peucker 抽稀。 */
function simplifyRing(ring, tolerance) {
  const n = ring.length
  if (n < 8) return ring
  let far = 0
  for (let i = 1; i < n; i++) if (dist(ring[i], ring[0]) > dist(ring[far], ring[0])) far = i
  const keep = new Uint8Array(n)
  keep[0] = 1
  keep[far] = 1
  const segDist = (p, a, b) => {
    const ex = b[0] - a[0]
    const ey = b[1] - a[1]
    const den = ex * ex + ey * ey
    if (den < 1e-15) return dist(p, a)
    const t = Math.min(1, Math.max(0, ((p[0] - a[0]) * ex + (p[1] - a[1]) * ey) / den))
    return Math.hypot(p[0] - a[0] - t * ex, p[1] - a[1] - t * ey)
  }
  const stack = [
    [0, far],
    [far, n],
  ]
  while (stack.length) {
    const [i, j] = stack.pop()
    const a = ring[i]
    const b = ring[j % n]
    let best = -1
    let bestD = tolerance
    for (let k = i + 1; k < j; k++) {
      const dk = segDist(ring[k], a, b)
      if (dk > bestD) {
        bestD = dk
        best = k
      }
    }
    if (best >= 0) {
      keep[best] = 1
      stack.push([i, best], [best, j])
    }
  }
  return ring.filter((_, i) => keep[i])
}

function convexHull(points) {
  const pts = points.slice().sort((p, q) => p[0] - q[0] || p[1] - q[1])
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const half = (list) => {
    const out = []
    for (const p of list) {
      while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop()
      out.push(p)
    }
    out.pop()
    return out
  }
  return [...half(pts), ...half(pts.reverse())]
}

/**
 * 由各分区轮廓合成泳池外轮廓：栅格化分区并集（或凸包），闭运算补上分区间的缝，
 * 再整体外扩 margin，用 marching squares 取最大的那条外边界。
 * 多扩一格，保证分区轮廓点都落在外轮廓内（贴墙判断容差 OUTER_CONTACT_TOL 远大于一格）。
 */
function synthesizeOuter(zoneRings, strategy, margin, meshResolution) {
  const h = Math.min(0.05, Math.max(0.02, meshResolution * 0.5))
  const bridge = strategy === 'hull' ? 0 : FALLBACK_GAP_BRIDGE
  const grow = bridge + Math.max(0, margin) + h
  const pad = grow + h * 3
  const [lo, hi] = ringBounds(zoneRings.flat())
  const x0 = lo[0] - pad
  const y0 = lo[1] - pad
  const nx = Math.ceil((hi[0] + pad - x0) / h) + 1
  const ny = Math.ceil((hi[1] + pad - y0) / h) + 1
  const cells = new Float64Array(nx * ny * 2)
  for (let iy = 0, k = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++, k += 2) {
      cells[k] = x0 + ix * h
      cells[k + 1] = y0 + iy * h
    }
  }
  const sources = strategy === 'hull' ? [convexHull(zoneRings.flat())] : zoneRings
  const seed = new Uint8Array(nx * ny)
  for (const ring of sources) {
    const hit = insideOrOn(cells, ring, h * 0.5)
    for (let i = 0; i < seed.length; i++) seed[i] |= hit[i]
  }
  // 闭运算 + 外扩：先膨胀 grow，再腐蚀 bridge
  const toSeed = distanceTransform(seed, nx, ny)
  const outside = new Uint8Array(nx * ny)
  for (let i = 0; i < outside.length; i++) outside[i] = toSeed[i] * h > grow ? 1 : 0
  const toOutside = distanceTransform(outside, nx, ny)
  const field = new Float64Array(nx * ny)
  for (let i = 0; i < field.length; i++) field[i] = toOutside[i] * h - bridge - h * 0.5

  const rings = marchingSquares(field, nx, ny, x0, y0, h)
  if (!rings.length) throw new Error('无法由分区轮廓合成外轮廓')
  let best = rings[0]
  for (const r of rings) if (Math.abs(signedArea(r)) > Math.abs(signedArea(best))) best = r
  return ccw(simplifyRing(best, h * 0.3))
}

// ---------------------------------------------------------------------------
// 三种场景
// ---------------------------------------------------------------------------

function buildFlatPool(raw, opt, sourceName) {
  const warnings = []
  const { ring: outer, outerSmooth } = finalizeOuter(raw, opt, warnings, sourceName)
  const depth = opt.deepDepth
  const mesh = new MeshBuilder()
  const { xy, faces } = triangulateFloor(outer, [], opt.meshResolution)
  const z = new Float64Array(xy.length / 2).fill(-depth)
  mesh.floor(xy, z, faces, solidColors(z.length, DEMO_POOL_COLORS.deepFloor))
  const coverage = floorArea(xy, faces) / Math.abs(signedArea(outer))
  coverageWarning(coverage, warnings)
  return {
    mode: 'flat-deep',
    base: mesh.result(),
    shells: [{ ring: outer, floor: -depth, mask: null }],
    featureLines: [],
    floorZRange: [-depth, -depth],
    report: {
      deepDrop: depth,
      vertices: z.length,
      triangles: faces.length / 3,
      coverage,
      outerSmooth: {
        applied: outerSmooth.applied,
        corners: outerSmooth.corners,
        soft: outerSmooth.soft,
      },
      solver: { mode: 'constant-depth' },
      warnings,
    },
  }
}

function sharedBoundaryMask(ring, other, tolerance) {
  const mid = new Float64Array(ring.length * 2)
  ring.forEach((p, i) => {
    const q = ring[(i + 1) % ring.length]
    mid[2 * i] = (p[0] + q[0]) / 2
    mid[2 * i + 1] = (p[1] + q[1]) / 2
  })
  const { distance } = closestBoundary(mid, other)
  return Array.from(distance, (d) => d <= tolerance)
}

function sharedLength(ring, mask) {
  let s = 0
  ring.forEach((p, i) => {
    if (mask[i]) s += dist(p, ring[(i + 1) % ring.length])
  })
  return s
}

function addStepTransition(mesh, high, low, shared, depth) {
  mesh.band(lift(high, -depth), lift(high, 0), DEMO_POOL_COLORS.riser, null, shared)
  const deepColor = rgb(DEMO_POOL_COLORS.deepFloor)
  shared.forEach((use, i) => {
    if (!use) return
    const j = (i + 1) % high.length
    const edge = toFlat([high[i], high[j]])
    const { closest } = closestBoundary(edge, low, true)
    mesh.add(
      [
        [high[i][0], high[i][1], -depth],
        [high[j][0], high[j][1], -depth],
        [closest[2], closest[3], -depth],
        [closest[0], closest[1], -depth],
      ],
      [0, 0, 1],
      deepColor,
      [
        [0, 1, 2],
        [0, 2, 3],
      ],
    )
  })
}

function buildSplitLevelPool(shallowRaw, deepRaw, opt) {
  // 共享台阶边钉住不平滑，只柔化两侧外露墙面折皱
  let shallow = ccw(cleanHairpins(shallowRaw, ringDiagonal(shallowRaw)))
  let deep = ccw(cleanHairpins(deepRaw, ringDiagonal(deepRaw)))
  if (selfIntersections(shallow)) throw new Error('shallowArea[0].contour self-intersects after cleaning')
  if (selfIntersections(deep)) throw new Error('deepArea.contour self-intersects after cleaning')
  const diagonal = ringDiagonal([...shallow, ...deep])
  const contactTolerance = Math.max(opt.meshResolution * 2.5, diagonal * 0.02, 1e-4)
  const shallowShared = sharedBoundaryMask(shallow, deep, contactTolerance)
  const deepShared = sharedBoundaryMask(deep, shallow, contactTolerance)
  const shallowSharedLength = sharedLength(shallow, shallowShared)
  const deepSharedLength = sharedLength(deep, deepShared)
  if (shallowSharedLength < opt.meshResolution || deepSharedLength < opt.meshResolution) {
    throw new Error('Shallow and deep contours do not share a measurable step boundary')
  }

  const warnings = []
  const shallowSmooth = smoothOuterContour(shallow, opt, shallowShared)
  const deepSmooth = smoothOuterContour(deep, opt, deepShared)
  if (shallowSmooth.failed || deepSmooth.failed) {
    warnings.push('高低台外轮廓平滑后自相交，已回退未平滑结果')
  } else if (shallowSmooth.applied || deepSmooth.applied) {
    shallow = shallowSmooth.ring
    deep = deepSmooth.ring
    warnings.push(
      `外轮廓平滑：浅区拐角 ${shallowSmooth.corners}/柔化 ${shallowSmooth.soft}，深区拐角 ${deepSmooth.corners}/柔化 ${deepSmooth.soft}`,
    )
  }
  const outerSmoothMeta = {
    applied: !!(shallowSmooth.applied || deepSmooth.applied),
    corners: (shallowSmooth.corners || 0) + (deepSmooth.corners || 0),
    soft: (shallowSmooth.soft || 0) + (deepSmooth.soft || 0),
  }

  const depth = opt.deepDepth
  const mesh = new MeshBuilder()
  let vertices = 0
  let triangles = 0
  let areaMesh = 0
  let areaRing = 0
  for (const [ring, z0, color] of [
    [shallow, 0, DEMO_POOL_COLORS.shallowFloor],
    [deep, -depth, DEMO_POOL_COLORS.deepFloor],
  ]) {
    const { xy, faces } = triangulateFloor(ring, [], opt.meshResolution)
    const z = new Float64Array(xy.length / 2).fill(z0)
    mesh.floor(xy, z, faces, solidColors(z.length, color))
    vertices += z.length
    triangles += faces.length / 3
    areaMesh += floorArea(xy, faces)
    areaRing += Math.abs(signedArea(ring))
  }
  addStepTransition(mesh, shallow, deep, shallowShared, depth)

  const stepLines = []
  shallowShared.forEach((use, i) => {
    if (!use) return
    const j = (i + 1) % shallow.length
    stepLines.push([
      [shallow[i][0], shallow[i][1], 0.004],
      [shallow[j][0], shallow[j][1], 0.004],
    ])
  })
  const coverage = areaMesh / areaRing
  coverageWarning(coverage, warnings)
  return {
    mode: 'split-level-flat',
    base: mesh.result(),
    shells: [
      { ring: shallow, floor: 0, mask: shallowShared.map((v) => !v) },
      { ring: deep, floor: -depth, mask: deepShared.map((v) => !v) },
    ],
    featureLines: stepLines,
    floorZRange: [-depth, 0],
    report: {
      deepDrop: depth,
      vertices,
      triangles,
      coverage,
      stepHeight: depth,
      sharedBoundaryLength: (shallowSharedLength + deepSharedLength) / 2,
      outerSmooth: outerSmoothMeta,
      solver: { mode: 'two-constant-platforms' },
      warnings,
    },
  }
}

function buildZonedPool(d, opt) {
  const shallowData = d.shallowArea
  const slopes = d.slopeAreas
  if (!Array.isArray(shallowData) || !shallowData.length || !Array.isArray(slopes) || !slopes.length) {
    throw new Error('Zoned pools require at least one shallowArea and one slopeAreas entry')
  }
  const warnings = []
  // demo.py 遇到自相交直接报错；这里先去掉小回环，仍自相交才报错
  const zoneRing = (raw, name) => {
    let ring = parsePoints(raw, name)
    if (selfIntersections(ring)) {
      const fixed = untangleRing(ring)
      if (selfIntersections(fixed.ring) || fixed.ring.length < 3) throw new Error(`${name} self-intersects`)
      warnings.push(`${name} 自相交，已去掉 ${fixed.removed} 处小回环`)
      ring = fixed.ring
    }
    return ring
  }
  const shallows = shallowData.map((item, index) => zoneRing(item?.contour, `shallowArea[${index}].contour`))
  const deepRaw = zoneRing(d.deepArea?.contour, 'deepArea.contour')
  const deep = chaikinRing(deepRaw, opt.featureSmooth)
  if (selfIntersections(deep)) throw new Error('deepArea.contour self-intersects')
  const slopeRaws = slopes.map((item, index) => zoneRing(item?.contour, `slopeAreas[${index}].contour`))

  const shapeContour = d.shape?.contour
  let outer
  let shapeSource = 'json'
  let outerSmoothMeta = { applied: false, corners: 0, soft: 0 }
  if (Array.isArray(shapeContour) && shapeContour.length) {
    const raw = parsePoints(shapeContour, 'shape.contour')
    const finalized = finalizeOuter(raw, opt, warnings, 'shape.contour')
    outer = finalized.ring
    outerSmoothMeta = finalized.outerSmooth
  } else {
    if (opt.shapeFallback !== 'union' && opt.shapeFallback !== 'hull') {
      throw new Error('分区泳池（浅区+斜坡+深区）需要 shape.contour 外轮廓，demo.py 原逻辑不支持缺省')
    }
    shapeSource = opt.shapeFallback
    const synthesized = synthesizeOuter(
      [...shallows, ...slopeRaws, deepRaw],
      shapeSource,
      opt.shapeFallbackMargin,
      opt.meshResolution,
    )
    if (selfIntersections(synthesized)) throw new Error('由分区合成的外轮廓自相交')
    const how = shapeSource === 'hull' ? '分区凸包' : '分区并集'
    warnings.push(`JSON 缺少 shape.contour，按${how}合成外轮廓（外扩 ${Math.max(0, opt.shapeFallbackMargin).toFixed(2)} m）`)
    const finalized = finalizeOuter(synthesized, opt, warnings, '合成外轮廓')
    outer = finalized.ring
    outerSmoothMeta = finalized.outerSmooth
  }

  // 每个斜坡匹配最近的浅区；深区共享，但每条坡道有自己的接触点、方向、跨度和角度
  const slopeSpecs = slopes.map((item, index) => {
    const slopeRaw = slopeRaws[index]
    const angle = Number(item?.angle)
    if (item?.angle === undefined || !Number.isFinite(angle)) throw new Error(`slopeAreas[${index}].angle is required`)
    if (!(angle > 0 && angle < 75)) throw new Error(`slopeAreas[${index}].angle must be between 0 and 75 degrees`)
    const ring = chaikinRing(slopeRaw, opt.featureSmooth)
    if (selfIntersections(ring)) throw new Error(`slopeAreas[${index}].contour self-intersects`)
    const slopeFlat = toFlat(slopeRaw)

    let matchedShallowIndex = 0
    let bestGap = Infinity
    let shallowHit = null
    shallows.forEach((s, si) => {
      const res = closestBoundary(slopeFlat, s, true)
      const minD = Math.min(...res.distance)
      if (minD < bestGap) {
        bestGap = minD
        matchedShallowIndex = si
        shallowHit = res
      }
    })
    const sIdx = shallowHit.distance.indexOf(bestGap)
    const shallowContact = [
      0.5 * (slopeRaw[sIdx][0] + shallowHit.closest[2 * sIdx]),
      0.5 * (slopeRaw[sIdx][1] + shallowHit.closest[2 * sIdx + 1]),
    ]
    const deepHit = closestBoundary(slopeFlat, deepRaw, true)
    const deepGap = Math.min(...deepHit.distance)
    const dIdx = deepHit.distance.indexOf(deepGap)
    const deepContact = [
      0.5 * (slopeRaw[dIdx][0] + deepHit.closest[2 * dIdx]),
      0.5 * (slopeRaw[dIdx][1] + deepHit.closest[2 * dIdx + 1]),
    ]
    const run = dist(deepContact, shallowContact)
    if (run < 1e-6) throw new Error(`slopeAreas[${index}] has no measurable run`)
    return {
      index,
      ring,
      angle,
      matchedShallowIndex,
      shallowContact,
      deepContact,
      shallowGap: bestGap,
      deepGap,
      axis: [(deepContact[0] - shallowContact[0]) / run, (deepContact[1] - shallowContact[1]) / run],
      run,
      angleDrop: run * Math.tan((angle * Math.PI) / 180),
    }
  })

  // 多条坡道共用一个深区底面，深度必须一致；按 JSON 角度时取中位数
  const angleDrops = slopeSpecs.map((s) => s.angleDrop)
  const drop = opt.useJsonAngle ? quantile(angleDrops, 0.5) : opt.deepDepth
  if (!Number.isFinite(drop) || drop <= 0) throw new Error('Deep drop must be positive')
  for (const spec of slopeSpecs) spec.actualAngle = (Math.atan2(drop, spec.run) * 180) / Math.PI

  const regionRings = [
    ...shallows.map((r, i) => [`shallowArea[${i}]`, r]),
    ...slopeSpecs.map((s, i) => [`slopeAreas[${i}]`, s.ring]),
    ['deepArea', deep],
  ]
  for (const [name, r] of regionRings) {
    // demo.py 在此直接报错终止；这里降级为警告，外轮廓之外的部分本就不会被三角化
    const c = containment(r, outer, Math.max(opt.meshResolution * 0.02, 1e-7))
    if (c.fraction < 0.96) {
      warnings.push(
        `${name} 有 ${c.outsideCount}/${c.total} 个点落在外轮廓外（最远 ${c.maxOutside.toFixed(3)} m），demo.py 会因此报错`,
      )
    }
  }

  const featureRings = [...shallows, ...slopeSpecs.map((s) => s.ring), deep]
  const { xy, faces, z, solver } = solveHeightFieldCascade(outer, featureRings, shallows, slopeSpecs, deep, drop, opt)

  const shallowColor = rgb(DEMO_POOL_COLORS.shallowFloor)
  const deepColor = rgb(DEMO_POOL_COLORS.deepFloor)
  const colors = new Float64Array(z.length * 3)
  for (let i = 0; i < z.length; i++) {
    const mix = Math.min(1, Math.max(0, -z[i] / drop))
    for (let c = 0; c < 3; c++) colors[3 * i + c] = shallowColor[c] * (1 - mix) + deepColor[c] * mix
  }
  const mesh = new MeshBuilder()
  mesh.floor(xy, z, faces, colors)

  // 区域分界线：沿求解后的曲面略微抬高，避免与池底 z-fighting
  const floorIndex = new PointGrid(xy, opt.meshResolution)
  const featureLines = [...slopeSpecs.map((s) => s.ring), deep].map((ring) => {
    const line = resampleRing(ring, opt.meshResolution).map((p) => [p[0], p[1], z[floorIndex.nearest(p[0], p[1])] + 0.004])
    line.push(line[0])
    return line
  })

  const meshAngles = slopeMeshAngles(xy, faces, z, slopeSpecs)
  for (const spec of slopeSpecs) {
    if (spec.shallowGap > Math.max(opt.meshResolution * 0.5, 1e-4)) {
      warnings.push(`slopeAreas[${spec.index}] 与 shallowArea[${spec.matchedShallowIndex}] 相距 ${spec.shallowGap.toFixed(3)} m，按最近点锚定坡道`)
    }
    if (spec.deepGap > Math.max(opt.meshResolution * 0.5, 1e-4)) {
      warnings.push(`slopeAreas[${spec.index}] 与 deepArea 相距 ${spec.deepGap.toFixed(3)} m，按最近点锚定坡道`)
    }
    if (Math.abs(spec.actualAngle - spec.angle) > 2) {
      const source = opt.useJsonAngle ? '按角度推算的统一深度' : '固定深度'
      warnings.push(`${source}与 slopeAreas[${spec.index}] 跨度对应 ${spec.actualAngle.toFixed(2)}°，而非 JSON 角度 ${spec.angle.toFixed(2)}°`)
    }
  }
  if (opt.useJsonAngle && slopeSpecs.length > 1 && Math.max(...angleDrops) - Math.min(...angleDrops) > Math.max(drop * 0.05, 0.02)) {
    warnings.push(`各坡道按 JSON 角度推出的深度不一致，深区统一取中位数 ${drop.toFixed(3)} m`)
  }
  if (solver.overlappingSlopeVertices) {
    warnings.push(`${solver.overlappingSlopeVertices} 个顶点同时落在多个斜坡内，以后面的 slopeAreas 为准`)
  }
  const coverage = floorArea(xy, faces) / Math.abs(signedArea(outer))
  coverageWarning(coverage, warnings)

  let zMin = Infinity
  let zMax = -Infinity
  for (const v of z) {
    zMin = Math.min(zMin, v)
    zMax = Math.max(zMax, v)
  }
  // 外沿有低于 0 的点时，池壁改用与池底网格相同的外轮廓采样点，墙根逐点贴合池底
  let shell = { ring: outer, floor: 0, mask: null }
  if (opt.wallFollowsFloor && solver.outerFollowedVertices) {
    const ring = resampleRing(outer, opt.meshResolution)
    const floor = ring.map((p) => z[floorIndex.nearest(p[0], p[1])])
    if (floor.some((v) => v < -1e-6)) shell = { ring, floor, mask: null }
  }

  return {
    mode: 'zoned',
    base: mesh.result(),
    shells: [shell],
    featureLines,
    floorZRange: [zMin, zMax],
    report: {
      shapeSource,
      deepDrop: drop,
      depthMode: opt.useJsonAngle ? (slopeSpecs.length > 1 ? 'json-angle-common-median' : 'json-angle') : 'fixed-drop',
      vertices: z.length,
      triangles: faces.length / 3,
      coverage,
      outerSmooth: {
        applied: outerSmoothMeta.applied,
        corners: outerSmoothMeta.corners,
        soft: outerSmoothMeta.soft,
      },
      shallowCount: shallows.length,
      slopes: slopeSpecs.map((s, i) => ({
        index: s.index,
        matchedShallowIndex: s.matchedShallowIndex,
        run: s.run,
        inputAngle: s.angle,
        renderedAngle: s.actualAngle,
        angleDerivedDrop: s.angleDrop,
        ...meshAngles[i],
      })),
      solver,
      warnings,
    },
  }
}

// ---------------------------------------------------------------------------
// 对外接口
// ---------------------------------------------------------------------------

export function unwrapMapData(data) {
  const d = data?.body?.data ?? data?.data ?? data
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('JSON data must be an object')
  return d
}

/** 沿法线内缩闭合环，避免水体侧壁与内墙共面。 */
function insetRing(ring, amount) {
  if (!(amount > 0) || ring.length < 3) return ring.map((p) => [p[0], p[1]])
  const n = outward(ring)
  const inset = ring.map((p, i) => [p[0] - n[i][0] * amount, p[1] - n[i][1] * amount])
  const cleaned = ccw(cleanHairpins(inset, ringDiagonal(inset)))
  if (cleaned.length < 3 || Math.abs(signedArea(cleaned)) < 1e-6 || selfIntersections(cleaned)) {
    return ring.map((p) => [p[0], p[1]])
  }
  return cleaned
}

/**
 * 水体体积：水面到真实池底（贴合斜坡/深浅变化），不再用最深平面一刀切。
 * - 顶面 / 底面：沿池底三角网同一 (x,y)，底面略抬高防闪烁
 * - 侧壁：外轮廓内缩后，按边界池底高度升到水面
 */
function buildWaterVolume(pool, opt) {
  if (!opt.showWater) return null
  const wallTop = Number.isFinite(opt.wallHeight) ? opt.wallHeight : DEMO_POOL_DEFAULTS.wallHeight
  const below = Number.isFinite(opt.waterBelowWall) ? opt.waterBelowWall : DEMO_POOL_DEFAULTS.waterBelowWall
  const inset = Number.isFinite(opt.waterInset) ? Math.max(0, opt.waterInset) : DEMO_POOL_DEFAULTS.waterInset
  const zWater = wallTop - Math.max(0, below)
  const mesh = new MeshBuilder()
  const color = rgb(DEMO_POOL_COLORS.waterSurface)
  const base = pool.base
  const liftEps = 0.014

  if (base?.positions?.length && base?.indices?.length) {
    const pos = base.positions
    const idx = base.indices
    for (let t = 0; t < idx.length; t += 3) {
      const ia = idx[t]
      const ib = idx[t + 1]
      const ic = idx[t + 2]
      const ax = pos[3 * ia]
      const ay = pos[3 * ia + 1]
      const az = pos[3 * ia + 2]
      const bx = pos[3 * ib]
      const by = pos[3 * ib + 1]
      const bz = pos[3 * ib + 2]
      const cx = pos[3 * ic]
      const cy = pos[3 * ic + 1]
      const cz = pos[3 * ic + 2]
      const ux = bx - ax
      const uy = by - ay
      const uz = bz - az
      const vx = cx - ax
      const vy = cy - ay
      const vz = cz - az
      const nx = uy * vz - uz * vy
      const ny = uz * vx - ux * vz
      const nz = ux * vy - uy * vx
      const nlen = Math.hypot(nx, ny, nz) || 1
      // 跳过立面台阶/侧墙，只取朝上的池底三角
      if (nz / nlen < 0.25) continue
      const zA = Math.min(az + liftEps, zWater - 0.01)
      const zB = Math.min(bz + liftEps, zWater - 0.01)
      const zC = Math.min(cz + liftEps, zWater - 0.01)
      if (zA >= zWater - 1e-4 && zB >= zWater - 1e-4 && zC >= zWater - 1e-4) continue
      const bot = [
        [ax, ay, zA],
        [bx, by, zB],
        [cx, cy, zC],
      ]
      const top = [
        [ax, ay, zWater],
        [bx, by, zWater],
        [cx, cy, zWater],
      ]
      mesh.add(top, [0, 0, 1], color, [[0, 1, 2]])
      mesh.add(bot, [0, 0, 1], color, [[0, 1, 2]])
    }
  }

  // 外轮廓侧壁：高度跟随该点附近池底，避免斜坡处侧板插到池底以下
  let floorGrid = null
  if (base?.positions?.length >= 6) {
    const n = base.positions.length / 3
    const xy = new Float64Array(n * 2)
    for (let i = 0; i < n; i++) {
      xy[2 * i] = base.positions[3 * i]
      xy[2 * i + 1] = base.positions[3 * i + 1]
    }
    floorGrid = new PointGrid(xy, Math.max(opt.meshResolution || 0.05, 0.08))
  }
  const floorZAt = (x, y, fallback) => {
    if (!floorGrid || !base) return fallback
    const i = floorGrid.nearest(x, y)
    if (i < 0) return fallback
    return base.positions[3 * i + 2]
  }

  const seen = new Set()
  for (const s of pool.shells || []) {
    const ring = s?.ring
    if (!Array.isArray(ring) || ring.length < 3) continue
    const key = ring.map((p) => `${p[0].toFixed(3)},${p[1].toFixed(3)}`).join('|')
    if (seen.has(key)) continue
    seen.add(key)
    const fallback =
      typeof s.floor === 'number' ? s.floor : Array.isArray(s.floor) && s.floor.length ? Math.min(...s.floor) : pool.floorZRange?.[0] ?? 0
    try {
      const outer = insetRing(ccw(ring), inset)
      const bottomRing = outer.map((p, i) => {
        const zEdge = Array.isArray(s.floor) ? s.floor[Math.min(i, s.floor.length - 1)] : fallback
        const z = floorZAt(p[0], p[1], zEdge) + liftEps
        return Math.min(z, zWater - 0.01)
      })
      if (bottomRing.every((z) => z >= zWater - 1e-4)) continue
      const n3 = outward(outer).map((v) => [v[0], v[1], 0])
      mesh.band(lift(outer, bottomRing), lift(outer, zWater), DEMO_POOL_COLORS.waterSurface, n3)
    } catch {
      // skip bad ring
    }
  }

  const result = mesh.result()
  return result.indices.length ? result : null
}

/**
 * 构建池底及静态部件。返回值里 shells 交给 buildDemoPoolShell 按方位角生成池壁。
 * @returns {{mode, base, shells, featureLines, floorZRange, water, report}}
 */
export function buildDemoPool(data, options = {}) {
  const opt = { ...DEMO_POOL_DEFAULTS, ...options }
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const d = unwrapMapData(data)
  const shallowData = d.shallowArea ?? []
  const slopes = d.slopeAreas ?? []
  const shapeContour = d.shape?.contour
  const deepContour = d.deepArea?.contour

  let result
  if (Array.isArray(shallowData) && !shallowData.length && Array.isArray(slopes) && !slopes.length) {
    // 只有一个轮廓：既是平底边界也是池壁边界
    if (Array.isArray(shapeContour) && shapeContour.length) {
      result = buildFlatPool(parsePoints(shapeContour, 'shape.contour'), opt, 'shape.contour')
    } else if (Array.isArray(deepContour) && deepContour.length) {
      result = buildFlatPool(parsePoints(deepContour, 'deepArea.contour'), opt, 'deepArea.contour')
    } else {
      throw new Error('Simple pool requires shape.contour or deepArea.contour')
    }
  } else if (Array.isArray(shallowData) && shallowData.length === 1 && Array.isArray(slopes) && !slopes.length) {
    result = buildSplitLevelPool(
      parsePoints(shallowData[0]?.contour, 'shallowArea[0].contour'),
      parsePoints(deepContour, 'deepArea.contour'),
      opt,
    )
  } else {
    result = buildZonedPool(d, opt)
  }

  const footprint = result.shells.flatMap((s) => s.ring)
  const [lo, hi] = ringBounds(footprint)
  const pad = opt.wallThickness
  result.bounds = {
    min: [lo[0] - pad, lo[1] - pad, result.floorZRange[0] - 0.15],
    max: [hi[0] + pad, hi[1] + pad, opt.wallHeight + opt.copingHeight],
  }
  result.water = buildWaterVolume(result, opt)
  result.report.mode = result.mode
  result.report.inputType = d.type
  result.report.meshResolution = opt.meshResolution
  result.report.showWater = !!result.water
  result.report.buildMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - started)
  return result
}

/** 池壁 + 压顶 + 剖切截面；面向观察者一侧（wallFraction 之外）的池壁被切掉。 */
function addPoolShell(mesh, outer, outerFloor, opt, boundaryMask, azimuthDeg) {
  const c = DEMO_POOL_COLORS
  const wallInner = opt.wallInnerColor || c.wallInner
  const n = outward(outer)
  const n3 = n.map((v) => [v[0], v[1], 0])
  const negN3 = n.map((v) => [-v[0], -v[1], 0])
  const up = outer.map(() => [0, 0, 1])
  const shell = outer.map((p, i) => [p[0] + n[i][0] * opt.wallThickness, p[1] + n[i][1] * opt.wallThickness])
  const floor = Array.isArray(outerFloor) ? outerFloor : outer.map(() => outerFloor)
  const mask = boundaryMask ?? outer.map(() => true)

  const az = (azimuthDeg * Math.PI) / 180
  const near = [Math.sin(az), -Math.cos(az)]
  const depths = outer.map((p) => p[0] * near[0] + p[1] * near[1])
  const mid = outer.map((_, i) => (depths[i] + depths[(i + 1) % outer.length]) / 2)
  // demo.py 按轮廓点数取分位，点密集的锯齿段会把剖切线拉偏；修正版按池壁长度加权
  const threshold = opt.lengthWeightedCutaway
    ? weightedQuantile(
        mid,
        outer.map((p, i) => (mask[i] ? dist(p, outer[(i + 1) % outer.length]) : 0)),
        opt.wallFraction,
      )
    : quantile(depths, opt.wallFraction)
  const keep = outer.map((_, i) => mid[i] <= threshold && mask[i])
  const cutaway = keep.map((k, i) => !k && mask[i])

  const wallTop = opt.wallHeight
  const copingTop = wallTop + opt.copingHeight
  const below = (dz) => floor.map((f) => f - dz)
  mesh.band(lift(outer, floor), lift(outer, wallTop), wallInner, negN3, keep)
  mesh.band(lift(shell, below(0.12)), lift(shell, wallTop), c.wallOuter, n3, keep)
  // 白色压顶：上表面 + 内外两个侧面
  mesh.band(lift(outer, copingTop), lift(shell, copingTop), c.copingTop, up, keep)
  mesh.band(lift(outer, wallTop), lift(outer, copingTop), c.copingInner, negN3, keep)
  mesh.band(lift(shell, wallTop), lift(shell, copingTop), c.copingOuter, n3, keep)
  // 被剖切的池壁只留一条贴着池底的白色截面基线
  mesh.band(lift(outer, below(0.055)), lift(shell, below(0.055)), c.sectionTop, up, cutaway)
  mesh.band(lift(shell, below(0.12)), lift(shell, below(0.055)), c.sectionSide, n3, cutaway)

  const capColor = rgb(c.cap)
  for (let i = 0; i < outer.length; i++) {
    const prev = (i - 1 + outer.length) % outer.length
    if (!(mask[i] && mask[prev])) continue
    if (keep[i] === keep[prev]) continue
    const a = outer[i]
    const b = shell[i]
    const bottom = floor[i] - 0.15
    const v = [
      [a[0], a[1], bottom],
      [b[0], b[1], bottom],
      [b[0], b[1], copingTop],
      [a[0], a[1], copingTop],
    ]
    const u = [b[0] - a[0], b[1] - a[1], 0]
    const w = [b[0] - a[0], b[1] - a[1], copingTop - bottom]
    const cr = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]
    const len = Math.hypot(...cr) || 1
    mesh.add(v, [cr[0] / len, cr[1] / len, cr[2] / len], capColor, [
      [0, 1, 2],
      [0, 2, 3],
    ])
  }
}

export function buildDemoPoolShell(pool, options = {}, azimuthDeg = DEMO_POOL_DEFAULTS.azimuth) {
  const opt = { ...DEMO_POOL_DEFAULTS, ...options }
  const mesh = new MeshBuilder()
  for (const s of pool.shells) addPoolShell(mesh, s.ring, s.floor, opt, s.mask, azimuthDeg)
  return mesh.result()
}
