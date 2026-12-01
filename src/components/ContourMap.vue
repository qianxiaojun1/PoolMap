<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import data1 from '../../contour_map.json'
import data2 from '../../contour_map2.json'
import data3 from '../../contour_map3.json'
import data4 from '../../contour_map4.json'

// ─── Map file selector ────────────────────────────────────────────────────────
const MAP_FILES = [
  { key: 'map1', label: 'contour_map.json',  data: data1 },
  { key: 'map2', label: 'contour_map2.json', data: data2 },
  { key: 'map3', label: 'contour_map3.json', data: data3 },
  { key: 'map4', label: 'contour_map4.json', data: data4 },
]
const selectedKey = ref('map1')
const mapData = computed(() => MAP_FILES.find(f => f.key === selectedKey.value).data)

// ─── Pool type config ─────────────────────────────────────────────────────────
const POOL_TYPE = {
  1: { label: '单层平面池底',        color: '#4fc3f7', fill: 'rgba(79,195,247,0.13)'  },
  2: { label: '斜坡连接双层平面池底', color: '#81c784', fill: 'rgba(129,199,132,0.13)' },
  3: { label: '垂直连接双层平面池底', color: '#ffb74d', fill: 'rgba(255,183,77,0.13)'  },
  4: { label: '复杂泳池池底',        color: '#e57373', fill: 'rgba(229,115,115,0.13)' },
}
const poolInfo = computed(() => POOL_TYPE[mapData.value.id] ?? POOL_TYPE[1])

// ─── Parse helpers ─────────────────────────────────────────────────────────────
function parsePoints(arr) {
  const pts = []
  for (let i = 0; i + 1 < arr.length; i += 2) pts.push({ x: arr[i], y: arr[i + 1] })
  return pts
}

const rawPts   = computed(() => parsePoints(mapData.value.contour_points))
const jointPts = computed(() => parsePoints(mapData.value.joint_point ?? []))
const slope    = computed(() => mapData.value.slope ?? 0)

// bounding box
const minX  = computed(() => Math.min(...rawPts.value.map(p => p.x)))
const maxX  = computed(() => Math.max(...rawPts.value.map(p => p.x)))
const minY  = computed(() => Math.min(...rawPts.value.map(p => p.y)))
const maxY  = computed(() => Math.max(...rawPts.value.map(p => p.y)))
const spanX = computed(() => maxX.value - minX.value)
const spanY = computed(() => maxY.value - minY.value)

// ── Geometric mode: 4-point (or very few) clean corner data ──────────────────
// When true, skip smoothing pipeline and draw polygon directly.
const isGeometric = computed(() => rawPts.value.length <= 8)

// ═══════════════════════════════════════════════════════════════════════════════
//  SMOOTHING ALGORITHMS  (only used when !isGeometric)
// ═══════════════════════════════════════════════════════════════════════════════

function perpendicularDist(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y
  if (dx === 0 && dy === 0) return Math.hypot(p.x - a.x, p.y - a.y)
  const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
}

function douglasPeucker(pts, epsilon) {
  if (pts.length <= 2) return pts.slice()
  let maxDist = 0, maxIdx = 0
  const first = pts[0], last = pts[pts.length - 1]
  for (let i = 1; i < pts.length - 1; i++) {
    const d = perpendicularDist(pts[i], first, last)
    if (d > maxDist) { maxDist = d; maxIdx = i }
  }
  if (maxDist > epsilon) {
    const left  = douglasPeucker(pts.slice(0, maxIdx + 1), epsilon)
    const right = douglasPeucker(pts.slice(maxIdx), epsilon)
    return [...left.slice(0, -1), ...right]
  }
  return [first, last]
}

function chaikin(pts, iterations) {
  let cur = pts
  for (let iter = 0; iter < iterations; iter++) {
    const next = [], n = cur.length
    for (let i = 0; i < n; i++) {
      const a = cur[i], b = cur[(i + 1) % n]
      next.push({ x: 0.75 * a.x + 0.25 * b.x, y: 0.75 * a.y + 0.25 * b.y })
      next.push({ x: 0.25 * a.x + 0.75 * b.x, y: 0.25 * a.y + 0.75 * b.y })
    }
    cur = next
  }
  return cur
}

