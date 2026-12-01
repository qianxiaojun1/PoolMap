<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import data5 from '../../contour_map5.json'
import data6 from '../../contour_map6.json'

// ─── File selector ────────────────────────────────────────────────────────────
const MAP_FILES = [
  { key: 'map5', label: 'contour_map5.json', data: data5 },
  { key: 'map6', label: 'contour_map6.json', data: data6 },
]
const selectedKey = ref('map5')
const mapData     = computed(() => MAP_FILES.find(f => f.key === selectedKey.value).data)

// ─── Pool type labels ─────────────────────────────────────────────────────────
const POOL_TYPE = {
  1: { label: '单层平面池底',        color: '#4fc3f7' },
  2: { label: '斜坡连接双层平面池底', color: '#81c784' },
  3: { label: '垂直连接双层平面池底', color: '#ffb74d' },
  4: { label: '复杂泳池池底',        color: '#e57373' },
}
const poolInfo = computed(() => POOL_TYPE[mapData.value.id] ?? POOL_TYPE[1])

// ═══════════════════════════════════════════════════════════════════════════════
//  PARSE HELPERS
// ═══════════════════════════════════════════════════════════════════════════════
function parsePoints(arr) {
  const pts = []
  for (let i = 0; i + 1 < arr.length; i += 2) pts.push({ x: arr[i], y: arr[i + 1] })
  return pts
}

function centerPts(pts) {
  const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length
  const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length
  return { pts: pts.map(p => ({ x: p.x - cx, y: p.y - cy })), cx, cy }
}

function ptsToShape(pts) {
  const sh = new THREE.Shape()
  sh.moveTo(pts[0].x, pts[0].y)
  for (let i = 1; i < pts.length; i++) sh.lineTo(pts[i].x, pts[i].y)
  sh.closePath()
  return sh
}

function signedArea(pts) {
  let a = 0
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length
    a += pts[i].x * pts[j].y - pts[j].x * pts[i].y
  }
  return a / 2
}

function insetPts(pts, d) {
  const n    = pts.length
  const sign = signedArea(pts) > 0 ? 1 : -1
  return pts.map((curr, i) => {
    const prev = pts[(i - 1 + n) % n]
    const next = pts[(i + 1) % n]
    const e1x = curr.x - prev.x, e1y = curr.y - prev.y
    const e2x = next.x - curr.x, e2y = next.y - curr.y
    const l1  = Math.hypot(e1x, e1y) || 1
    const l2  = Math.hypot(e2x, e2y) || 1
    const n1x = -e1y / l1 * sign, n1y =  e1x / l1 * sign
    const n2x = -e2y / l2 * sign, n2y =  e2x / l2 * sign
    const mx  = n1x + n2x, my = n1y + n2y
    const ml  = Math.hypot(mx, my) || 1
    const dot = n1x * (mx / ml) + n1y * (my / ml)
    const len = d / Math.max(0.25, dot)
    return { x: curr.x + (mx / ml) * len, y: curr.y + (my / ml) * len }
  })
}

function clipHalfPlane(poly, a, b) {
  if (!poly.length) return []
  const out = [], dx = b.x - a.x, dy = b.y - a.y
  function side(p) { return dx * (p.y - a.y) - dy * (p.x - a.x) }
  function intersect(p, q) {
    const dp = side(p), dq = side(q), t = dp / (dp - dq)
    return { x: p.x + t * (q.x - p.x), y: p.y + t * (q.y - p.y) }
  }
  for (let i = 0; i < poly.length; i++) {
    const curr = poly[i], next = poly[(i + 1) % poly.length]
    const dc = side(curr), dn = side(next)
    if (dc >= 0) out.push(curr)
    if ((dc > 0 && dn < 0) || (dc < 0 && dn > 0)) out.push(intersect(curr, next))
  }
  return out
}

function clipFarSide(poly, p1, p2, refPt) {
  const dx = p2.x - p1.x, dy = p2.y - p1.y
  const sideRef = dx * (refPt.y - p1.y) - dy * (refPt.x - p1.x)
  return sideRef > 0 ? clipHalfPlane(poly, p2, p1) : clipHalfPlane(poly, p1, p2)
}

