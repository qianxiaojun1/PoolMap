<script setup>
/**
 * 量子 swimming PoolMap 显示方案（three.js 正交轴测图）
 *
 * 协议只给区域平面轮廓，不给池深，所以池深写死为 √(长 × 宽) × DEPTH_RATIO；
 * 斜坡 mock 阶段协议 angle 不可信，渲染统一按 20°，并钳制在池深以内。
 */
import { computed, ref, shallowRef, watch, onMounted, onBeforeUnmount } from 'vue'
import * as THREE from 'three'
import { AREA_KIND, normalizeMapInfo } from '../map/adapter.js'
import { buildPoolModel, planeZ, beachHeight, beachHolePolygons, distPointToPolygon, closestPointOnPolygon } from '../map/geometry.js'

const props = defineProps({
  /** getMapInfo / onMapInfo 的 data，兼容信封 / 数组 */
  mapInfo: { type: [Object, Array], default: null },
})

const emit = defineEmits(['ready'])

const COLOR = {
  floorGradNear: 0x58aeea,
  floorGradFar: 0x2c88d6,
  beachNear: 0x7ec4f0,
  beachFar: 0x3b96dc,
  wallWet: 0x7ec4f0,
  wallDry: 0xeeeeee,
  nearEdge: 0xffffff,
  solidWhite: 0xefeff1,
  riser: 0x9dc0da,
  rimTop: 0xfcfcfc,
  rimSide: 0xdadada,
  baseTop: 0xfcfcfc,
  baseSide: 0xe6e9ec,
  waterLine: 0xb8dcf5,
}

const DEPTH_RATIO = 0.6
const MAX_RISE_RATIO = 0.55
const SLOPE_ANGLE_DEG = 20
const STEP_HEIGHT = 0.45
const WATERLINE_DROP_RATIO = 0.07
const WATERLINE_BAND_RATIO = 0.022

const ELEVATION_DEG = 15
const AZIMUTH_LONG_X = -57.4
const AZIMUTH_LONG_Y = 32.6

const SHELL_RATIO = {
  rimWidth: 0.022,
  rimOverhang: 0.008,
  rimHeight: 0.026,
  baseWidth: 0.01,
  baseHeight: 0.022,
}

const canvasRef = ref(null)
const wrapRef = ref(null)
const poolModel = shallowRef(null)

const normalized = computed(() => {
  const info = normalizeMapInfo(props.mapInfo)
  return {
    ...info,
    areas: info.areas.map((area) =>
      area.kind === AREA_KIND.SLOPE ? { ...area, angle: SLOPE_ANGLE_DEG } : area,
    ),
  }
})

let renderer
let scene
let camera
let poolGroup
let shellSize = SHELL_RATIO
let resizeObserver

function createBuilder() {
  const positions = []
  const colors = []

  const pushVertex = (p, color) => {
    positions.push(p[0], p[1], p[2])
    colors.push(color.r, color.g, color.b)
  }

  return {
    quad(a, b, c, d, ca, cb, cc, cd) {
      pushVertex(a, ca)
      pushVertex(b, cb)
      pushVertex(c, cc)
      pushVertex(a, ca)
      pushVertex(c, cc)
      pushVertex(d, cd)
    },
    isEmpty: () => positions.length === 0,
    toGeometry() {
      const geometry = new THREE.BufferGeometry()
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
      geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3))
      return geometry
    },
  }
}

function basicMaterial() {
  return new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide })
}

function waterLineMaterial(opacity) {
  return new THREE.MeshBasicMaterial({
    color: COLOR.waterLine,
    transparent: true,
    opacity,
    side: THREE.DoubleSide,
    depthWrite: false,
  })
}

function edgeLineMaterial() {
  return new THREE.LineBasicMaterial({
    color: COLOR.nearEdge,
    transparent: true,
    opacity: 0.92,
  })
}