function smoothContour(pts, epsilon, iter) {
  const simplified = douglasPeucker([...pts, pts[0]], epsilon).slice(0, -1)
  return iter > 0 ? chaikin(simplified, iter) : simplified
}

// ─── Reactive smoothing params ────────────────────────────────────────────────
const showSmoothed = ref(true)
const showOriginal = ref(true)
const dpEpsilon    = ref(0.08)
const chaikinIter  = ref(3)

const smoothedPts = computed(() =>
  isGeometric.value
    ? rawPts.value
    : smoothContour(rawPts.value, dpEpsilon.value, chaikinIter.value)
)

const pointInfo = computed(() => {
  if (isGeometric.value) return { raw: rawPts.value.length, dp: rawPts.value.length, smoothed: rawPts.value.length }
  const raw = rawPts.value
  const dp  = douglasPeucker([...raw, raw[0]], dpEpsilon.value).length - 1
  return { raw: raw.length, dp, smoothed: smoothedPts.value.length }
})

// reset display mode when switching files
watch(selectedKey, () => {
  if (isGeometric.value) { showSmoothed.value = false; showOriginal.value = true }
  else                   { showSmoothed.value = true;  showOriginal.value = true }
}, { flush: 'sync' })

// ═══════════════════════════════════════════════════════════════════════════════
//  CANVAS RENDERING
// ═══════════════════════════════════════════════════════════════════════════════

const canvasRef = ref(null)
const PAD = 56

function worldToCanvas(x, y, cw, ch) {
  const sx = spanX.value, sy = spanY.value
  const scaleX = (cw - PAD * 2) / sx
  const scaleY = (ch - PAD * 2) / sy
  const scale  = Math.min(scaleX, scaleY)
  const ox = PAD + ((cw - PAD * 2) - sx * scale) / 2
  const oy = PAD + ((ch - PAD * 2) - sy * scale) / 2
  return {
    cx: ox + (x - minX.value) * scale,
    cy: ch - (oy + (y - minY.value) * scale),
    scale,
  }
}

function draw() {
  const canvas = canvasRef.value
  if (!canvas) return
  const dpr  = window.devicePixelRatio || 1
  const rect = canvas.getBoundingClientRect()
  const cw = rect.width, ch = rect.height
  canvas.width  = cw * dpr
  canvas.height = ch * dpr
  const ctx = canvas.getContext('2d')
  ctx.scale(dpr, dpr)
  ctx.clearRect(0, 0, cw, ch)

  const { scale } = worldToCanvas(0, 0, cw, ch)
  drawGrid(ctx, cw, ch, scale)
  drawAxisLabels(ctx, cw, ch, scale)

  if (isGeometric.value) {
    // ── Geometric mode: direct polygon ──────────────────────────────────────
    drawGeometricPool(ctx, cw, ch)
  } else {
    // ── SLAM mode: original + smoothed ──────────────────────────────────────
    if (showOriginal.value && showSmoothed.value) {
      drawPolygon(ctx, rawPts.value, cw, ch, {
        stroke: 'rgba(120,180,220,0.28)', fill: 'transparent',
        lineWidth: 1, lineDash: [4, 4], glow: false, showDots: false,
      })
    } else if (!showSmoothed.value) {
      drawPolygon(ctx, rawPts.value, cw, ch, {
        stroke: poolInfo.value.color, fill: poolInfo.value.fill,
        lineWidth: 2, glow: true, showDots: true, dotRadius: 1.5,
      })
    }
    if (showSmoothed.value) {
      drawPolygon(ctx, smoothedPts.value, cw, ch, {
        stroke: poolInfo.value.color, fill: poolInfo.value.fill,
        lineWidth: 2, glow: true, showDots: false,
      })
      const dpPts = douglasPeucker([...rawPts.value, rawPts.value[0]], dpEpsilon.value).slice(0, -1)
      ctx.save()
      ctx.fillStyle = 'rgba(255,213,79,0.9)'; ctx.shadowColor = '#ffd54f'; ctx.shadowBlur = 6
      dpPts.forEach(p => {
        const { cx, cy } = worldToCanvas(p.x, p.y, cw, ch)
        ctx.beginPath(); ctx.arc(cx, cy, 3, 0, Math.PI * 2); ctx.fill()
      })
      ctx.restore()
    }
    drawJointDots(ctx, cw, ch)
  }

  drawDimArrow(ctx, cw, ch)
}