function makeQuadGeo(p0, p1, p2, p3, z0, z1, z2, z3) {
  const pos = new Float32Array([p0.x, p0.y, z0, p1.x, p1.y, z1, p2.x, p2.y, z2, p3.x, p3.y, z3])
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
  geo.setIndex([0, 1, 2,  1, 3, 2])
  geo.computeVertexNormals()
  return geo
}

// ─── Ramer-Douglas-Peucker polygon simplification ─────────────────────────────
function ptLineDist(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y
  const len = Math.hypot(dx, dy)
  if (len === 0) return Math.hypot(p.x - a.x, p.y - a.y)
  return Math.abs(dx * (a.y - p.y) - (a.x - p.x) * dy) / len
}
function rdpSeg(pts, eps, s, e, keep) {
  if (e <= s + 1) return
  let maxD = 0, maxI = s + 1
  for (let i = s + 1; i < e; i++) {
    const d = ptLineDist(pts[i], pts[s], pts[e])
    if (d > maxD) { maxD = d; maxI = i }
  }
  if (maxD > eps) { keep[maxI] = true; rdpSeg(pts, eps, s, maxI, keep); rdpSeg(pts, eps, maxI, e, keep) }
}
function simplifyPoly(pts, epsilon = 0.12) {
  if (pts.length <= 4) return pts
  const keep = new Array(pts.length).fill(false)
  keep[0] = keep[pts.length - 1] = true
  rdpSeg(pts, epsilon, 0, pts.length - 1, keep)
  const result = pts.filter((_, i) => keep[i])
  return result.length >= 3 ? result : pts
}

// ═══════════════════════════════════════════════════════════════════════════════
//  POOL CONSTANTS
// ═══════════════════════════════════════════════════════════════════════════════
const WALL_H = 1.5
const WALL_T = 0.15
const WL_Z   = WALL_H * 0.80
const STEP   = 0.45

// ─── Materials ────────────────────────────────────────────────────────────────
function makeMats() {
  // Two fixed rectangular walls (right + back sides) – no clipping needed
  const wall = new THREE.MeshStandardMaterial({
    color: 0x4fa8e0, roughness: 0.12, metalness: 0.08,
    side: THREE.DoubleSide,
  })
  const wallInner = wall
  // Top rim / coping
  const rim = new THREE.MeshStandardMaterial({
    color: 0xeef6ff, roughness: 0.25, metalness: 0.05,
    side: THREE.DoubleSide,
  })
  // Pool floor
  const floor = new THREE.MeshStandardMaterial({
    color: 0x3d90cc, roughness: 0.20, metalness: 0.05, side: THREE.FrontSide,
  })
  const shallow = new THREE.MeshStandardMaterial({
    color: 0x55c0e0, roughness: 0.12, metalness: 0.05, side: THREE.FrontSide,
  })
  const ramp = new THREE.MeshStandardMaterial({
    color: 0x4ab0d8, roughness: 0.15, metalness: 0.05, side: THREE.DoubleSide,
  })
  // Water volume body (floor → waterline) – semi-transparent light blue fill
  const water = new THREE.MeshStandardMaterial({
    color: 0x48b8e8, roughness: 0.05, metalness: 0.10,
    transparent: true, opacity: 0.55,
    side: THREE.DoubleSide, depthWrite: false,
  })
  // Water surface plane on top – slightly more opaque for surface shimmer
  const waterSurface = new THREE.MeshStandardMaterial({
    color: 0x72d8f8, roughness: 0.02, metalness: 0.25,
    transparent: true, opacity: 0.75,
    side: THREE.DoubleSide, depthWrite: false,
  })
  // Deck surround
  const deck = new THREE.MeshStandardMaterial({
    color: 0xf0f8ff, roughness: 0.50, side: THREE.FrontSide,
  })
  return { wall, wallInner, rim, floor, shallow, ramp, water, waterSurface, deck }
}

