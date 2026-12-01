<script setup>
import { onMounted, onBeforeUnmount, ref } from 'vue'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'

const canvasRef = ref(null)
const tooltip = ref({ visible: false, text: '', x: 0, y: 0 })

let renderer, scene, camera, controls, animationId
let raycaster, mouse, blocks = []

// 地图数据：模拟各区域（name, row, col, height, type）
const mapData = [
  // 核心商业区（高楼）
  { name: '中央商务区', r: 4, c: 4, h: 6.0, type: 'cbd' },
  { name: '金融中心', r: 4, c: 5, h: 5.5, type: 'cbd' },
  { name: '国贸大厦', r: 5, c: 4, h: 5.0, type: 'cbd' },
  { name: '商业广场', r: 5, c: 5, h: 4.5, type: 'cbd' },
  { name: '写字楼A', r: 3, c: 4, h: 4.0, type: 'cbd' },
  { name: '写字楼B', r: 4, c: 3, h: 3.8, type: 'cbd' },

  // 住宅区（中等高度）
  { name: '东城住宅区', r: 6, c: 6, h: 2.5, type: 'residential' },
  { name: '南城小区', r: 7, c: 4, h: 2.2, type: 'residential' },
  { name: '西城花园', r: 4, c: 7, h: 2.8, type: 'residential' },
  { name: '北城社区', r: 2, c: 5, h: 2.0, type: 'residential' },
  { name: '阳光住宅', r: 6, c: 2, h: 2.4, type: 'residential' },
  { name: '翠湖小区', r: 2, c: 3, h: 1.9, type: 'residential' },
  { name: '幸福里', r: 3, c: 7, h: 2.6, type: 'residential' },
  { name: '滨河苑', r: 7, c: 6, h: 2.1, type: 'residential' },

  // 工业区（矮）
  { name: '工业园A', r: 1, c: 1, h: 1.2, type: 'industrial' },
  { name: '物流中心', r: 1, c: 2, h: 1.0, type: 'industrial' },
  { name: '制造基地', r: 2, c: 1, h: 1.3, type: 'industrial' },
  { name: '仓储区', r: 8, c: 1, h: 0.8, type: 'industrial' },
  { name: '工业园B', r: 8, c: 2, h: 1.1, type: 'industrial' },

  // 公园/绿地（很矮）
  { name: '中央公园', r: 3, c: 5, h: 0.3, type: 'park' },
  { name: '滨河公园', r: 6, c: 4, h: 0.2, type: 'park' },
  { name: '森林公园', r: 1, c: 7, h: 0.4, type: 'park' },
  { name: '街心花园', r: 7, c: 2, h: 0.3, type: 'park' },

  // 政府/文化（中高）
  { name: '市政府', r: 3, c: 3, h: 3.2, type: 'government' },
  { name: '博物馆', r: 2, c: 6, h: 2.8, type: 'government' },
  { name: '大学城', r: 7, c: 7, h: 2.5, type: 'government' },
  { name: '医院', r: 5, c: 2, h: 2.6, type: 'government' },
  { name: '图书馆', r: 5, c: 7, h: 2.2, type: 'government' },
]

const typeColors = {
  cbd:         { base: 0x1a6cf5, top: 0x4d9fff, emissive: 0x0a3a8c },
  residential: { base: 0x27ae60, top: 0x52d68a, emissive: 0x0d5c2e },
  industrial:  { base: 0xe67e22, top: 0xf5a623, emissive: 0x7a3c00 },
  park:        { base: 0x2ecc71, top: 0x7ddb9e, emissive: 0x0e5930 },
  government:  { base: 0x9b59b6, top: 0xc980e8, emissive: 0x4a1a6e },
}

const typeLabels = {
  cbd: '商业/CBD',
  residential: '住宅区',
  industrial: '工业区',
  park: '公园绿地',
  government: '政府/文化',
}