// ── Geometric pool (4-corner quadrilateral) ───────────────────────────────────
function drawGeometricPool(ctx, cw, ch) {
  const pts  = rawPts.value
  const jpts = jointPts.value
  const col  = poolInfo.value.color
  const fill = poolInfo.value.fill

  // ── pool outer fill ────────────────────────────────────────────────────────
  ctx.save()
  ctx.shadowColor = col; ctx.shadowBlur = 24
  buildPath(ctx, pts, cw, ch)
  ctx.fillStyle = fill; ctx.fill()
  ctx.strokeStyle = col; ctx.lineWidth = 2.5; ctx.stroke()
  ctx.restore()

  // ── corner vertex dots ─────────────────────────────────────────────────────
  ctx.save()
  ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = 10
  pts.forEach((p, i) => {
    const { cx, cy } = worldToCanvas(p.x, p.y, cw, ch)
    ctx.beginPath(); ctx.arc(cx, cy, 5, 0, Math.PI * 2); ctx.fill()
    // corner index label
    ctx.shadowBlur = 0; ctx.fillStyle = '#0d1f35'
    ctx.font = 'bold 9px "PingFang SC",sans-serif'; ctx.textAlign = 'center'
    ctx.fillText(i + 1, cx, cy + 3.5)
    ctx.fillStyle = col
  })
  ctx.restore()

  // ── joint points quad (slope boundary) ────────────────────────────────────
  if (jpts.length >= 2) {
    ctx.save()
    buildPath(ctx, jpts, cw, ch)
    ctx.fillStyle   = 'rgba(255,183,77,0.12)'
    ctx.strokeStyle = '#ffb74d'
    ctx.lineWidth   = 1.5
    ctx.setLineDash([6, 4])
    ctx.shadowColor = '#ffb74d'; ctx.shadowBlur = 10
    ctx.fill(); ctx.stroke()
    ctx.restore()

    // joint point diamond markers
    ctx.save()
    ctx.fillStyle = '#ffb74d'; ctx.shadowColor = '#ffb74d'; ctx.shadowBlur = 8
    jpts.forEach((p, i) => {
      const { cx, cy } = worldToCanvas(p.x, p.y, cw, ch)
      ctx.beginPath()
      ctx.moveTo(cx, cy - 6); ctx.lineTo(cx + 6, cy)
      ctx.lineTo(cx, cy + 6); ctx.lineTo(cx - 6, cy)
      ctx.closePath()
      ctx.fillStyle = 'rgba(255,183,77,0.3)'; ctx.fill()
      ctx.strokeStyle = '#ffb74d'; ctx.lineWidth = 1.5; ctx.stroke()
      ctx.shadowBlur = 0
      ctx.fillStyle = '#ffb74d'
      ctx.font = '10px "PingFang SC",sans-serif'; ctx.textAlign = 'center'
      ctx.fillText(`J${i + 1}`, cx, cy - 10)
    })
    ctx.restore()

    // ── slope zone label ───────────────────────────────────────────────────
    if (slope.value !== 0) {
      const cx = jpts.reduce((s, p) => s + worldToCanvas(p.x, p.y, cw, ch).cx, 0) / jpts.length
      const cy = jpts.reduce((s, p) => s + worldToCanvas(p.x, p.y, cw, ch).cy, 0) / jpts.length
      ctx.save()
      ctx.font = 'bold 13px "PingFang SC","Helvetica Neue",sans-serif'
      ctx.fillStyle = '#ffb74d'; ctx.textAlign = 'center'
      ctx.shadowColor = '#ffb74d'; ctx.shadowBlur = 8
      ctx.fillText(`⚠ 坡度 ${slope.value}°`, cx, cy - 10)
      ctx.restore()
    }
  }

  // ── area labels for each pool zone ────────────────────────────────────────
  drawZoneLabels(ctx, cw, ch)
}