// ─── Sloped floor (id = 2) ────────────────────────────────────────────────────
function buildSlopedFloor(group, innerPts, jointPts, mats, slope) {
  const P0 = jointPts[0], P1 = jointPts[1], P2 = jointPts[2], P3 = jointPts[3]
  const center = {
    x: (P0.x + P1.x + P2.x + P3.x) / 4,
    y: (P0.y + P1.y + P2.y + P3.y) / 4,
  }
  const ptsA = clipFarSide(innerPts, P0, P3, center)
  const ptsB = clipFarSide(innerPts, P1, P2, center)
  const aIsDeep    = slope >= 0
  const deepPts    = aIsDeep ? ptsA : ptsB
  const shallowPts = aIsDeep ? ptsB : ptsA

  if (deepPts.length >= 3) {
    const m = new THREE.Mesh(new THREE.ShapeGeometry(ptsToShape(deepPts), 48), mats.floor)
    m.position.z = 0.005; group.add(m)
  }
  if (shallowPts.length >= 3) {
    const m = new THREE.Mesh(new THREE.ShapeGeometry(ptsToShape(shallowPts), 48), mats.shallow)
    m.position.z = STEP + 0.005; group.add(m)
  }
  const [A_L, A_R] = P0.x < P3.x ? [P0, P3] : [P3, P0]
  const [B_L, B_R] = P1.x < P2.x ? [P1, P2] : [P2, P1]
  const aZ = aIsDeep ? 0.005 : STEP + 0.005
  const bZ = aIsDeep ? STEP + 0.005 : 0.005
  group.add(new THREE.Mesh(makeQuadGeo(A_L, A_R, B_L, B_R, aZ, aZ, bZ, bZ), mats.ramp))

  const hatchMat = new THREE.LineBasicMaterial({ color: 0xdaeef8, transparent: true, opacity: 0.75 })
  for (let i = 0; i <= 10; i++) {
    const t  = i / 10
    const lx = A_L.x + t * (B_L.x - A_L.x), ly = A_L.y + t * (B_L.y - A_L.y)
    const rx = A_R.x + t * (B_R.x - A_R.x), ry = A_R.y + t * (B_R.y - A_R.y)
    const z  = aZ + t * (bZ - aZ)
    group.add(new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(lx, ly, z), new THREE.Vector3(rx, ry, z)]),
      hatchMat,
    ))
  }
}

// ─── Stepped floor (id = 3) ───────────────────────────────────────────────────
function buildStepFloor(group, innerPts, jointPts, mats) {
  const [J0, J1] = jointPts
  const deepPts    = clipHalfPlane(innerPts, J1, J0)
  const shallowPts = clipHalfPlane(innerPts, J0, J1)

  if (deepPts.length >= 3) {
    const m = new THREE.Mesh(new THREE.ShapeGeometry(ptsToShape(deepPts), 48), mats.floor)
    m.position.z = 0.005; group.add(m)
  }
  if (shallowPts.length >= 3) {
    const m = new THREE.Mesh(new THREE.ShapeGeometry(ptsToShape(shallowPts), 48), mats.shallow)
    m.position.z = STEP + 0.005; group.add(m)
  }
  const sfVerts = new Float32Array([
    J0.x, J0.y, 0.005,  J0.x, J0.y, STEP,
    J1.x, J1.y, 0.005,  J1.x, J1.y, STEP,
  ])
  const sfGeo = new THREE.BufferGeometry()
  sfGeo.setAttribute('position', new THREE.Float32BufferAttribute(sfVerts, 3))
  sfGeo.setIndex([0, 2, 1,  2, 3, 1])
  sfGeo.computeVertexNormals()
  group.add(new THREE.Mesh(sfGeo, mats.floor))
}