function edgeFacingUser(p, q, viewDir) {
  const dx = q.x - p.x
  const dy = q.y - p.y
  const len = Math.hypot(dx, dy) || 1
  return (dy / len) * viewDir.x + (-dx / len) * viewDir.y >= 0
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

function pointInPolygon(x, y, poly) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x
    const yi = poly[i].y
    const xj = poly[j].x
    const yj = poly[j].y
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function closestEdgeFacingUser(x, y, ring, viewDir) {
  let best = Infinity
  let facing = false
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i]
    const q = ring[(i + 1) % ring.length]
    const d = distPointSeg({ x, y }, p, q)
    if (d < best) {
      best = d
      facing = edgeFacingUser(p, q, viewDir)
    }
  }
  return facing
}

/** 只保留远侧缓坡，丢掉近侧剖切面和误剖到池底内部的面。
 * 池底尚未拼拢时，缝会被三角化成贯通水面的墙，这时只留贴外轮廓的环带。
 */
function keepFarBeachGeometry(geometry, colors, ring, viewDir, floorPolys, clipCracks) {
  const pos = geometry.attributes.position
  const index = geometry.index
  const pick = []

  const keepTri = (ia, ib, ic) => {
    const x = (pos.getX(ia) + pos.getX(ib) + pos.getX(ic)) / 3
    const y = (pos.getY(ia) + pos.getY(ib) + pos.getY(ic)) / 3
    if (floorPolys.some((poly) => pointInPolygon(x, y, poly))) return false
    if (closestEdgeFacingUser(x, y, ring, viewDir)) return false
    if (!clipCracks) return true
    const centroid = { x, y }
    let dInner = Infinity
    for (const poly of floorPolys) dInner = Math.min(dInner, distPointToPolygon(centroid, poly))
    const dOuter = distPointToPolygon(centroid, ring)
    return dOuter <= Math.max(0.28, dInner * 1.35)
  }

  const push = (i) => {
    pick.push(pos.getX(i), pos.getY(i), pos.getZ(i), colors[i * 3], colors[i * 3 + 1], colors[i * 3 + 2])
  }

  if (index) {
    for (let t = 0; t < index.count; t += 3) {
      const ia = index.getX(t)
      const ib = index.getX(t + 1)
      const ic = index.getX(t + 2)
      if (!keepTri(ia, ib, ic)) continue
      push(ia)
      push(ib)
      push(ic)
    }
  } else {
    for (let i = 0; i < pos.count; i += 3) {
      if (!keepTri(i, i + 1, i + 2)) continue
      push(i)
      push(i + 1)
      push(i + 2)
    }
  }

  if (!pick.length) return null

  const n = pick.length / 6
  const positions = new Float32Array(n * 3)
  const nextColors = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    positions[i * 3] = pick[i * 6]
    positions[i * 3 + 1] = pick[i * 6 + 1]
    positions[i * 3 + 2] = pick[i * 6 + 2]
    nextColors[i * 3] = pick[i * 6 + 3]
    nextColors[i * 3 + 1] = pick[i * 6 + 4]
    nextColors[i * 3 + 2] = pick[i * 6 + 5]
  }

  const clipped = new THREE.BufferGeometry()
  clipped.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  clipped.setAttribute('color', new THREE.BufferAttribute(nextColors, 3))
  return clipped
}

function addNearWireframe(group, ring, viewDir, baseZ, wallTop, waterLineZ) {
  const count = ring.length
  if (count < 3) return

  const isNear = []
  for (let i = 0; i < count; i++) {
    isNear.push(edgeFacingUser(ring[i], ring[(i + 1) % count], viewDir))
  }

  const segments = []
  const seg = (ax, ay, az, bx, by, bz) => segments.push(ax, ay, az, bx, by, bz)

  for (let i = 0; i < count; i++) {
    if (!isNear[i]) continue
    const p = ring[i]
    const q = ring[(i + 1) % count]
    seg(p.x, p.y, baseZ, q.x, q.y, baseZ)
    seg(p.x, p.y, wallTop, q.x, q.y, wallTop)
    seg(p.x, p.y, waterLineZ, q.x, q.y, waterLineZ)
  }

  for (let i = 0; i < count; i++) {
    const prevNear = isNear[(i - 1 + count) % count]
    const nextNear = isNear[i]
    if (prevNear === nextNear) continue
    const p = ring[i]
    seg(p.x, p.y, baseZ, p.x, p.y, wallTop)
  }

  if (!segments.length) return

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(segments, 3))
  const lines = new THREE.LineSegments(geo, edgeLineMaterial())
  lines.renderOrder = 10
  group.add(lines)
}

