<script setup>
import { onMounted, onBeforeUnmount, ref } from 'vue'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'

const canvasRef = ref(null)
const labels = ref([
  { text: 'KIDNEY-SHAPED',    x: 0, y: 0, wx: -9, wz: -7 },
  { text: 'OVAL',             x: 0, y: 0, wx:  9, wz: -7 },
  { text: 'L-SHAPED',         x: 0, y: 0, wx: -9, wz:  7 },
  { text: 'IRREGULAR-SHAPED', x: 0, y: 0, wx:  9, wz:  7 },
])

let renderer, scene, camera, controls, animId

const WALL_H = 1.5    // pool wall height (local Z = extrusion depth → world Y)
const WALL_T = 0.15   // thin wall thickness
// Waterline sits 70 % of the way up; the water zone fills from floor → waterline
const WL_Z   = WALL_H * 0.70

// ─── Shape definitions ────────────────────────────────────────────────────────
function kidneyShape(s) {
  const sh = new THREE.Shape()
  sh.moveTo(0, -2.6 * s)
  sh.bezierCurveTo(-3.6 * s, -2.6 * s, -4.4 * s, -0.6 * s, -3.3 * s,  1.0 * s)
  sh.bezierCurveTo(-2.6 * s,  2.1 * s, -1.6 * s,  1.4 * s, -0.4 * s,  1.9 * s)
  sh.bezierCurveTo( 0.9 * s,  2.7 * s,  2.1 * s,  3.1 * s,  3.3 * s,  2.1 * s)
  sh.bezierCurveTo( 4.9 * s,  1.1 * s,  4.9 * s, -1.3 * s,  3.6 * s, -2.3 * s)
  sh.bezierCurveTo( 2.3 * s, -3.1 * s,  0.9 * s, -2.9 * s,  0,       -2.6 * s)
  return sh
}

function ovalShape(rx, ry) {
  const sh = new THREE.Shape()
  sh.absellipse(0, 0, rx, ry, 0, Math.PI * 2, false, 0)
  return sh
}

// L-shape centred at origin; notch at top-right
function lShape(s) {
  const sh = new THREE.Shape()
  sh.moveTo(-2.5 * s, -2.5 * s)
  sh.lineTo( 2.5 * s, -2.5 * s)
  sh.lineTo( 2.5 * s,  0)
  sh.lineTo( 0,        0)
  sh.lineTo( 0,        2.5 * s)
  sh.lineTo(-2.5 * s,  2.5 * s)
  sh.closePath()
  return sh
}

// Correctly inset inner L by wall thickness t
function lShapeInner(s, t) {
  const sh = new THREE.Shape()
  sh.moveTo((-2.5 + t) * s, (-2.5 + t) * s)
  sh.lineTo(( 2.5 - t) * s, (-2.5 + t) * s)
  sh.lineTo(( 2.5 - t) * s,        -t  * s)   // lower-right inner corner
  sh.lineTo(       -t  * s,        -t  * s)   // concave inner corner
  sh.lineTo(       -t  * s, ( 2.5 - t) * s)
  sh.lineTo((-2.5 + t) * s, ( 2.5 - t) * s)
  sh.closePath()
  return sh
}

function irregularShape(s) {
  const sh = new THREE.Shape()
  sh.moveTo( 0,       -2.2 * s)
  sh.bezierCurveTo(-2.0 * s, -3.3 * s, -4.6 * s, -2.1 * s, -4.4 * s,  0)
  sh.bezierCurveTo(-4.2 * s,  1.9 * s, -2.3 * s,  2.6 * s, -0.5 * s,  2.1 * s)
  sh.bezierCurveTo( 1.0 * s,  1.6 * s,  0.9 * s,  3.0 * s,  2.9 * s,  2.6 * s)
  sh.bezierCurveTo( 4.9 * s,  2.2 * s,  4.6 * s,  0.2 * s,  3.9 * s, -0.9 * s)
  sh.bezierCurveTo( 3.1 * s, -2.1 * s,  1.6 * s, -1.2 * s,  0,       -2.2 * s)
  return sh
}