// ═══════════════════════════════════════════════════════════════════════════════
//  MAIN POOL BUILDER
// ═══════════════════════════════════════════════════════════════════════════════
function buildContourPool(md) {
  const rawPts  = parsePoints(md.contour_points)
  const jrawPts = parsePoints(md.joint_point ?? [])
  const slope   = md.slope ?? 0

  // Simplify dense contour data so wall ring has clean facets
  const simplified = simplifyPoly(rawPts, 0.12)
  const { pts: centered, cx, cy } = centerPts(simplified)
  const outerPts = insetPts(centered, -WALL_T)
  const innerSh  = ptsToShape(centered)

  const jointPts = parsePoints(md.joint_point ?? []).map(p => ({ x: p.x - cx, y: p.y - cy }))

  const group = new THREE.Group()
  const mats  = makeMats()

  // ── 1. Two edge-aligned walls: the two edges meeting at the far corner ────
  //    Camera sits at local (−X, −Y). Find the pool vertex with max (x+y) —
  //    that's the corner farthest from camera — then build walls along its two
  //    adjacent edges, perfectly flush with the pool body regardless of shape.
  const RIM_H = 0.07
  const pn = centered.length
  let farIdx = 0, farScore = -Infinity
  centered.forEach((p, i) => {
    if (p.x + p.y > farScore) { farScore = p.x + p.y; farIdx = i }
  })

  function buildEdgeWall(pa, pb) {
    const ex = pb.x - pa.x, ey = pb.y - pa.y
    const len = Math.hypot(ex, ey)
    if (len < 0.01) return
    const angle = Math.atan2(ey, ex)
    // Outward normal (perpendicular, pointing away from pool centre)
    const midX = (pa.x + pb.x) / 2, midY = (pa.y + pb.y) / 2
    const n1x = ey / len, n1y = -ex / len
    const dot  = n1x * midX + n1y * midY
    const nx = dot >= 0 ? n1x : -n1x, ny = dot >= 0 ? n1y : -n1y
    const cx = midX + nx * WALL_T / 2, cy = midY + ny * WALL_T / 2

    const wallMesh = new THREE.Mesh(new THREE.BoxGeometry(len, WALL_T, WALL_H), mats.wall)
    wallMesh.rotation.z = angle
    wallMesh.position.set(cx, cy, WALL_H / 2)
    group.add(wallMesh)

    const rimMesh = new THREE.Mesh(new THREE.BoxGeometry(len + 0.10, WALL_T + 0.06, RIM_H), mats.rim)
    rimMesh.rotation.z = angle
    rimMesh.position.set(cx, cy, WALL_H + RIM_H / 2)
    group.add(rimMesh)
  }

  buildEdgeWall(centered[(farIdx - 1 + pn) % pn], centered[farIdx])
  buildEdgeWall(centered[farIdx], centered[(farIdx + 1) % pn])

  // ── 2. Pool floor ─────────────────────────────────────────────────────────
  const hasSlope    = md.id === 2 && jointPts.length >= 4
  const hasVertStep = md.id === 3 && jointPts.length >= 2

  if (!hasSlope && !hasVertStep) {
    const m = new THREE.Mesh(new THREE.ShapeGeometry(innerSh, 64), mats.floor)
    m.position.z = 0.005; m.receiveShadow = true; group.add(m)
  } else if (hasSlope) {
    buildSlopedFloor(group, centered, jointPts, mats, slope)
  } else if (hasVertStep) {
    buildStepFloor(group, centered, jointPts, mats)
  }

  // ── 3. Water body (filled volume from floor to waterline) ────────────────
  //    ExtrudeGeometry of the inner pool shape, depth = WL_Z, DoubleSide +
  //    semi-transparent so the blue water fill is visible from open sides.
  const waterBodyGeo = new THREE.ExtrudeGeometry(innerSh, { depth: WL_Z, bevelEnabled: false })
  const waterBodyMesh = new THREE.Mesh(waterBodyGeo, mats.water)
  waterBodyMesh.renderOrder = 3
  group.add(waterBodyMesh)

  // Water surface plane – flat shimmer on top of water body
  const waterSurfMesh = new THREE.Mesh(new THREE.ShapeGeometry(innerSh, 64), mats.waterSurface)
  waterSurfMesh.position.z = WL_Z
  waterSurfMesh.renderOrder = 4
  group.add(waterSurfMesh)

  // ── 4. Base deck ──────────────────────────────────────────────────────────
  const dxs = outerPts.map(p => p.x), dys = outerPts.map(p => p.y)
  const bw  = Math.max(...dxs) - Math.min(...dxs)
  const bh  = Math.max(...dys) - Math.min(...dys)
  const bcx = (Math.max(...dxs) + Math.min(...dxs)) / 2
  const bcy = (Math.max(...dys) + Math.min(...dys)) / 2
  const deckMesh = new THREE.Mesh(new THREE.BoxGeometry(bw + 0.9, bh + 0.9, 0.10), mats.deck)
  deckMesh.position.set(bcx, bcy, -0.08)
  deckMesh.receiveShadow = true
  group.add(deckMesh)

  group.rotation.x = -Math.PI / 2
  return group
}