function init() {
  const canvas = canvasRef.value
  const w = canvas.clientWidth
  const h = canvas.clientHeight

  // 渲染器
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true })
  renderer.setPixelRatio(window.devicePixelRatio)
  renderer.setSize(w, h)
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = THREE.PCFSoftShadowMap
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.2

  // 场景
  scene = new THREE.Scene()
  scene.background = new THREE.Color(0x0a0e1a)
  scene.fog = new THREE.FogExp2(0x0a0e1a, 0.025)

  // 相机
  camera = new THREE.PerspectiveCamera(50, w / h, 0.1, 200)
  camera.position.set(18, 18, 18)
  camera.lookAt(5, 0, 5)

  // 控制器
  controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.dampingFactor = 0.06
  controls.minDistance = 5
  controls.maxDistance = 50
  controls.maxPolarAngle = Math.PI / 2.1
  controls.target.set(5, 0, 5)

  // 光照
  const ambientLight = new THREE.AmbientLight(0x223366, 1.5)
  scene.add(ambientLight)

  const dirLight = new THREE.DirectionalLight(0xffffff, 3)
  dirLight.position.set(15, 25, 10)
  dirLight.castShadow = true
  dirLight.shadow.mapSize.set(2048, 2048)
  dirLight.shadow.camera.near = 0.5
  dirLight.shadow.camera.far = 100
  dirLight.shadow.camera.left = -20
  dirLight.shadow.camera.right = 20
  dirLight.shadow.camera.top = 20
  dirLight.shadow.camera.bottom = -20
  scene.add(dirLight)

  const fillLight = new THREE.DirectionalLight(0x4466ff, 1.0)
  fillLight.position.set(-10, 8, -5)
  scene.add(fillLight)

  // 地面网格
  buildGround()

  // 构建建筑块
  buildBlocks()

  // 道路网格线
  buildRoads()

  // 围墙
  buildWalls()

  // Raycaster 用于 hover 交互
  raycaster = new THREE.Raycaster()
  mouse = new THREE.Vector2()

  window.addEventListener('resize', onResize)
  renderer.domElement.addEventListener('mousemove', onMouseMove)
}

function buildGround() {
  const size = 12
  const geo = new THREE.PlaneGeometry(size, size)
  const mat = new THREE.MeshStandardMaterial({
    color: 0x0d1426,
    roughness: 0.9,
    metalness: 0.1,
  })
  const ground = new THREE.Mesh(geo, mat)
  ground.rotation.x = -Math.PI / 2
  ground.position.set(5, -0.01, 5)
  ground.receiveShadow = true
  scene.add(ground)

  // 网格辅助线
  const gridHelper = new THREE.GridHelper(12, 10, 0x1a2a4a, 0x1a2a4a)
  gridHelper.position.set(5, 0, 5)
  scene.add(gridHelper)
}

function buildRoads() {
  const roadMat = new THREE.MeshStandardMaterial({
    color: 0x161e30,
    roughness: 0.8,
  })
  // 横向道路
  for (let i = 0; i <= 10; i++) {
    const geo = new THREE.PlaneGeometry(12, 0.15)
    const road = new THREE.Mesh(geo, roadMat)
    road.rotation.x = -Math.PI / 2
    road.position.set(5, 0.001, i * 1.2 - 0.6)
    scene.add(road)
  }
  // 纵向道路
  for (let i = 0; i <= 10; i++) {
    const geo = new THREE.PlaneGeometry(0.15, 12)
    const road = new THREE.Mesh(geo, roadMat)
    road.rotation.x = -Math.PI / 2
    road.position.set(i * 1.2 - 0.6, 0.001, 5)
    scene.add(road)
  }
}