// ─── Geometry utilities ───────────────────────────────────────────────────────
function shapeToPath(shape, segments = 80) {
  const pts = shape.getPoints(segments)
  const path = new THREE.Path()
  path.moveTo(pts[0].x, pts[0].y)
  for (let i = 1; i < pts.length; i++) path.lineTo(pts[i].x, pts[i].y)
  path.closePath()
  return path
}

function bboxOf(pts) {
  const xs = pts.map(p => p.x), ys = pts.map(p => p.y)
  const minX = Math.min(...xs), maxX = Math.max(...xs)
  const minY = Math.min(...ys), maxY = Math.max(...ys)
  return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, w: maxX - minX, h: maxY - minY }
}

// ─── Waterline ribbon ─────────────────────────────────────────────────────────
// Builds a quad-strip on the inner-wall face at local Z = [z0, z1]
// (after group.rotation.x = -PI/2 this becomes a horizontal stripe at world Y)
function makeWaterlineRing(innerShape, z0, z1, segments = 100) {
  const pts = innerShape.getPoints(segments)
  const n   = pts.length
  const pos = []
  const idx = []

  for (let i = 0; i < n; i++) {
    const p0 = pts[i]
    const p1 = pts[(i + 1) % n]

    const base = i * 4
    // bottom-left, bottom-right, top-left, top-right
    pos.push(p0.x, p0.y, z0,  p1.x, p1.y, z0,  p0.x, p0.y, z1,  p1.x, p1.y, z1)
    // two triangles per quad (both windings → DoubleSide handles visibility)
    idx.push(base, base + 1, base + 2,  base + 1, base + 3, base + 2)
  }

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
  geo.setIndex(idx)
  geo.computeVertexNormals()
  return geo
}

// ─── Pool builder ─────────────────────────────────────────────────────────────
function buildPool(outerShape, innerShape, skipFloor = false) {
  const group = new THREE.Group()

  // ── 1. Wall ring: thin, semi-transparent light-blue ──────────────────────
  outerShape.holes.push(shapeToPath(innerShape, 80))
  const wallGeo = new THREE.ExtrudeGeometry(outerShape, {
    depth: WALL_H, bevelEnabled: false,
  })
  const wallMat = new THREE.MeshStandardMaterial({
    color: 0x88ccee, roughness: 0.10, metalness: 0.15,
    transparent: true, opacity: 0.38,
    side: THREE.DoubleSide, depthWrite: false,
  })
  const wallMesh = new THREE.Mesh(wallGeo, wallMat)
  wallMesh.renderOrder = 2
  group.add(wallMesh)

  // ── 2. Rim cap (flat top of wall, slightly brighter) ──────────────────────
  const rimGeo = new THREE.ExtrudeGeometry(outerShape, {
    depth: 0.05, bevelEnabled: false,
  })
  const rimMat = new THREE.MeshStandardMaterial({
    color: 0xcceefd, roughness: 0.08, metalness: 0.20,
    transparent: true, opacity: 0.50,
    side: THREE.DoubleSide, depthWrite: false,
  })
  const rimMesh = new THREE.Mesh(rimGeo, rimMat)
  rimMesh.position.z = WALL_H
  rimMesh.renderOrder = 3
  group.add(rimMesh)

  // ── 3. Pool floor — same semi-transparent light-blue as the walls ────────
  //    Raised by 0.005 so it never co-planar with the base-platform top face
  if (!skipFloor) {
    const floorGeo = new THREE.ShapeGeometry(innerShape, 32)
    const floorMat = new THREE.MeshStandardMaterial({
      color: 0x88ccee, roughness: 0.10, metalness: 0.15,
      transparent: true, opacity: 0.38,
      side: THREE.DoubleSide, depthWrite: false,
    })
    const floorMesh = new THREE.Mesh(floorGeo, floorMat)
    floorMesh.position.z = 0.005   // tiny lift clears Z-fighting with base box
    floorMesh.renderOrder = 1
    group.add(floorMesh)
  }

  // ── 4. Water zone: dark-blue ribbon from pool floor up to the waterline ────
  //    This shows the full height of water on the inner wall face
  const wlGeo = makeWaterlineRing(innerShape, 0.01, WL_Z)
  const wlMat = new THREE.MeshStandardMaterial({
    color: 0x5599cc, roughness: 0.05, metalness: 0.10,
    transparent: true, opacity: 0.72,
    side: THREE.DoubleSide, depthWrite: false,
  })
  const wlMesh = new THREE.Mesh(wlGeo, wlMat)
  wlMesh.renderOrder = 4
  group.add(wlMesh)

  // ── 5. Base platform (deck) ───────────────────────────────────────────────
  const bbox   = bboxOf(outerShape.getPoints(64))
  const baseGeo = new THREE.BoxGeometry(bbox.w + 0.6, bbox.h + 0.6, 0.12)
  const baseMat = new THREE.MeshStandardMaterial({ color: 0xd8eef8, roughness: 0.55 })
  const baseMesh = new THREE.Mesh(baseGeo, baseMat)
  baseMesh.position.set(bbox.cx, bbox.cy, -0.10)  // top face at Z = -0.04, clear of floor
  baseMesh.receiveShadow = true
  group.add(baseMesh)

  // Rotate so extruded Z becomes world Y (upward)
  group.rotation.x = -Math.PI / 2
  return group
}