// ═══════════════════════════════════════════════════════════════════════════════
//  THREE.JS SCENE
// ═══════════════════════════════════════════════════════════════════════════════
const canvasRef = ref(null)
let renderer, scene, camera, controls, animId, poolGroup

function initScene() {
  const canvas = canvasRef.value
  const w = canvas.clientWidth, h = canvas.clientHeight

  renderer = new THREE.WebGLRenderer({ canvas, antialias: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
  renderer.setSize(w, h)
  renderer.shadowMap.enabled   = true
  renderer.shadowMap.type      = THREE.PCFSoftShadowMap
  renderer.outputColorSpace    = THREE.SRGBColorSpace
  renderer.toneMapping         = THREE.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.08

  scene = new THREE.Scene()
  scene.background = new THREE.Color(0xd0e8f5)  // sky blue

  camera = new THREE.PerspectiveCamera(40, w / h, 0.1, 200)

  controls = new OrbitControls(camera, renderer.domElement)
  // Fixed viewpoint – disable all user interaction
  controls.enableRotate = false
  controls.enableZoom   = false
  controls.enablePan    = false
  controls.target.set(0, 0, 0)

  // ── Bright daylight lighting ───────────────────────────────────────────────
  scene.add(new THREE.AmbientLight(0xffffff, 2.5))

  const sun = new THREE.DirectionalLight(0xfff8f0, 3.0)
  sun.position.set(-10, 22, 14)
  sun.castShadow = true
  sun.shadow.mapSize.set(2048, 2048)
  ;[sun.shadow.camera.left, sun.shadow.camera.bottom] = [-25, -25]
  ;[sun.shadow.camera.right, sun.shadow.camera.top]   = [ 25,  25]
  sun.shadow.camera.near = 1; sun.shadow.camera.far = 80
  sun.shadow.bias = -0.001
  scene.add(sun)

  const fill = new THREE.DirectionalLight(0xb8d8f0, 1.6)
  fill.position.set(14, 10, -10)
  scene.add(fill)

  const sky = new THREE.DirectionalLight(0xd8eef8, 0.9)
  sky.position.set(0, 20, -15)
  scene.add(sky)

  // Ground plane
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(80, 80),
    new THREE.MeshStandardMaterial({ color: 0xe0eef8, roughness: 0.90 }),
  )
  ground.rotation.x = -Math.PI / 2
  ground.position.y = -0.15
  ground.receiveShadow = true
  scene.add(ground)

  rebuildPool()
  window.addEventListener('resize', onResize)
}

function rebuildPool() {
  if (poolGroup) {
    scene.remove(poolGroup)
    poolGroup.traverse(obj => {
      if (obj.geometry) obj.geometry.dispose()
      if (obj.material) {
        if (Array.isArray(obj.material)) obj.material.forEach(m => m.dispose())
        else obj.material.dispose()
      }
    })
  }
  poolGroup = buildContourPool(mapData.value)
  scene.add(poolGroup)

  // Camera: corner position for open-pool cutaway view
  const rawPts = parsePoints(mapData.value.contour_points)
  const xs = rawPts.map(p => p.x), ys = rawPts.map(p => p.y)
  const span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys))
  const dist = Math.max(8, span * 1.55)

  // Fixed camera: front-left corner, elevated → shows back-right walls open
  camera.position.set(-dist * 0.68, dist * 0.55, dist * 0.68)
  camera.lookAt(0, 0, 0)
  controls.target.set(0, 0, 0)

}

function onResize() {
  const canvas = canvasRef.value
  if (!canvas) return
  const w = canvas.clientWidth, h = canvas.clientHeight
  camera.aspect = w / h
  camera.updateProjectionMatrix()
  renderer.setSize(w, h)
}

function animate() {
  animId = requestAnimationFrame(animate)
  renderer.render(scene, camera)
}

watch(selectedKey, rebuildPool)

onMounted(() => { initScene(); animate() })
onBeforeUnmount(() => {
  cancelAnimationFrame(animId)
  window.removeEventListener('resize', onResize)
  controls?.dispose()
  renderer?.dispose()
})