function viewDirection(model) {
  const azimuthDeg = model.size.x >= model.size.y ? AZIMUTH_LONG_X : AZIMUTH_LONG_Y
  const azimuth = (azimuthDeg * Math.PI) / 180
  const elevation = (ELEVATION_DEG * Math.PI) / 180
  return new THREE.Vector3(
    Math.cos(elevation) * Math.cos(azimuth),
    Math.cos(elevation) * Math.sin(azimuth),
    Math.sin(elevation),
  ).normalize()
}

function offsetPolyline(points, closed, distance) {
  const count = points.length
  const edgeCount = closed ? count : count - 1
  const normals = []
  for (let i = 0; i < edgeCount; i++) {
    const p = points[i]
    const q = points[(i + 1) % count]
    const dx = q.x - p.x
    const dy = q.y - p.y
    const len = Math.hypot(dx, dy) || 1
    normals.push({ x: dy / len, y: -dx / len })
  }

  return points.map((p, i) => {
    const prev = closed ? normals[(i - 1 + edgeCount) % edgeCount] : normals[Math.max(0, i - 1)]
    const next = closed ? normals[i % edgeCount] : normals[Math.min(edgeCount - 1, i)]
    let mx = prev.x + next.x
    let my = prev.y + next.y
    const len = Math.hypot(mx, my)
    if (len < 1e-6) {
      mx = next.x
      my = next.y
    } else {
      mx /= len
      my /= len
    }
    const scale = distance / Math.max(0.35, mx * next.x + my * next.y)
    return { x: p.x + mx * scale, y: p.y + my * scale }
  })
}

function addLedge(builder, chain, closed, inward, outward, zBottom, zTop, topColor, sideColor) {
  if (chain.length < 2) return
  const inner = offsetPolyline(chain, closed, -inward)
  const outer = offsetPolyline(chain, closed, outward)
  const segments = closed ? chain.length : chain.length - 1

  for (let i = 0; i < segments; i++) {
    const j = (i + 1) % chain.length
    builder.quad(
      [inner[i].x, inner[i].y, zTop],
      [outer[i].x, outer[i].y, zTop],
      [outer[j].x, outer[j].y, zTop],
      [inner[j].x, inner[j].y, zTop],
      topColor, topColor, topColor, topColor,
    )
    builder.quad(
      [outer[i].x, outer[i].y, zBottom],
      [outer[j].x, outer[j].y, zBottom],
      [outer[j].x, outer[j].y, zTop],
      [outer[i].x, outer[i].y, zTop],
      sideColor, sideColor, sideColor, sideColor,
    )
    builder.quad(
      [inner[i].x, inner[i].y, zBottom],
      [inner[j].x, inner[j].y, zBottom],
      [inner[j].x, inner[j].y, zTop],
      [inner[i].x, inner[i].y, zTop],
      sideColor, sideColor, sideColor, sideColor,
    )
  }

  if (!closed) {
    for (const index of [0, chain.length - 1]) {
      builder.quad(
        [inner[index].x, inner[index].y, zBottom],
        [outer[index].x, outer[index].y, zBottom],
        [outer[index].x, outer[index].y, zTop],
        [inner[index].x, inner[index].y, zTop],
        sideColor, sideColor, sideColor, sideColor,
      )
    }
  }
}

function farEdgeChains(ring, viewDir) {
  const count = ring.length
  const isFar = ring.map((p, i) => {
    const q = ring[(i + 1) % count]
    const dx = q.x - p.x
    const dy = q.y - p.y
    const len = Math.hypot(dx, dy) || 1
    return (dy / len) * viewDir.x + (-dx / len) * viewDir.y < 0
  })

  if (isFar.every(Boolean)) return [[...ring, ring[0]]]

  const chains = []
  for (let index = 0; index < count; index++) {
    if (!isFar[index] || isFar[(index - 1 + count) % count]) continue
    const chain = [ring[index]]
    let cursor = index
    while (isFar[cursor]) {
      chain.push(ring[(cursor + 1) % count])
      cursor = (cursor + 1) % count
      if (cursor === index) break
    }
    chains.push(chain)
  }
  return chains
}