// ─── Scene pieces ─────────────────────────────────────────────────────────────
function buildGround() {
  const geo  = new THREE.PlaneGeometry(60, 60)
  const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
    color: 0xf2f8fc, roughness: 0.80,
  }))
  mesh.rotation.x = -Math.PI / 2
  mesh.position.y = -0.13
  mesh.receiveShadow = true
  scene.add(mesh)
}

// ─── Oval pool: deep left half + shallow right half + sloped ramp across basin ─
// The inner oval is split along x = 0:
//   x ≤ 0  →  deep floor at Z = 0       (darker blue, more water)
//   x ≥ 0  →  shallow floor at Z = STEP  (lighter blue, raised)
//   a sloped quad bridges the two at x ≈ 0
function addOvalPlatform(group) {
  const IRX   = 4.05          // inner oval x-radius
  const IRY   = 2.75          // inner oval y-radius
  const STEP  = 0.50          // height difference between deep and shallow floors
  const RAMPW = 0.50          // ramp strip width in X

  // All three floor/ramp materials are fully opaque with depthWrite ON so they
  // are always visible inside the transparent pool shell — no more disappearing floors.
  const deepMat = new THREE.MeshStandardMaterial({
    color: 0x1e6098, roughness: 0.20, metalness: 0.05,
    side: THREE.FrontSide, depthWrite: true,
  })
  const shallowMat = new THREE.MeshStandardMaterial({
    color: 0x55b8dc, roughness: 0.12, metalness: 0.05,
    side: THREE.FrontSide, depthWrite: true,
  })
  const rampMat = new THREE.MeshStandardMaterial({
    color: 0x3a94c0, roughness: 0.15, metalness: 0.05,
    side: THREE.DoubleSide, depthWrite: true,
  })

  // ── helper: build a ShapeGeometry and add at given Z ──────────────────────
  function addFloor(shape, zPos, mat, order = 1) {
    const mesh = new THREE.Mesh(new THREE.ShapeGeometry(shape, 48), mat)
    mesh.position.z = zPos
    mesh.renderOrder = order
    group.add(mesh)
  }

  // Angle on the ellipse at x = ±RAMPW/2, used to align floor edges with the ramp
  const tR     = Math.acos(RAMPW / (2 * IRX))   // ≈ 86.5 ° in radians
  const yInter = IRY * Math.sin(tR)              // y on the ellipse at x = ±RAMPW/2

  // ① Deep floor — arc from left edge up to x = −RAMPW/2 (stops where ramp begins)
  const deepSh = new THREE.Shape()
  deepSh.moveTo(-RAMPW / 2, yInter)
  deepSh.absellipse(0, 0, IRX, IRY, Math.PI - tR, Math.PI + tR, false, 0)
  deepSh.closePath()   // straight line from (−RAMPW/2, −yInter) back to (−RAMPW/2, yInter)
  addFloor(deepSh, 0.005, deepMat)

  // ② Shallow floor — arc from x = +RAMPW/2 to right edge (starts where ramp ends)
  const shallowSh = new THREE.Shape()
  shallowSh.moveTo(RAMPW / 2, -yInter)
  shallowSh.absellipse(0, 0, IRX, IRY, -tR, tR, false, 0)
  shallowSh.closePath()   // straight line from (+RAMPW/2, yInter) back to (+RAMPW/2, −yInter)
  addFloor(shallowSh, STEP + 0.005, shallowMat)

  // ③ Ramp — quad sloping from (x = −RAMPW/2, Z=0) to (x = +RAMPW/2, Z=STEP)
  //    Y extent clipped to the ellipse boundary at x = ±RAMPW/2  (= ±yInter)
  const rVerts = new Float32Array([
    -RAMPW / 2, -yInter, 0.005,
     RAMPW / 2, -yInter, STEP,
    -RAMPW / 2,  yInter, 0.005,
     RAMPW / 2,  yInter, STEP,
  ])
  const rGeo = new THREE.BufferGeometry()
  rGeo.setAttribute('position', new THREE.Float32BufferAttribute(rVerts, 3))
  rGeo.setIndex([0, 1, 2,  1, 3, 2])
  rGeo.computeVertexNormals()
  const rampMesh = new THREE.Mesh(rGeo, rampMat)
  rampMesh.renderOrder = 3
  group.add(rampMesh)

  // ④ Hatching lines across ramp surface to indicate slope (like reference image)
  const hatchMat = new THREE.LineBasicMaterial({
    color: 0xdaeef8, transparent: true, opacity: 0.85,
  })
  const NUM_LINES = 9
  for (let i = 0; i <= NUM_LINES; i++) {
    const t  = i / NUM_LINES
    const x  = -RAMPW / 2 + t * RAMPW
    const z  = 0.01 + t * STEP
    // Clip Y to the inner ellipse boundary at this x
    const yE = IRY * Math.sqrt(Math.max(0, 1 - (x / IRX) ** 2))
    const pts = [new THREE.Vector3(x, -yE, z), new THREE.Vector3(x, yE, z)]
    group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), hatchMat))
  }

  // ⑤ Step face — vertical wall at x = +RAMPW/2 showing the raised-floor edge
  //    Y extent matches the floor/ramp seam exactly (±yInter)
  const sfVerts = new Float32Array([
    RAMPW / 2, -yInter, 0.005,
    RAMPW / 2, -yInter, STEP,
    RAMPW / 2,  yInter, 0.005,
    RAMPW / 2,  yInter, STEP,
  ])
  const sfGeo = new THREE.BufferGeometry()
  sfGeo.setAttribute('position', new THREE.Float32BufferAttribute(sfVerts, 3))
  sfGeo.setIndex([0, 1, 2,  1, 3, 2])
  sfGeo.computeVertexNormals()
  const sfMesh = new THREE.Mesh(sfGeo, deepMat)
  sfMesh.renderOrder = 3
  group.add(sfMesh)
}

