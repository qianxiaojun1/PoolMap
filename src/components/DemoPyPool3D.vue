<script setup>
/**
 * demo.py 方案的 3D 泳池：几何在 Web Worker 中由 map/demoPyPool.js 生成，
 * 这里只负责 three.js 渲染、相机交互，以及随方位角重建的近侧剖切池壁。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { DEMO_POOL_COLORS, DEMO_POOL_DEFAULTS, buildDemoPoolShell } from '../map/demoPyPool.js'

const props = defineProps({
  mapInfo: { type: Object, required: true },
  options: { type: Object, default: () => ({}) },
  /** 旋转时按当前方位角重新剖切池壁；关闭则固定为 options.azimuth 的剖切 */
  dynamicCutaway: { type: Boolean, default: true },
  showFeatureLines: { type: Boolean, default: true },
  interactive: { type: Boolean, default: true },
})

const emit = defineEmits(['ready', 'error', 'building'])

const wrapRef = ref(null)
const canvasRef = ref(null)

let renderer = null
let scene = null
let camera = null
let controls = null
let resizeObserver = null
let worker = null
let requestId = 0

let poolGroup = null
let shellMesh = null
let waterMesh = null
let featureLines = null
let pool = null
let shellAzimuth = null
let center = new THREE.Vector3()

const material = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })
const waterMaterial = new THREE.MeshLambertMaterial({
  vertexColors: true,
  transparent: true,
  opacity: 0.3,
  depthWrite: false,
  side: THREE.DoubleSide,
  polygonOffset: true,
  polygonOffsetFactor: -2,
  polygonOffsetUnits: -2,
})
const lineMaterial = new THREE.LineBasicMaterial({
  color: new THREE.Color().setRGB(...DEMO_POOL_COLORS.featureLine, THREE.SRGBColorSpace),
  transparent: true,
  opacity: 0.85,
})

const mergedOptions = () => ({ ...DEMO_POOL_DEFAULTS, ...props.options })

const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)

/** demo.py 为 z 向上的 (x, y, z)，three.js 为 y 向上：(x, y, z) → (x, z, -y)。 */
function toGeometry({ positions, normals, colors, indices }) {
  const count = positions.length / 3
  const pos = new Float32Array(positions.length)
  const nor = new Float32Array(normals.length)
  const col = new Float32Array(colors.length)
  for (let i = 0; i < count; i++) {
    pos[3 * i] = positions[3 * i] - center.x
    pos[3 * i + 1] = positions[3 * i + 2]
    pos[3 * i + 2] = -positions[3 * i + 1] - center.z
    nor[3 * i] = normals[3 * i]
    nor[3 * i + 1] = normals[3 * i + 2]
    nor[3 * i + 2] = -normals[3 * i + 1]
    col[3 * i] = srgbToLinear(colors[3 * i])
    col[3 * i + 1] = srgbToLinear(colors[3 * i + 1])
    col[3 * i + 2] = srgbToLinear(colors[3 * i + 2])
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3))
  geometry.setAttribute('normal', new THREE.BufferAttribute(nor, 3))
  geometry.setAttribute('color', new THREE.BufferAttribute(col, 3))
  geometry.setIndex(new THREE.BufferAttribute(indices, 1))
  return geometry
}

function buildFeatureLines(lines) {
  const segments = []
  for (const line of lines) {
    for (let i = 0; i + 1 < line.length; i++) {
      const a = line[i]
      const b = line[i + 1]
      segments.push(a[0] - center.x, a[2], -a[1] - center.z, b[0] - center.x, b[2], -b[1] - center.z)
    }
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(segments, 3))
  const object = new THREE.LineSegments(geometry, lineMaterial)
  object.renderOrder = 1
  return object
}

function disposePool() {
  if (!poolGroup) return
  poolGroup.traverse((object) => object.geometry?.dispose())
  scene.remove(poolGroup)
  poolGroup = null
  shellMesh = null
  waterMesh = null
  featureLines = null
  shellAzimuth = null
}

function currentAzimuth() {
  const offset = camera.position.clone().sub(controls.target)
  return THREE.MathUtils.radToDeg(Math.atan2(offset.x, offset.z))
}

function updateShell(force = false) {
  if (!pool || !poolGroup) return
  const azimuth = props.dynamicCutaway ? currentAzimuth() : mergedOptions().azimuth
  if (!force && shellAzimuth !== null && Math.abs(azimuth - shellAzimuth) < 2) return
  shellAzimuth = azimuth
  if (shellMesh) {
    shellMesh.geometry.dispose()
    poolGroup.remove(shellMesh)
  }
  shellMesh = new THREE.Mesh(toGeometry(buildDemoPoolShell(pool, mergedOptions(), azimuth)), material)
  poolGroup.add(shellMesh)
}

function placeCamera() {
  const opt = mergedOptions()
  const az = THREE.MathUtils.degToRad(opt.azimuth)
  const el = THREE.MathUtils.degToRad(opt.elevation)
  const { min, max } = pool.bounds
  const radius = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2])
  const targetY = (min[2] + max[2]) / 2
  controls.target.set(0, targetY, 0)
  camera.position.set(
    radius * Math.sin(az) * Math.cos(el),
    targetY + radius * Math.sin(el),
    radius * Math.cos(az) * Math.cos(el),
  )
  camera.zoom = 1
  camera.near = 0.01
  camera.far = radius * 6
  camera.lookAt(controls.target)
  controls.update()
}