function disposeGroup() {
  if (!poolGroup) return
  scene.remove(poolGroup)
  poolGroup.traverse((object) => {
    object.geometry?.dispose()
    object.material?.dispose()
  })
  poolGroup = null
}

function buildScene() {
  disposeGroup()

  const probe = buildPoolModel(normalized.value, { wallHeight: 1, stepHeight: STEP_HEIGHT })
  if (!probe) {
    poolModel.value = null
    return
  }

  const longest = Math.max(probe.size.x, probe.size.y) || 1
  const meanSide = Math.sqrt(probe.size.x * probe.size.y) || longest
  const wallHeight = DEPTH_RATIO * meanSide

  const model = buildPoolModel(normalized.value, {
    wallHeight,
    stepHeight: STEP_HEIGHT,
    maxRise: wallHeight * MAX_RISE_RATIO,
  })
  poolModel.value = model
  const shellRing = model.shellRing?.length >= 3 ? model.shellRing : model.ring
  const rimRing = model.rimRing?.length >= 3 ? model.rimRing : shellRing

  shellSize = {
    rimWidth: SHELL_RATIO.rimWidth * longest,
    rimOverhang: SHELL_RATIO.rimOverhang * longest,
    rimHeight: SHELL_RATIO.rimHeight * longest,
    baseWidth: SHELL_RATIO.baseWidth * longest,
    baseHeight: SHELL_RATIO.baseHeight * longest,
  }

  const viewDir = viewDirection(model)

  let depthMin = Infinity
  let depthMax = -Infinity
  const rawDepth = (x, y) => -(x * viewDir.x + y * viewDir.y)
  for (const p of shellRing) {
    const d = rawDepth(p.x, p.y)
    depthMin = Math.min(depthMin, d)
    depthMax = Math.max(depthMax, d)
  }
  const depthSpan = depthMax - depthMin || 1
  const depthAt = (x, y) => (rawDepth(x, y) - depthMin) / depthSpan

  const mixCache = new Map()
  const mixColor = (nearHex, farHex, t) => {
    const key = `${nearHex}-${farHex}-${Math.round(t * 64)}`
    let color = mixCache.get(key)
    if (!color) {
      color = new THREE.Color(nearHex).lerp(new THREE.Color(farHex), t)
      mixCache.set(key, color)
    }
    return color
  }

  poolGroup = new THREE.Group()

  const baseZ = model.bounds.minZ
  const wallTop = model.wallTop
  const poolDepth = wallTop - baseZ
  const waterLineZ = wallTop - poolDepth * WATERLINE_DROP_RATIO
  const waterBandH = poolDepth * WATERLINE_BAND_RATIO

  function addRaisedSolid(area) {
    if (area.kind !== AREA_KIND.SHALLOW) return

    let maxTop = baseZ
    for (const p of area.polygon) {
      maxTop = Math.max(maxTop, planeZ(area.plane, p.x, p.y))
    }
    if (maxTop <= baseZ + 1e-4) return

    const fillColor = new THREE.Color(COLOR.solidWhite)

    const shape = new THREE.Shape()
    shape.moveTo(area.polygon[0].x, area.polygon[0].y)
    for (let i = 1; i < area.polygon.length; i++) {
      shape.lineTo(area.polygon[i].x, area.polygon[i].y)
    }
    shape.closePath()

    const bottomGeo = new THREE.ShapeGeometry(shape)
    const bottomPos = bottomGeo.attributes.position
    const bottomColors = new Float32Array(bottomPos.count * 3)
    for (let i = 0; i < bottomPos.count; i++) {
      bottomPos.setZ(i, baseZ)
      bottomColors[i * 3] = fillColor.r
      bottomColors[i * 3 + 1] = fillColor.g
      bottomColors[i * 3 + 2] = fillColor.b
    }
    bottomGeo.setAttribute('color', new THREE.BufferAttribute(bottomColors, 3))
    bottomPos.needsUpdate = true
    poolGroup.add(new THREE.Mesh(bottomGeo, basicMaterial()))

    const sideBuilder = createBuilder()
    const n = area.polygon.length
    for (let i = 0; i < n; i++) {
      const p = area.polygon[i]
      const q = area.polygon[(i + 1) % n]
      const zP = planeZ(area.plane, p.x, p.y)
      const zQ = planeZ(area.plane, q.x, q.y)
      if (Math.max(zP, zQ) <= baseZ + 1e-4) continue

      sideBuilder.quad(
        [p.x, p.y, baseZ],
        [q.x, q.y, baseZ],
        [q.x, q.y, zQ],
        [p.x, p.y, zP],
        fillColor, fillColor, fillColor, fillColor,
      )
    }
    if (!sideBuilder.isEmpty()) {
      poolGroup.add(new THREE.Mesh(sideBuilder.toGeometry(), basicMaterial()))
    }
  }

  for (const area of model.areas) addRaisedSolid(area)

  const floorZAt = (x, y) => {
    for (const area of model.areas) {
      if (pointInPolygon(x, y, area.polygon)) return planeZ(area.plane, x, y)
    }
    let best = Infinity
    let z = 0
    for (const area of model.areas) {
      const hit = closestPointOnPolygon({ x, y }, area.polygon)
      if (hit.d < best) {
        best = hit.d
        z = planeZ(area.plane, hit.x, hit.y)
      }
    }
    return z
  }

  const addFloorMesh = (poly) => {
    if (poly.length < 3) return
    const shape = new THREE.Shape()
    shape.moveTo(poly[0].x, poly[0].y)
    for (let i = 1; i < poly.length; i++) shape.lineTo(poly[i].x, poly[i].y)
    shape.closePath()
    const geometry = new THREE.ShapeGeometry(shape)
    const position = geometry.attributes.position
    const colors = new Float32Array(position.count * 3)
    for (let i = 0; i < position.count; i++) {
      const x = position.getX(i)
      const y = position.getY(i)
      position.setZ(i, floorZAt(x, y))
      const color = mixColor(COLOR.floorGradNear, COLOR.floorGradFar, depthAt(x, y))
      colors[i * 3] = color.r
      colors[i * 3 + 1] = color.g
      colors[i * 3 + 2] = color.b
    }
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    position.needsUpdate = true
    poolGroup.add(new THREE.Mesh(geometry, basicMaterial()))
  }

  const unionHoles = beachHolePolygons(model)
  if (unionHoles.length === 1) addFloorMesh(unionHoles[0])
  else for (const area of model.areas) addFloorMesh(area.polygon)

  const stepBuilder = createBuilder()
  const riserColor = new THREE.Color(COLOR.riser)
  for (const riser of model.risers) {
    stepBuilder.quad(
      [riser.p.x, riser.p.y, riser.lowP],
      [riser.q.x, riser.q.y, riser.lowQ],
      [riser.q.x, riser.q.y, riser.highQ],
      [riser.p.x, riser.p.y, riser.highP],
      riserColor, riserColor, riserColor, riserColor,
    )
  }
  if (!stepBuilder.isEmpty()) {
    poolGroup.add(new THREE.Mesh(stepBuilder.toGeometry(), basicMaterial()))
  }

  if (model.hasBeach) {
    const beachShape = new THREE.Shape()
    beachShape.moveTo(shellRing[0].x, shellRing[0].y)
    for (let i = 1; i < shellRing.length; i++) {
      beachShape.lineTo(shellRing[i].x, shellRing[i].y)
    }
    beachShape.closePath()
    for (const poly of beachHolePolygons(model)) {
      if (poly.length < 3) continue
      const hole = new THREE.Path()
      const pts = [...poly].reverse()
      hole.moveTo(pts[0].x, pts[0].y)
      for (let i = 1; i < pts.length; i++) hole.lineTo(pts[i].x, pts[i].y)
      hole.closePath()
      beachShape.holes.push(hole)
    }
    const clipCracks = beachShape.holes.length > 1

    const beachGeo = new THREE.ShapeGeometry(beachShape)
    const beachPos = beachGeo.attributes.position
    const beachColors = new Float32Array(beachPos.count * 3)
    for (let i = 0; i < beachPos.count; i++) {
      const x = beachPos.getX(i)
      const y = beachPos.getY(i)
      const z = beachHeight(x, y, model.areas, shellRing, waterLineZ, SLOPE_ANGLE_DEG)
      beachPos.setZ(i, z)
      const t =
        waterLineZ - baseZ < 1e-4 ? 1 : Math.max(0, Math.min(1, (z - baseZ) / (waterLineZ - baseZ)))
      const color = mixColor(COLOR.beachNear, COLOR.beachFar, 0.35 + 0.45 * t)
      beachColors[i * 3] = color.r
      beachColors[i * 3 + 1] = color.g
      beachColors[i * 3 + 2] = color.b
    }
    beachGeo.setAttribute('color', new THREE.BufferAttribute(beachColors, 3))
    beachPos.needsUpdate = true
    const farBeach = keepFarBeachGeometry(
      beachGeo,
      beachColors,
      shellRing,
      viewDir,
      model.areas.map((area) => area.polygon),
      clipCracks,
    )
    beachGeo.dispose()
    if (farBeach) poolGroup.add(new THREE.Mesh(farBeach, basicMaterial()))
  }

  const wallBuilder = createBuilder()
  const chains = farEdgeChains(shellRing, viewDir)
  const wallWet = new THREE.Color(COLOR.wallWet)
  const wallDry = new THREE.Color(COLOR.wallDry)
  for (const chain of chains) {
    for (let i = 0; i + 1 < chain.length; i++) {
      const p = chain[i]
      const q = chain[i + 1]

      wallBuilder.quad(
        [p.x, p.y, baseZ],
        [q.x, q.y, baseZ],
        [q.x, q.y, waterLineZ],
        [p.x, p.y, waterLineZ],
        wallWet,
        wallWet,
        wallWet,
        wallWet,
      )
      wallBuilder.quad(
        [p.x, p.y, waterLineZ],
        [q.x, q.y, waterLineZ],
        [q.x, q.y, wallTop],
        [p.x, p.y, wallTop],
        wallDry,
        wallDry,
        wallDry,
        wallDry,
      )
    }
  }
  if (!wallBuilder.isEmpty()) {
    poolGroup.add(new THREE.Mesh(wallBuilder.toGeometry(), basicMaterial()))
  }

  {
    const waterShape = new THREE.Shape()
    waterShape.moveTo(shellRing[0].x, shellRing[0].y)
    for (let i = 1; i < shellRing.length; i++) {
      waterShape.lineTo(shellRing[i].x, shellRing[i].y)
    }
    waterShape.closePath()

    const surfaceGeo = new THREE.ShapeGeometry(waterShape)
    const surfacePos = surfaceGeo.attributes.position
    for (let i = 0; i < surfacePos.count; i++) surfacePos.setZ(i, waterLineZ)
    surfacePos.needsUpdate = true

    const waterSurface = new THREE.Mesh(
      surfaceGeo,
      waterLineMaterial(0.26),
    )
    waterSurface.renderOrder = 2
    poolGroup.add(waterSurface)

    const bandBuilder = createBuilder()
    const bandColor = new THREE.Color(COLOR.waterLine)
    const bandBottom = waterLineZ - waterBandH
    for (const chain of chains) {
      for (let i = 0; i + 1 < chain.length; i++) {
        const p = chain[i]
        const q = chain[i + 1]
        bandBuilder.quad(
          [p.x, p.y, bandBottom],
          [q.x, q.y, bandBottom],
          [q.x, q.y, waterLineZ],
          [p.x, p.y, waterLineZ],
          bandColor, bandColor, bandColor, bandColor,
        )
      }
    }
    if (!bandBuilder.isEmpty()) {
      const waterBand = new THREE.Mesh(bandBuilder.toGeometry(), waterLineMaterial(0.42))
      waterBand.renderOrder = 3
      poolGroup.add(waterBand)
    }
  }

  addNearWireframe(poolGroup, rimRing, viewDir, baseZ, wallTop, waterLineZ)

  const shellBuilder = createBuilder()
  const rimTop = new THREE.Color(COLOR.rimTop)
  const rimSide = new THREE.Color(COLOR.rimSide)
  const baseTop = new THREE.Color(COLOR.baseTop)
  const baseSide = new THREE.Color(COLOR.baseSide)

  const rimChains = farEdgeChains(rimRing, viewDir)
  for (const chain of rimChains) {
    const closed = chain.length === rimRing.length + 1
    const points = closed ? chain.slice(0, -1) : chain
    addLedge(
      shellBuilder, points, closed,
      shellSize.rimOverhang, shellSize.rimWidth,
      wallTop, wallTop + shellSize.rimHeight,
      rimTop, rimSide,
    )
  }
  addLedge(
    shellBuilder, rimRing, true,
    0, shellSize.baseWidth,
    baseZ - shellSize.baseHeight, baseZ,
    baseTop, baseSide,
  )

  if (!shellBuilder.isEmpty()) {
    poolGroup.add(new THREE.Mesh(shellBuilder.toGeometry(), basicMaterial()))
  }

  scene.add(poolGroup)
  fitCamera(model, viewDir)
  emit('ready', model)
}