// ─── UI computed ──────────────────────────────────────────────────────────────
const dimInfo = computed(() => {
  const raw = parsePoints(mapData.value.contour_points)
  const xs  = raw.map(p => p.x), ys = raw.map(p => p.y)
  const w   = Math.max(...xs) - Math.min(...xs)
  const h   = Math.max(...ys) - Math.min(...ys)
  return { w: w.toFixed(2), h: h.toFixed(2) }
})
const slopeVal = computed(() => mapData.value.slope ?? 0)
const jpCount  = computed(() => parsePoints(mapData.value.joint_point ?? []).length)
</script>

<template>
  <div class="pool3d-root">
    <canvas ref="canvasRef" class="three-canvas" />

    <!-- ── top bar ─────────────────────────────────────────────────────────── -->
    <div class="top-bar">
      <div class="hd-left">
        <div class="hd-icon">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
            <path d="M2 12c2-2 4-2 6 0s4 2 6 0 4-2 6 0" stroke="#1a78b8" stroke-width="2.2" stroke-linecap="round"/>
            <path d="M2 17c2-2 4-2 6 0s4 2 6 0 4-2 6 0" stroke="#1a78b8" stroke-width="2.2" stroke-linecap="round" opacity=".45"/>
          </svg>
        </div>
        <div>
          <h1>3D 泳池剖视图</h1>
          <p>固定视角 · 两侧墙体剖开 · 半透明水体填充</p>
        </div>
      </div>

      <div class="file-selector">
        <button
          v-for="f in MAP_FILES" :key="f.key"
          class="file-btn" :class="{ active: selectedKey === f.key }"
          @click="selectedKey = f.key"
        >{{ f.label }}</button>
      </div>
    </div>

    <!-- ── info panel ──────────────────────────────────────────────────────── -->
    <div class="info-panel">
      <div class="info-tag" :style="{ borderColor: poolInfo.color, color: poolInfo.color }">
        ID {{ mapData.id }}
      </div>
      <div class="info-type">{{ poolInfo.label }}</div>
      <div class="info-divider" />
      <div class="info-row">
        <span class="info-label">尺寸</span>
        <span class="info-val">{{ dimInfo.w }} × {{ dimInfo.h }} m</span>
      </div>
      <div class="info-row">
        <span class="info-label">壁高</span>
        <span class="info-val">{{ WALL_H.toFixed(1) }} m</span>
      </div>
      <div class="info-row">
        <span class="info-label">水位</span>
        <span class="info-val">{{ WL_Z.toFixed(2) }} m</span>
      </div>
      <div class="info-row" v-if="slopeVal !== 0">
        <span class="info-label">坡度</span>
        <span class="info-val slope">{{ slopeVal }}°</span>
      </div>
      <div class="info-row" v-if="jpCount > 0">
        <span class="info-label">连接点</span>
        <span class="info-val">{{ jpCount }} 个</span>
      </div>
    </div>

    <!-- ── legend ──────────────────────────────────────────────────────────── -->
    <div class="legend">
      <div class="legend-title">图例</div>
      <div class="legend-row"><span class="sw wall-outer" />外壁（右 + 后）</div>
      <div class="legend-row"><span class="sw rim" />顶部护边</div>
      <div class="legend-row"><span class="sw water" />半透明水体</div>
      <div class="legend-row"><span class="sw floor" />池底</div>
    </div>

    <!-- ── hint ───────────────────────────────────────────────────────────── -->
    <div class="hint-chip">
      <span class="hint-dot" />固定视角 · 半透明水体剖视
    </div>
  </div>
</template>

<style scoped>
.pool3d-root {
  position: relative; width: 100%; height: 100%; overflow: hidden;
  font-family: 'PingFang SC', 'Helvetica Neue', sans-serif;
}
.three-canvas { display: block; width: 100%; height: 100%; }