function buildAllPools() {
  const gx = 18, gz = 14   // grid spacing

  // ① Kidney-shaped  (top-left)
  const kg = buildPool(kidneyShape(1.0), kidneyShape(0.96))
  kg.position.set(-gx / 2, 0, -gz / 2)
  scene.add(kg)

  // ② Oval  (top-right) – deep/shallow split floor + ramp (custom floor, skip default)
  const og = buildPool(ovalShape(4.2, 2.9), ovalShape(4.05, 2.75), true)
  addOvalPlatform(og)
  og.position.set(gx / 2, 0, -gz / 2)
  scene.add(og)

  // ③ L-shaped  (bottom-left)
  const lg = buildPool(lShape(1.0), lShapeInner(1.0, WALL_T))
  lg.position.set(-gx / 2, 0, gz / 2)
  scene.add(lg)

  // ④ Irregular-shaped  (bottom-right)
  const ig = buildPool(irregularShape(1.0), irregularShape(0.96))
  ig.position.set(gx / 2, 0, gz / 2)
  scene.add(ig)
}

// ─── Init ─────────────────────────────────────────────────────────────────────
function init() {
  const canvas = canvasRef.value
  const w = canvas.clientWidth, h = canvas.clientHeight

  renderer = new THREE.WebGLRenderer({ canvas, antialias: true })
  renderer.setPixelRatio(window.devicePixelRatio)
  renderer.setSize(w, h)
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = THREE.PCFShadowMap
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.1

  scene = new THREE.Scene()
  scene.background = new THREE.Color(0xf0f7ff)
  scene.fog = new THREE.Fog(0xf0f7ff, 55, 90)

  camera = new THREE.PerspectiveCamera(40, w / h, 0.1, 200)
  camera.position.set(0, 36, 38)
  camera.lookAt(0, 0, 0)

  controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.dampingFactor = 0.07
  controls.target.set(0, 0, 0)
  controls.minDistance = 12
  controls.maxDistance = 80
  controls.maxPolarAngle = Math.PI / 2.1

  // Lighting
  scene.add(new THREE.AmbientLight(0xffffff, 2.2))

  const sun = new THREE.DirectionalLight(0xfff8f0, 2.8)
  sun.position.set(20, 35, 22)
  sun.castShadow = true
  sun.shadow.mapSize.set(2048, 2048)
  sun.shadow.camera.near = 1; sun.shadow.camera.far = 100
  ;[sun.shadow.camera.left, sun.shadow.camera.bottom] = [-35, -35]
  ;[sun.shadow.camera.right, sun.shadow.camera.top]   = [ 35,  35]
  sun.shadow.bias = -0.0008
  scene.add(sun)

  const fill = new THREE.DirectionalLight(0xadd8f8, 0.9)
  fill.position.set(-18, 14, -12)
  scene.add(fill)

  buildGround()
  buildAllPools()

  window.addEventListener('resize', onResize)
}