function fitCamera(model, viewDir) {
  const { minX, maxX, minY, maxY, minZ } = model.bounds
  const target = new THREE.Vector3((minX + maxX) / 2, (minY + maxY) / 2, (minZ + model.wallTop) / 2)
  const radius = Math.hypot(maxX - minX, maxY - minY, model.wallTop - minZ) || 1

  camera.up.set(0, 0, 1)
  camera.position.copy(target).addScaledVector(viewDir, radius * 4)
  camera.lookAt(target)
  camera.updateMatrixWorld(true)

  const pad = Math.max(shellSize.rimWidth, shellSize.baseWidth)
  const fitRing =
    model.rimRing?.length >= 3 ? model.rimRing : model.shellRing?.length >= 3 ? model.shellRing : model.ring
  const corners = []
  for (const p of fitRing) {
    for (const z of [minZ - shellSize.baseHeight, model.wallTop + shellSize.rimHeight]) {
      for (const [ox, oy] of [[-pad, -pad], [pad, -pad], [pad, pad], [-pad, pad]]) {
        corners.push(new THREE.Vector3(p.x + ox, p.y + oy, z))
      }
    }
  }

  let left = Infinity
  let right = -Infinity
  let bottom = Infinity
  let top = -Infinity
  for (const corner of corners) {
    const view = corner.applyMatrix4(camera.matrixWorldInverse)
    left = Math.min(left, view.x)
    right = Math.max(right, view.x)
    bottom = Math.min(bottom, view.y)
    top = Math.max(top, view.y)
  }

  const aspect = camera.userData.aspect || 1
  let width = (right - left) * 1.04
  let height = (top - bottom) * 1.04
  if (width / height > aspect) height = width / aspect
  else width = height * aspect

  const cx = (left + right) / 2
  const cy = (bottom + top) / 2
  camera.left = cx - width / 2
  camera.right = cx + width / 2
  camera.bottom = cy - height / 2
  camera.top = cy + height / 2
  camera.near = 0.01
  camera.far = radius * 12
  camera.updateProjectionMatrix()
}