/* ── top bar ─────────────────────────────────────────────────────────────── */
.top-bar {
  position: absolute; top: 0; left: 0; right: 0;
  display: flex; align-items: center; justify-content: space-between;
  padding: 12px 20px;
  background: linear-gradient(180deg, rgba(208,232,248,0.95) 0%, transparent 100%);
  pointer-events: none; z-index: 10;
}
.hd-left { display: flex; align-items: center; gap: 10px; }
.hd-icon {
  width: 36px; height: 36px; background: rgba(26,120,184,0.10); border-radius: 8px;
  display: flex; align-items: center; justify-content: center;
  border: 1px solid rgba(26,120,184,0.22);
}
.top-bar h1 { margin: 0; font-size: 15px; font-weight: 700; color: #1a3a55; letter-spacing: .3px; }
.top-bar p  { margin: 2px 0 0; font-size: 10px; color: rgba(40,90,130,.55); }

.file-selector { display: flex; gap: 5px; pointer-events: all; }
.file-btn {
  padding: 5px 13px; border-radius: 16px;
  border: 1px solid rgba(26,120,184,0.20); background: rgba(255,255,255,0.65);
  color: rgba(40,100,150,0.65); font-size: 11px; font-weight: 600;
  cursor: pointer; transition: all .18s;
  font-family: 'SF Mono','Fira Code',monospace;
}
.file-btn.active {
  background: rgba(26,120,184,0.15); border-color: rgba(26,120,184,0.50);
  color: #1a5888; box-shadow: 0 0 10px rgba(26,120,184,0.18);
}
.file-btn:hover:not(.active) { background: rgba(26,120,184,0.08); color: #2a6898; }

/* ── info panel ──────────────────────────────────────────────────────────── */
.info-panel {
  position: absolute; top: 68px; left: 16px;
  background: rgba(240,248,255,0.88); border: 1px solid rgba(26,120,184,0.18);
  border-radius: 10px; padding: 12px 16px; backdrop-filter: blur(10px);
  display: flex; flex-direction: column; gap: 6px; min-width: 150px;
}
.info-tag {
  border: 1.5px solid; border-radius: 4px; padding: 2px 8px;
  font-size: 10px; font-weight: 700; letter-spacing: .06em; align-self: flex-start;
}
.info-type    { font-size: 12px; font-weight: 600; color: #1a3a55; }
.info-divider { height: 1px; background: rgba(26,120,184,0.12); margin: 2px 0; }
.info-row     { display: flex; justify-content: space-between; gap: 12px; font-size: 11px; }
.info-label   { color: rgba(40,90,130,.55); }
.info-val     { color: rgba(15,55,90,.85); font-variant-numeric: tabular-nums; font-weight: 600; }
.info-val.slope { color: #e05820; }

/* ── legend ──────────────────────────────────────────────────────────────── */
.legend {
  position: absolute; bottom: 60px; right: 20px;
  background: rgba(240,248,255,0.88); border: 1px solid rgba(26,120,184,0.18);
  border-radius: 10px; padding: 12px 16px; backdrop-filter: blur(10px); min-width: 165px;
}
.legend-title {
  font-size: 10px; font-weight: 700; letter-spacing: .2em;
  color: rgba(40,90,130,.50); margin-bottom: 8px;
}
.legend-row {
  display: flex; align-items: center; gap: 8px;
  font-size: 11px; color: rgba(20,60,100,.75); margin-bottom: 6px;
}
.legend-row:last-child { margin-bottom: 0; }
.sw { width: 14px; height: 10px; border-radius: 2px; flex-shrink: 0; }
.sw.wall-outer { background: #4899d5; }
.sw.wall-inner { background: #5aaee8; }
.sw.rim        { background: #eef6ff; border: 1px solid rgba(26,120,184,.3); }
.sw.water      { background: rgba(114,208,248,0.80); }
.sw.floor      { background: #3d90cc; }

/* ── hint chip ───────────────────────────────────────────────────────────── */
.hint-chip {
  position: absolute; bottom: 24px; left: 50%; transform: translateX(-50%);
  background: rgba(240,248,255,0.88); border: 1px solid rgba(26,120,184,0.20);
  border-radius: 20px; padding: 6px 16px; font-size: 11px;
  color: rgba(20,60,100,.65); font-weight: 500;
  display: flex; align-items: center; gap: 7px;
  backdrop-filter: blur(8px); pointer-events: none; white-space: nowrap;
}
.hint-dot {
  width: 7px; height: 7px; border-radius: 50%; background: #4899d5;
  animation: pulse 2s ease-in-out infinite;
}
@keyframes pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50%       { opacity: 0.4; transform: scale(0.7); }
}
</style>