function buildBlocks() {
  const cellSize = 0.9

  mapData.forEach(item => {
    const colors = typeColors[item.type]
    const h = Math.max(item.h, 0.1)

    // 建筑主体
    const geo = new THREE.BoxGeometry(cellSize, h, cellSize)

    // 侧面颜色稍深
    const materials = [
      new THREE.MeshStandardMaterial({ color: colors.base, roughness: 0.4, metalness: 0.3, emissive: colors.emissive, emissiveIntensity: 0.2 }),
      new THREE.MeshStandardMaterial({ color: colors.base, roughness: 0.4, metalness: 0.3, emissive: colors.emissive, emissiveIntensity: 0.2 }),
      new THREE.MeshStandardMaterial({ color: colors.top,  roughness: 0.3, metalness: 0.5, emissive: colors.emissive, emissiveIntensity: 0.4 }),
      new THREE.MeshStandardMaterial({ color: colors.base, roughness: 0.4, metalness: 0.3 }),
      new THREE.MeshStandardMaterial({ color: colors.base, roughness: 0.4, metalness: 0.3, emissive: colors.emissive, emissiveIntensity: 0.2 }),
      new THREE.MeshStandardMaterial({ color: colors.base, roughness: 0.4, metalness: 0.3, emissive: colors.emissive, emissiveIntensity: 0.2 }),
    ]

    const mesh = new THREE.Mesh(geo, materials)
    mesh.position.set(item.c * 1.2 - 0.6, h / 2, item.r * 1.2 - 0.6)
    mesh.castShadow = true
    mesh.receiveShadow = true
    mesh.userData = { name: item.name, type: typeLabels[item.type], height: item.h }

    scene.add(mesh)
    blocks.push(mesh)

    // 高楼顶部发光点
    if (item.h >= 3.0) {
      const lightGeo = new THREE.SphereGeometry(0.06, 8, 8)
      const lightMat = new THREE.MeshBasicMaterial({ color: 0xff4444 })
      const light = new THREE.Mesh(lightGeo, lightMat)
      light.position.set(item.c * 1.2 - 0.6, h + 0.08, item.r * 1.2 - 0.6)
      scene.add(light)
    }
  })
}