// ─── Label projection ─────────────────────────────────────────────────────────
function updateLabels() {
  const canvas = canvasRef.value
  if (!canvas) return
  const { width, height } = canvas.getBoundingClientRect()
  const tmp = new THREE.Vector3()
  labels.value.forEach(lb => {
    tmp.set(lb.wx, -0.8, lb.wz)
    tmp.project(camera)
    lb.x = (tmp.x *  0.5 + 0.5) * width
    lb.y = (tmp.y * -0.5 + 0.5) * height
  })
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
  controls.update()
  updateLabels()
  renderer.render(scene, camera)
}

onMounted(() => { init(); animate() })
onBeforeUnmount(() => {
  cancelAnimationFrame(animId)
  window.removeEventListener('resize', onResize)
  renderer.dispose()
})
</script>

<template>
  <div class="pool-wrapper">
    <!-- Header -->
    <div class="pool-header">
      <div class="hd-left">
        <div class="hd-icon">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none">
            <path d="M2 12c2-2 4-2 6 0s4 2 6 0 4-2 6 0" stroke="#4db8e8" stroke-width="2.2" stroke-linecap="round"/>
            <path d="M2 17c2-2 4-2 6 0s4 2 6 0 4-2 6 0" stroke="#4db8e8" stroke-width="2.2" stroke-linecap="round" opacity=".6"/>
          </svg>
        </div>
        <div>
          <h1>3D Swimming Pool Designer</h1>
          <p>Drag to rotate · Scroll to zoom · 4 pool shape variants</p>
        </div>
      </div>
      <div class="hd-badges">
        <span class="badge blue">Vue 3</span>
        <span class="badge teal">Three.js</span>
        <span class="badge sky">3D Pools</span>
      </div>
    </div>

    <!-- Canvas -->
    <canvas ref="canvasRef" class="three-canvas" />

    <!-- 3D-projected pool labels -->
    <div
      v-for="(lb, i) in labels"
      :key="i"
      class="pool-label"
      :style="{ left: lb.x + 'px', top: lb.y + 'px' }"
    >
      {{ lb.text }}
    </div>

    <!-- Legend -->
    <div class="legend">
      <div class="legend-title">LEGEND</div>
      <div class="legend-row"><span class="swatch wall" />Wall (semi-transparent)</div>
      <div class="legend-row"><span class="swatch waterline" />Waterline depth mark</div>
      <div class="legend-row"><span class="swatch floor" />Pool wall / floor</div>
      <div class="legend-row"><span class="swatch platform" />Ramp (oval)</div>
      <div class="legend-row"><span class="swatch shallow" />Shallow floor (oval)</div>
    </div>
  </div>