function drawZoneLabels(ctx, cw, ch) {
  const pts  = rawPts.value
  const jpts = jointPts.value
  if (pts.length < 4) return

  // pool center
  const pcx = pts.reduce((s, p) => s + worldToCanvas(p.x, p.y, cw, ch).cx, 0) / pts.length
  const pcy = pts.reduce((s, p) => s + worldToCanvas(p.x, p.y, cw, ch).cy, 0) / pts.length

  ctx.save()
  ctx.font      = '12px "PingFang SC","Helvetica Neue",sans-serif'
  ctx.fillStyle = 'rgba(200,230,250,0.55)'; ctx.textAlign = 'center'
  ctx.fillText(POOL_TYPE[mapData.value.id]?.label ?? '', pcx, pcy)
  ctx.restore()
}

// ── helpers ───────────────────────────────────────────────────────────────────
function buildPath(ctx, pts, cw, ch) {
  ctx.beginPath()
  pts.forEach((p, i) => {
    const { cx, cy } = worldToCanvas(p.x, p.y, cw, ch)
    i === 0 ? ctx.moveTo(cx, cy) : ctx.lineTo(cx, cy)
  })
  ctx.closePath()
}

function drawPolygon(ctx, pts, cw, ch, { stroke, fill, lineWidth, lineDash, glow, showDots, dotRadius = 2 }) {
  if (pts.length < 2) return
  ctx.save()
  if (glow)     { ctx.shadowColor = stroke; ctx.shadowBlur = 18 }
  if (lineDash)   ctx.setLineDash(lineDash)
  buildPath(ctx, pts, cw, ch)
  if (fill !== 'transparent') { ctx.fillStyle = fill; ctx.fill() }
  ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth; ctx.stroke()
  if (showDots) {
    ctx.shadowBlur = 0; ctx.fillStyle = stroke
    pts.forEach(p => {
      const { cx, cy } = worldToCanvas(p.x, p.y, cw, ch)
      ctx.beginPath(); ctx.arc(cx, cy, dotRadius, 0, Math.PI * 2); ctx.fill()
    })
  }
  ctx.restore()
}

function drawJointDots(ctx, cw, ch) {
  const jpts = jointPts.value
  if (!jpts.length) return
  const jColor = '#ffd54f'
  ctx.save(); ctx.shadowColor = jColor; ctx.shadowBlur = 12
  jpts.forEach((p, i) => {
    const { cx, cy } = worldToCanvas(p.x, p.y, cw, ch)
    ctx.beginPath()
    ctx.moveTo(cx, cy - 7); ctx.lineTo(cx + 7, cy)
    ctx.lineTo(cx, cy + 7); ctx.lineTo(cx - 7, cy); ctx.closePath()
    ctx.fillStyle = 'rgba(255,213,79,0.25)'; ctx.strokeStyle = jColor; ctx.lineWidth = 1.5
    ctx.fill(); ctx.stroke()
    ctx.fillStyle = jColor; ctx.font = '10px sans-serif'; ctx.textAlign = 'center'
    ctx.fillText(`J${i + 1}`, cx, cy - 11)
  })
  ctx.restore()
}

function drawGrid(ctx, cw, ch, scale) {
  const step = pickGridStep(scale)
  const sx = Math.floor(minX.value / step) * step
  const sy = Math.floor(minY.value / step) * step
  ctx.save(); ctx.strokeStyle = 'rgba(255,255,255,0.055)'; ctx.lineWidth = 1
  for (let gx = sx; gx <= maxX.value + step; gx += step) {
    const { cx } = worldToCanvas(gx, minY.value, cw, ch)
    ctx.beginPath(); ctx.moveTo(cx, PAD / 2); ctx.lineTo(cx, ch - PAD / 2); ctx.stroke()
  }
  for (let gy = sy; gy <= maxY.value + step; gy += step) {
    const { cy } = worldToCanvas(minX.value, gy, cw, ch)
    ctx.beginPath(); ctx.moveTo(PAD / 2, cy); ctx.lineTo(cw - PAD / 2, cy); ctx.stroke()
  }
  ctx.restore()
}