function resize() {
  const wrap = wrapRef.value
  if (!wrap || !renderer) return
  const width = wrap.clientWidth
  const height = wrap.clientHeight
  if (!width || !height) return

  renderer.setSize(width, height, false)
  camera.userData.aspect = width / height
  if (poolModel.value) fitCamera(poolModel.value, viewDirection(poolModel.value))
  renderer.render(scene, camera)
}

onMounted(() => {
  renderer = new THREE.WebGLRenderer({ canvas: canvasRef.value, antialias: true, alpha: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
  renderer.setClearAlpha(0)
  renderer.outputColorSpace = THREE.SRGBColorSpace

  scene = new THREE.Scene()
  camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 100)
  camera.userData.aspect = 1

  buildScene()
  resize()

  resizeObserver = new ResizeObserver(resize)
  resizeObserver.observe(wrapRef.value)
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  disposeGroup()
  renderer?.dispose()
  renderer = null
})

watch(normalized, () => {
  if (!renderer) return
  buildScene()
  resize()
})
</script>

<template>
  <div ref="wrapRef" class="pool-map">
    <canvas ref="canvasRef" class="pool-map__canvas" />
  </div>
</template>

<style scoped>
.pool-map {
  width: 100%;
  height: 100%;
}

.pool-map__canvas {
  display: block;
  width: 100%;
  height: 100%;
  filter: drop-shadow(10px 12px 16px rgba(31, 55, 72, 0.16));
}
</style>