</template>

<style scoped>
.pool-wrapper {
  position: relative;
  width: 100%;
  height: 100vh;
  background: #f0f7ff;
  overflow: hidden;
  font-family: 'PingFang SC', 'Helvetica Neue', sans-serif;
}

.three-canvas {
  display: block;
  width: 100%;
  height: 100%;
}

/* ── Header ── */
.pool-header {
  position: absolute;
  top: 0; left: 0; right: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 24px;
  background: linear-gradient(180deg, rgba(240,247,255,0.96) 0%, transparent 100%);
  z-index: 10;
  pointer-events: none;
}
.hd-left { display: flex; align-items: center; gap: 12px; }
.hd-icon {
  width: 40px; height: 40px;
  background: rgba(77,184,232,0.12);
  border-radius: 10px;
  display: flex; align-items: center; justify-content: center;
  border: 1px solid rgba(77,184,232,0.25);
}
.pool-header h1 {
  margin: 0; font-size: 18px; font-weight: 700;
  color: #1a3a55; letter-spacing: 0.5px;
}
.pool-header p { margin: 2px 0 0; font-size: 11px; color: #5a88aa; }
.hd-badges { display: flex; gap: 7px; }
.badge {
  padding: 3px 11px; border-radius: 20px;
  font-size: 11px; font-weight: 600;
}
.badge.blue  { background: rgba(26,120,184,0.10); border: 1px solid rgba(26,120,184,0.30); color: #1a78b8; }
.badge.teal  { background: rgba(20,160,140,0.10); border: 1px solid rgba(20,160,140,0.30); color: #14a08c; }
.badge.sky   { background: rgba(77,184,232,0.12); border: 1px solid rgba(77,184,232,0.35); color: #3598c8; }

/* ── Pool labels ── */
.pool-label {
  position: absolute;
  transform: translateX(-50%);
  font-size: 11px; font-weight: 700;
  letter-spacing: 1.8px; color: #2a5a78;
  pointer-events: none; white-space: nowrap;
  text-shadow: 0 1px 4px rgba(255,255,255,0.9);
}

/* ── Legend ── */
.legend {
  position: absolute; bottom: 28px; right: 24px;
  background: rgba(240,247,255,0.88);
  border: 1px solid rgba(77,184,232,0.25);
  border-radius: 10px; padding: 14px 18px;
  z-index: 10; backdrop-filter: blur(6px); min-width: 195px;
}
.legend-title {
  font-size: 10px; font-weight: 700;
  color: #5a88aa; letter-spacing: 2.5px; margin-bottom: 10px;
}
.legend-row {
  display: flex; align-items: center; gap: 9px;
  margin-bottom: 7px; font-size: 12px; color: #2a5a78;
}
.legend-row:last-child { margin-bottom: 0; }
.swatch { width: 14px; height: 14px; border-radius: 3px; flex-shrink: 0; }
.swatch.wall      { background: rgba(136,204,238,0.45); border: 1px solid rgba(136,204,238,0.7); }
.swatch.waterline { background: rgba(85,153,204,0.75); }
.swatch.floor     { background: rgba(136,204,238,0.45); border: 1px solid rgba(136,204,238,0.7); }
.swatch.platform  { background: rgba(74,144,187,0.68); }
.swatch.shallow   { background: rgba(85,184,220,0.75); }
</style>