function drawAxisLabels(ctx, cw, ch, scale) {
  const step = pickGridStep(scale)
  const sx = Math.floor(minX.value / step) * step
  const sy = Math.floor(minY.value / step) * step
  ctx.save(); ctx.fillStyle = 'rgba(160,195,220,0.5)'; ctx.font = '11px "PingFang SC","Helvetica Neue",sans-serif'
  ctx.textAlign = 'center'
  for (let gx = sx; gx <= maxX.value + step; gx += step) {
    const { cx } = worldToCanvas(gx, minY.value, cw, ch)
    ctx.fillText(gx.toFixed(1) + 'm', cx, ch - 10)
  }
  ctx.textAlign = 'right'
  for (let gy = sy; gy <= maxY.value + step; gy += step) {
    const { cy } = worldToCanvas(minX.value, gy, cw, ch)
    ctx.fillText(gy.toFixed(1) + 'm', PAD - 6, cy + 4)
  }
  ctx.restore()
}

function drawDimArrow(ctx, cw, ch) {
  const p0 = worldToCanvas(minX.value, minY.value, cw, ch)
  const p1 = worldToCanvas(maxX.value, minY.value, cw, ch)
  const p2 = worldToCanvas(minX.value, maxY.value, cw, ch)
  ctx.save()
  ctx.strokeStyle = 'rgba(180,210,230,0.5)'; ctx.fillStyle = 'rgba(200,225,245,0.75)'
  ctx.lineWidth = 1; ctx.font = 'bold 12px "PingFang SC","Helvetica Neue",sans-serif'
  const off = 22, ay = p0.cy + off, ax = p0.cx - off
  arrowLine(ctx, p0.cx, ay, p1.cx, ay)
  ctx.textAlign = 'center'; ctx.fillText(`W: ${spanX.value.toFixed(2)} m`, (p0.cx + p1.cx) / 2, ay - 5)
  arrowLine(ctx, ax, p0.cy, ax, p2.cy)
  ctx.save(); ctx.translate(ax - 6, (p0.cy + p2.cy) / 2); ctx.rotate(-Math.PI / 2)
  ctx.textAlign = 'center'; ctx.fillText(`H: ${spanY.value.toFixed(2)} m`, 0, 0); ctx.restore()
  ctx.restore()
}

function arrowLine(ctx, x1, y1, x2, y2) {
  const hl = 6, a = Math.atan2(y2 - y1, x2 - x1)
  ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke()
  ;[[x1, y1, a + Math.PI], [x2, y2, a]].forEach(([hx, hy, ang]) => {
    ctx.beginPath()
    ctx.moveTo(hx, hy); ctx.lineTo(hx - hl * Math.cos(ang - 0.4), hy - hl * Math.sin(ang - 0.4))
    ctx.moveTo(hx, hy); ctx.lineTo(hx - hl * Math.cos(ang + 0.4), hy - hl * Math.sin(ang + 0.4))
    ctx.stroke()
  })
}

function pickGridStep(scale) {
  for (const s of [0.1, 0.2, 0.5, 1, 2, 5, 10]) { if (scale * s >= 40) return s }
  return 10
}

watch([selectedKey, showSmoothed, showOriginal, dpEpsilon, chaikinIter], draw)

let ro
onMounted(() => { ro = new ResizeObserver(draw); ro.observe(canvasRef.value); draw() })
onUnmounted(() => ro?.disconnect())
</script>