function buildWalls() {
  // 最高建筑为 6.0，围墙高度超过所有建筑
  const wallH   = 8.0
  const thick   = 0.5
  // 地面范围 x ∈ [-1, 11]  z ∈ [-1, 11]，中心 (5, y, 5)
  const gMin = -1
  const gMax = 11
  const span = gMax - gMin  // 12

  // 外墙主体材质（深色）
  const outerMat = new THREE.MeshStandardMaterial({
    color: 0x0b1422,
    roughness: 0.65,
    metalness: 0.35,
    emissive: 0x060d1a,
    emissiveIntensity: 0.2,
  })
  // 内壁材质（带蓝色微光）
  const innerMat = new THREE.MeshStandardMaterial({
    color: 0x12244a,
    roughness: 0.45,
    metalness: 0.3,
    emissive: 0x0a2060,
    emissiveIntensity: 0.55,
  })
  // 顶部发光条材质
  const capMat = new THREE.MeshStandardMaterial({
    color: 0x2255bb,
    roughness: 0.15,
    metalness: 0.9,
    emissive: 0x1a44ee,
    emissiveIntensity: 1.8,
  })
  // 腰部细节条材质
  const stripMat = new THREE.MeshStandardMaterial({
    color: 0x1a3366,
    roughness: 0.3,
    metalness: 0.6,
    emissive: 0x0e2255,
    emissiveIntensity: 0.8,
  })

  /**
   * BoxGeometry 六个面顺序：
   * 0: +X(右)  1: -X(左)  2: +Y(顶)  3: -Y(底)  4: +Z(前)  5: -Z(后)
   *
   * 内壁方向：
   *   北墙(z=gMin侧) → 内面朝 +Z → index 4
   *   南墙(z=gMax侧) → 内面朝 -Z → index 5
   *   西墙(x=gMin侧) → 内面朝 +X → index 0
   *   东墙(x=gMax侧) → 内面朝 -X → index 1
   */
  const wallDefs = [
    { pos: [5,           wallH / 2, gMin - thick / 2], size: [span + thick * 2, wallH, thick], inner: 4 }, // 北
    { pos: [5,           wallH / 2, gMax + thick / 2], size: [span + thick * 2, wallH, thick], inner: 5 }, // 南
    { pos: [gMin - thick / 2, wallH / 2, 5           ], size: [thick, wallH, span            ], inner: 0 }, // 西
    { pos: [gMax + thick / 2, wallH / 2, 5           ], size: [thick, wallH, span            ], inner: 1 }, // 东
  ]

  wallDefs.forEach(({ pos, size, inner }) => {
    const geo  = new THREE.BoxGeometry(size[0], size[1], size[2])
    const mats = Array.from({ length: 6 }, (_, i) => {
      if (i === 2)     return capMat   // 顶面
      if (i === inner) return innerMat // 内壁
      return outerMat
    })
    const wall = new THREE.Mesh(geo, mats)
    wall.position.set(...pos)
    wall.castShadow  = true
    wall.receiveShadow = true
    scene.add(wall)

    // 顶部发光压顶条
    const topGeo = new THREE.BoxGeometry(size[0] + 0.05, 0.14, size[2] + 0.05)
    const topCap = new THREE.Mesh(topGeo, capMat)
    topCap.position.set(pos[0], wallH + 0.07, pos[2])
    scene.add(topCap)

    // 腰部装饰线（高度 1/3 处 和 2/3 处各一条）
    ;[wallH * 0.33, wallH * 0.66].forEach(yOff => {
      const sGeo  = new THREE.BoxGeometry(size[0] + 0.02, 0.08, size[2] + 0.02)
      const strip = new THREE.Mesh(sGeo, stripMat)
      strip.position.set(pos[0], yOff, pos[2])
      scene.add(strip)
    })
  })

  // 四角立柱（比围墙略高，顶部有发光球）
  const pillarW  = thick * 1.7
  const pillarH  = wallH + 0.5
  const corners  = [
    [gMin - thick / 2, gMin - thick / 2],
    [gMax + thick / 2, gMin - thick / 2],
    [gMin - thick / 2, gMax + thick / 2],
    [gMax + thick / 2, gMax + thick / 2],
  ]

  const pillarMat = new THREE.MeshStandardMaterial({
    color: 0x111d33,
    roughness: 0.4,
    metalness: 0.55,
    emissive: 0x0a1530,
    emissiveIntensity: 0.4,
  })
  const pillarCapMat = new THREE.MeshStandardMaterial({
    color: 0x3377ff,
    roughness: 0.1,
    metalness: 1.0,
    emissive: 0x2266ff,
    emissiveIntensity: 2.5,
  })

  corners.forEach(([px, pz]) => {
    // 柱体
    const pGeo   = new THREE.BoxGeometry(pillarW, pillarH, pillarW)
    const pillar = new THREE.Mesh(pGeo, pillarMat)
    pillar.position.set(px, pillarH / 2, pz)
    pillar.castShadow = true
    scene.add(pillar)

    // 柱顶发光球
    const bGeo = new THREE.SphereGeometry(0.18, 12, 12)
    const ball = new THREE.Mesh(bGeo, pillarCapMat)
    ball.position.set(px, pillarH + 0.18, pz)
    scene.add(ball)

    // 柱顶压台
    const cGeo = new THREE.BoxGeometry(pillarW + 0.18, 0.18, pillarW + 0.18)
    const cMesh = new THREE.Mesh(cGeo, capMat)
    cMesh.position.set(px, pillarH + 0.09, pz)
    scene.add(cMesh)
  })
}

function onMouseMove(e) {
  const rect = renderer.domElement.getBoundingClientRect()
  mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1
  mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1

  raycaster.setFromCamera(mouse, camera)
  const hits = raycaster.intersectObjects(blocks)

  if (hits.length > 0) {
    const data = hits[0].object.userData
    tooltip.value = {
      visible: true,
      text: `${data.name}\n类型：${data.type}\n楼层高度：${(data.height * 20).toFixed(0)}F`,
      x: e.clientX - rect.left + 12,
      y: e.clientY - rect.top - 10,
    }
    document.body.style.cursor = 'pointer'
  } else {
    tooltip.value.visible = false
    document.body.style.cursor = 'default'
  }
}

function onResize() {
  const canvas = canvasRef.value
  if (!canvas) return
  const w = canvas.clientWidth
  const h = canvas.clientHeight
  camera.aspect = w / h
  camera.updateProjectionMatrix()
  renderer.setSize(w, h)
}

function animate() {
  animationId = requestAnimationFrame(animate)
  controls.update()
  renderer.render(scene, camera)
}

onMounted(() => {
  init()
  animate()
})

onBeforeUnmount(() => {
  cancelAnimationFrame(animationId)
  window.removeEventListener('resize', onResize)
  renderer.domElement.removeEventListener('mousemove', onMouseMove)
  renderer.dispose()
  document.body.style.cursor = 'default'
})
</script>