/** 正交相机视口包住整个包围盒（池壁全高），保持画布宽高比。 */
function fitCamera() {
  if (!pool) return
  const { min, max } = pool.bounds
  camera.updateMatrixWorld()
  const inv = camera.matrixWorldInverse
  let left = Infinity
  let right = -Infinity
  let bottom = Infinity
  let top = -Infinity
  for (const x of [min[0], max[0]]) {
    for (const y of [min[1], max[1]]) {
      for (const z of [min[2], max[2]]) {
        const v = new THREE.Vector3(x - center.x, z, -y - center.z).applyMatrix4(inv)
        left = Math.min(left, v.x)
        right = Math.max(right, v.x)
        bottom = Math.min(bottom, v.y)
        top = Math.max(top, v.y)
      }
    }
  }
  const aspect = camera.userData.aspect || 1
  let width = (right - left) * 1.06
  let height = (top - bottom) * 1.06
  if (width / height > aspect) height = width / aspect
  else width = height * aspect
  const cx = (left + right) / 2
  const cy = (bottom + top) / 2
  camera.left = cx - width / 2
  camera.right = cx + width / 2
  camera.bottom = cy - height / 2
  camera.top = cy + height / 2
  camera.updateProjectionMatrix()
}

function render() {
  if (renderer) renderer.render(scene, camera)
}

function showPool(result) {
  disposePool()
  pool = result
  const { min, max } = pool.bounds
  center = new THREE.Vector3((min[0] + max[0]) / 2, 0, -(min[1] + max[1]) / 2)
  poolGroup = new THREE.Group()
  poolGroup.add(new THREE.Mesh(toGeometry(pool.base), material))
  if (pool.water?.indices?.length) {
    waterMesh = new THREE.Mesh(toGeometry(pool.water), waterMaterial)
    waterMesh.renderOrder = 2
    poolGroup.add(waterMesh)
  }
  featureLines = buildFeatureLines(pool.featureLines)
  featureLines.visible = props.showFeatureLines
  poolGroup.add(featureLines)
  scene.add(poolGroup)
  placeCamera()
  updateShell(true)
  fitCamera()
  render()
}

function rebuild() {
  if (!worker) return
  const id = ++requestId
  emit('building', true)
  worker.postMessage({ id, data: JSON.parse(JSON.stringify(props.mapInfo)), options: { ...props.options } })
}

function onWorkerMessage(event) {
  const { id, pool: result, error } = event.data
  if (id !== requestId) return
  emit('building', false)
  if (error) {
    disposePool()
    pool = null
    render()
    emit('error', error)
    return
  }
  showPool(result)
  emit('ready', result.report)
}

function resize() {
  const wrap = wrapRef.value
  if (!wrap || !renderer) return
  const width = wrap.clientWidth
  const height = wrap.clientHeight
  if (!width || !height) return
  renderer.setSize(width, height, false)
  camera.userData.aspect = width / height
  fitCamera()
  render()
}

function resetView() {
  if (!pool) return
  placeCamera()
  updateShell(true)
  fitCamera()
  render()
}

defineExpose({ resetView })

onMounted(() => {
  renderer = new THREE.WebGLRenderer({ canvas: canvasRef.value, antialias: true, alpha: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
  renderer.setClearAlpha(0)
  renderer.outputColorSpace = THREE.SRGBColorSpace

  scene = new THREE.Scene()
  // Lambert 的漫反射带 1/π，按 π 放大后朝上的池底约等于 demo.py 给定的原色
  scene.add(new THREE.HemisphereLight(0xffffff, 0xcfe3f2, Math.PI * 0.75))
  const sun = new THREE.DirectionalLight(0xffffff, Math.PI * 0.3)
  sun.position.set(-0.4, 1.0, 1.2)
  scene.add(sun)

  camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 100)
  camera.userData.aspect = 1

  controls = new OrbitControls(camera, canvasRef.value)
  controls.enabled = props.interactive
  controls.enablePan = false
  controls.minPolarAngle = THREE.MathUtils.degToRad(12)
  controls.maxPolarAngle = THREE.MathUtils.degToRad(82)
  controls.minZoom = 0.6
  controls.maxZoom = 4
  controls.addEventListener('change', () => {
    updateShell()
    render()
  })

  worker = new Worker(new URL('../map/demoPyPool.worker.js', import.meta.url), { type: 'module' })
  worker.onmessage = onWorkerMessage
  worker.onerror = (event) => {
    emit('building', false)
    emit('error', event.message || 'Worker 运行失败')
  }

  resizeObserver = new ResizeObserver(resize)
  resizeObserver.observe(wrapRef.value)
  resize()
  rebuild()
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  worker?.terminate()
  worker = null
  controls?.dispose()
  disposePool()
  material.dispose()
  waterMaterial.dispose()
  lineMaterial.dispose()
  renderer?.dispose()
  renderer = null
})

watch(
  () => [props.mapInfo, props.options],
  () => rebuild(),
  { deep: true },
)

watch(
  () => props.dynamicCutaway,
  () => {
    updateShell(true)
    render()
  },
)

watch(
  () => props.showFeatureLines,
  (visible) => {
    if (featureLines) featureLines.visible = visible
    render()
  },
)

watch(
  () => props.interactive,
  (enabled) => {
    if (controls) controls.enabled = enabled
  },
)
</script>

<template>
  <div ref="wrapRef" class="demo-py-pool">
    <canvas ref="canvasRef" class="demo-py-pool__canvas" />
  </div>
</template>

<style scoped>
.demo-py-pool {
  width: 100%;
  height: 100%;
}

.demo-py-pool__canvas {
  display: block;
  width: 100%;
  height: 100%;
  touch-action: none;
  filter: drop-shadow(10px 12px 16px rgba(31, 55, 72, 0.16));
}
</style>