<template>
  <div class="contour-root">
    <!-- ── top bar ────────────────────────────────────────────────────────── -->
    <div class="info-bar">
      <div class="file-selector">
        <button
          v-for="f in MAP_FILES" :key="f.key"
          class="file-btn" :class="{ active: selectedKey === f.key }"
          @click="selectedKey = f.key"
        >{{ f.label }}</button>
      </div>
      <div class="divider" />
      <div class="tag" :style="{ borderColor: poolInfo.color, color: poolInfo.color }">
        ID {{ mapData.id }}
      </div>
      <span class="type-label">{{ poolInfo.label }}</span>
      <div class="divider" />
      <span class="dim-text">{{ spanX.toFixed(2) }} m × {{ spanY.toFixed(2) }} m</span>
      <template v-if="slope !== 0">
        <div class="divider" />
        <span class="slope-tag">坡度 {{ slope }}°</span>
      </template>
      <template v-if="jointPts.length > 0">
        <div class="divider" />
        <span class="joint-text">连接点 {{ jointPts.length }} 个</span>
      </template>
      <template v-if="isGeometric">
        <div class="divider" />
        <span class="geo-badge">几何模式</span>
      </template>
    </div>

    <!-- ── canvas ─────────────────────────────────────────────────────────── -->
    <canvas ref="canvasRef" class="map-canvas" />

    <!-- ── smoothing panel (SLAM mode only) ──────────────────────────────── -->
    <div class="panel" v-if="!isGeometric">
      <div class="panel-title">轮廓平滑矫正</div>
      <div class="ctrl-row">
        <button class="toggle-btn" :class="{ active: showSmoothed }" @click="showSmoothed = !showSmoothed">
          平滑轮廓
        </button>
        <button
          class="toggle-btn secondary" :class="{ active: showOriginal && showSmoothed }"
          :disabled="!showSmoothed" @click="showOriginal = !showOriginal"
        >叠加原始</button>
      </div>
      <div class="param-row">
        <div class="param-label">
          <span>简化精度</span>
          <span class="param-val">ε = {{ dpEpsilon.toFixed(3) }} m</span>
        </div>
        <input type="range" class="slider" min="0.01" max="0.30" step="0.005" v-model.number="dpEpsilon" />
        <div class="param-hint">Douglas-Peucker 阈值，越大越激进删除锯齿点</div>
      </div>
      <div class="param-row">
        <div class="param-label">
          <span>平滑次数</span>
          <span class="param-val">{{ chaikinIter }} 次</span>
        </div>
        <input type="range" class="slider" min="0" max="6" step="1" v-model.number="chaikinIter" />
        <div class="param-hint">Chaikin 角切分迭代，次数越多曲线越圆滑</div>
      </div>
      <div class="stats-row">
        <div class="stat"><span class="stat-val raw">{{ pointInfo.raw }}</span><span class="stat-label">原始点</span></div>
        <div class="stat-arrow">→</div>
        <div class="stat"><span class="stat-val dp">{{ pointInfo.dp }}</span><span class="stat-label">简化后</span></div>
        <div class="stat-arrow">→</div>
        <div class="stat"><span class="stat-val sm">{{ pointInfo.smoothed }}</span><span class="stat-label">平滑后</span></div>
        <div class="reduction">压缩 {{ Math.round((1 - pointInfo.dp / pointInfo.raw) * 100) }}%</div>
      </div>
    </div>

    <!-- ── geometric info panel ───────────────────────────────────────────── -->
    <div class="panel" v-else>
      <div class="panel-title">几何池底信息</div>
      <div class="geo-info-row">
        <div class="geo-stat">
          <span class="geo-val" :style="{ color: poolInfo.color }">{{ rawPts.length }}</span>
          <span class="geo-label">轮廓顶点</span>
        </div>
        <div class="geo-stat" v-if="jointPts.length > 0">
          <span class="geo-val" style="color:#ffb74d">{{ jointPts.length }}</span>
          <span class="geo-label">连接点</span>
        </div>
        <div class="geo-stat" v-if="slope !== 0">
          <span class="geo-val" style="color:#ff8a65">{{ slope }}°</span>
          <span class="geo-label">坡度</span>
        </div>
      </div>
      <div class="geo-desc" v-if="slope !== 0">
        橙色虚线区域为斜坡连接段，连接两个不同高度的池底平面
      </div>
    </div>

    <!-- ── legend ────────────────────────────────────────────────────────── -->
    <div class="legend">
      <div class="legend-row">
        <span class="dot" :style="{ background: poolInfo.color, boxShadow: `0 0 5px ${poolInfo.color}` }" />
        <span>池底轮廓</span>
      </div>
      <template v-if="!isGeometric">
        <div class="legend-row" v-if="showSmoothed && showOriginal">
          <span class="dash-line" />
          <span>原始轮廓</span>
        </div>
        <div class="legend-row" v-if="showSmoothed">
          <span class="dot-yellow" />
          <span>简化节点</span>
        </div>
      </template>
      <template v-else>
        <div class="legend-row">
          <span class="dot" style="background:#cde8f8;width:6px;height:6px" />
          <span>顶点编号</span>
        </div>
      </template>
      <div class="legend-row" v-if="jointPts.length > 0">
        <span class="diamond" />
        <span>连接点</span>
      </div>
      <div class="legend-row" v-if="isGeometric && jointPts.length > 0">
        <span class="slope-zone" />
        <span>斜坡区域</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.contour-root {
  position: relative; width: 100%; height: 100%;
  background: radial-gradient(ellipse at 50% 30%, #0d1f35 0%, #060e1a 100%);
  display: flex; flex-direction: column;
  font-family: 'PingFang SC', 'Helvetica Neue', sans-serif;
}

/* ── info bar ────────────────────────────────────────────────────────────── */
.info-bar {
  flex-shrink: 0; display: flex; align-items: center; gap: 10px;
  padding: 10px 18px;
  background: rgba(8,22,42,0.72); border-bottom: 1px solid rgba(79,195,247,0.1);
  backdrop-filter: blur(8px); flex-wrap: wrap;
}
.file-selector { display: flex; gap: 4px; }
.file-btn {
  padding: 4px 12px; border-radius: 16px;
  border: 1px solid rgba(79,195,247,0.22); background: rgba(79,195,247,0.05);
  color: rgba(130,185,220,0.6); font-size: 11px; font-weight: 600; cursor: pointer;
  transition: all .18s; font-family: 'SF Mono','Fira Code',monospace; letter-spacing: .02em;
}
.file-btn.active {
  background: rgba(79,195,247,0.18); border-color: rgba(79,195,247,0.6);
  color: #a8d8f0; box-shadow: 0 0 8px rgba(79,195,247,0.2);
}
.file-btn:hover:not(.active) { background: rgba(79,195,247,0.1); color: rgba(160,210,240,0.8); }

.tag {
  border: 1.5px solid; border-radius: 4px;
  padding: 2px 8px; font-size: 11px; font-weight: 700; letter-spacing: .04em;
}
.type-label { font-size: 14px; font-weight: 600; color: #cde8f8; }
.dim-text   { font-size: 12px; color: rgba(160,200,230,.7); font-variant-numeric: tabular-nums; }
.slope-tag {
  font-size: 12px; font-weight: 700; color: #ff8a65;
  background: rgba(255,138,101,0.12); border: 1px solid rgba(255,138,101,0.3);
  border-radius: 4px; padding: 2px 8px;
}
.joint-text { font-size: 12px; color: #ffb74d; }
.geo-badge {
  font-size: 10px; font-weight: 700; letter-spacing: .06em;
  color: rgba(129,199,132,.9); background: rgba(129,199,132,.1);
  border: 1px solid rgba(129,199,132,.3); border-radius: 4px; padding: 2px 8px;
}
.divider { width: 1px; height: 16px; background: rgba(120,170,210,.2); }

/* ── canvas ──────────────────────────────────────────────────────────────── */
.map-canvas { flex: 1; width: 100%; min-height: 0; display: block; }

/* ── panel (shared) ──────────────────────────────────────────────────────── */
.panel {
  position: absolute; top: 62px; left: 14px; width: 220px;
  background: rgba(6,18,38,0.85); border: 1px solid rgba(79,195,247,0.18);
  border-radius: 10px; padding: 12px 14px;
  backdrop-filter: blur(10px); display: flex; flex-direction: column; gap: 10px;
}
.panel-title {
  font-size: 11px; font-weight: 700; letter-spacing: .08em;
  color: rgba(150,200,235,.6); text-transform: uppercase;
}

/* smoothing controls */
.ctrl-row { display: flex; gap: 6px; }
.toggle-btn {
  flex: 1; padding: 5px 0; border-radius: 6px;
  border: 1px solid rgba(79,195,247,0.25); background: rgba(79,195,247,0.06);
  color: rgba(140,190,220,0.7); font-size: 11px; font-weight: 600;
  cursor: pointer; transition: all .18s;
}
.toggle-btn.active { background: rgba(79,195,247,0.18); border-color: rgba(79,195,247,0.55); color: #a8d8f0; }
.toggle-btn.secondary.active { background: rgba(130,200,130,0.15); border-color: rgba(130,200,130,0.45); color: #a0d8a0; }
.toggle-btn:disabled { opacity: .35; cursor: default; }
.param-row { display: flex; flex-direction: column; gap: 4px; }
.param-label { display: flex; justify-content: space-between; font-size: 11px; color: rgba(170,210,235,.8); }
.param-val   { font-size: 11px; font-weight: 700; color: #7ecfed; font-variant-numeric: tabular-nums; }
.param-hint  { font-size: 10px; color: rgba(120,170,200,.45); line-height: 1.3; }
.slider {
  -webkit-appearance: none; width: 100%; height: 4px;
  background: rgba(79,195,247,0.15); border-radius: 2px; outline: none; cursor: pointer;
}
.slider::-webkit-slider-thumb {
  -webkit-appearance: none; width: 14px; height: 14px; border-radius: 50%;
  background: #4fc3f7; box-shadow: 0 0 6px rgba(79,195,247,0.7); cursor: pointer;
}
.stats-row {
  display: flex; align-items: center; gap: 5px;
  padding: 7px 0 2px; border-top: 1px solid rgba(79,195,247,0.1);
}
.stat { display: flex; flex-direction: column; align-items: center; gap: 1px; flex: 1; }
.stat-val { font-size: 14px; font-weight: 700; font-variant-numeric: tabular-nums; }
.stat-val.raw { color: rgba(130,180,220,.55); }
.stat-val.dp  { color: #ffd54f; }
.stat-val.sm  { color: #4fc3f7; }
.stat-label { font-size: 9px; color: rgba(140,185,215,.45); }
.stat-arrow { font-size: 12px; color: rgba(120,170,200,.3); flex-shrink: 0; }
.reduction {
  font-size: 10px; font-weight: 700; color: rgba(129,199,132,.8);
  background: rgba(129,199,132,.1); border: 1px solid rgba(129,199,132,.2);
  border-radius: 4px; padding: 2px 5px; flex-shrink: 0;
}

/* geometric info panel */
.geo-info-row { display: flex; gap: 8px; }
.geo-stat { display: flex; flex-direction: column; align-items: center; flex: 1; gap: 2px;
  background: rgba(255,255,255,0.04); border-radius: 6px; padding: 8px 4px; }
.geo-val   { font-size: 22px; font-weight: 800; font-variant-numeric: tabular-nums; line-height: 1; }
.geo-label { font-size: 10px; color: rgba(160,200,225,.5); letter-spacing: .04em; }
.geo-desc  { font-size: 11px; color: rgba(255,183,77,.6); line-height: 1.5;
  background: rgba(255,183,77,0.07); border-left: 2px solid rgba(255,183,77,0.4);
  padding: 6px 8px; border-radius: 0 4px 4px 0; }

/* ── legend ──────────────────────────────────────────────────────────────── */
.legend {
  position: absolute; top: 62px; right: 14px;
  display: flex; flex-direction: column; gap: 6px;
  background: rgba(6,18,38,0.75); border: 1px solid rgba(79,195,247,0.14);
  border-radius: 8px; padding: 10px 14px; backdrop-filter: blur(6px);
}
.legend-row { display: flex; align-items: center; gap: 7px; font-size: 11px; color: rgba(180,215,235,.7); }
.dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.dot-yellow { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: #ffd54f; box-shadow: 0 0 5px #ffd54f; }
.dash-line { width: 20px; height: 0; border-top: 2px dashed rgba(120,180,220,.45); flex-shrink: 0; }
.diamond { width: 9px; height: 9px; flex-shrink: 0; background: rgba(255,183,77,.3); border: 1.5px solid #ffb74d; transform: rotate(45deg); }
.slope-zone {
  width: 16px; height: 10px; flex-shrink: 0;
  background: rgba(255,183,77,0.2); border: 1.5px dashed #ffb74d; border-radius: 2px;
}
</style>