<template>
  <div class="map-wrapper">
    <!-- 标题栏 -->
    <div class="map-header">
      <div class="header-left">
        <span class="header-icon">🗺</span>
        <div>
          <h1>城市 3D 地图</h1>
          <p>Three.js Demo · 鼠标拖拽旋转 · 滚轮缩放</p>
        </div>
      </div>
      <div class="header-right">
        <span class="badge">Vue 3</span>
        <span class="badge">Three.js r184</span>
      </div>
    </div>

    <!-- 画布 -->
    <canvas ref="canvasRef" class="three-canvas" />

    <!-- Tooltip -->
    <div
      v-if="tooltip.visible"
      class="tooltip"
      :style="{ left: tooltip.x + 'px', top: tooltip.y + 'px' }"
    >
      <template v-for="(line, i) in tooltip.text.split('\n')" :key="i">
        <span :class="i === 0 ? 'tt-title' : 'tt-row'">{{ line }}</span>
      </template>
    </div>

    <!-- 图例 -->
    <div class="legend">
      <div class="legend-title">图 例</div>
      <div v-for="(label, key) in { cbd: '商业/CBD', residential: '住宅区', industrial: '工业区', park: '公园绿地', government: '政府/文化' }" :key="key" class="legend-item">
        <span class="legend-dot" :class="key" />
        <span>{{ label }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.map-wrapper {
  position: relative;
  width: 100%;
  height: 100vh;
  background: #0a0e1a;
  overflow: hidden;
  font-family: 'PingFang SC', 'Microsoft YaHei', sans-serif;
}

.three-canvas {
  display: block;
  width: 100%;
  height: 100%;
}

/* 标题栏 */
.map-header {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 24px;
  background: linear-gradient(180deg, rgba(10,14,26,0.95) 0%, transparent 100%);
  z-index: 10;
  pointer-events: none;
}
.header-left {
  display: flex;
  align-items: center;
  gap: 12px;
}
.header-icon {
  font-size: 28px;
}
.map-header h1 {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  color: #e0eaff;
  letter-spacing: 2px;
}
.map-header p {
  margin: 2px 0 0;
  font-size: 12px;
  color: #6b80aa;
}
.header-right {
  display: flex;
  gap: 8px;
}
.badge {
  padding: 3px 10px;
  border-radius: 20px;
  background: rgba(77, 159, 255, 0.15);
  border: 1px solid rgba(77, 159, 255, 0.35);
  color: #4d9fff;
  font-size: 11px;
  font-weight: 600;
}

/* Tooltip */
.tooltip {
  position: absolute;
  pointer-events: none;
  background: rgba(10, 14, 30, 0.88);
  border: 1px solid rgba(77, 159, 255, 0.4);
  border-radius: 8px;
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  backdrop-filter: blur(6px);
  z-index: 20;
  min-width: 140px;
}
.tt-title {
  font-size: 14px;
  font-weight: 700;
  color: #e0eaff;
}
.tt-row {
  font-size: 12px;
  color: #8ca8d8;
}

/* 图例 */
.legend {
  position: absolute;
  bottom: 28px;
  right: 24px;
  background: rgba(10, 14, 30, 0.85);
  border: 1px solid rgba(255,255,255,0.08);
  border-radius: 10px;
  padding: 14px 18px;
  z-index: 10;
  backdrop-filter: blur(6px);
}
.legend-title {
  font-size: 11px;
  font-weight: 700;
  color: #6b80aa;
  letter-spacing: 3px;
  margin-bottom: 10px;
}
.legend-item {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 7px;
  font-size: 12px;
  color: #c0ceea;
}
.legend-item:last-child { margin-bottom: 0; }
.legend-dot {
  width: 12px;
  height: 12px;
  border-radius: 3px;
  flex-shrink: 0;
}
.legend-dot.cbd         { background: #1a6cf5; }
.legend-dot.residential { background: #27ae60; }
.legend-dot.industrial  { background: #e67e22; }
.legend-dot.park        { background: #2ecc71; }
.legend-dot.government  { background: #9b59b6; }
</style>
