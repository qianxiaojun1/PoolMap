<script setup>
import { computed, reactive, ref } from 'vue'
import DemoPyPool3D from './DemoPyPool3D.vue'
import { DEMO_POOL_DEFAULTS } from '../map/demoPyPool.js'

import poolRaw from '../../pool.json?raw'
import exampleShapeRaw from '../../example-shape.json?raw'
import diamondEndRaw from '../../mapdata/一端钻石.json?raw'
import platformRaw from '../../mapdata/高低台.json?raw'
import mockLShapeRaw from '../../map_mock_lshape.json?raw'

const MOCKS = [
  { key: 'pool', label: 'pool.json', raw: poolRaw },
  { key: 'example-shape', label: 'example-shape', raw: exampleShapeRaw },
  { key: 'diamond-end', label: '一端钻石', raw: diamondEndRaw },
  { key: 'platform', label: '高低台', raw: platformRaw },
  { key: 'lshape', label: 'L 形池', raw: mockLShapeRaw },
]

const SHAPE_FALLBACKS = [
  { value: 'union', label: '分区并集' },
  { value: 'hull', label: '分区凸包' },
  { value: 'off', label: '不合成（同 demo.py 报错）' },
]

const SHAPE_SOURCE_LABEL = { json: 'JSON shape', union: '合成·分区并集', hull: '合成·分区凸包' }

const MODE_LABEL = {
  'flat-deep': '平底池',
  'split-level-flat': '双平台 + 垂直台阶',
  zoned: '浅区 / 斜坡 / 深区 连续池底',
}

const RESOLUTIONS = [0.05, 0.08, 0.1]

const selectedKey = ref('pool')
const uploadedMap = ref(null)
const uploadedName = ref('')

const mapInfo = computed(() => {
  if (selectedKey.value === 'upload' && uploadedMap.value) return uploadedMap.value
  const mock = MOCKS.find((m) => m.key === selectedKey.value) ?? MOCKS[0]
  return JSON.parse(mock.raw)
})

const options = reactive({
  meshResolution: DEMO_POOL_DEFAULTS.meshResolution,
  deepDepth: DEMO_POOL_DEFAULTS.deepDepth,
  useJsonAngle: DEMO_POOL_DEFAULTS.useJsonAngle,
  wallHeight: DEMO_POOL_DEFAULTS.wallHeight,
  wallFraction: DEMO_POOL_DEFAULTS.wallFraction,
  wallFollowsFloor: DEMO_POOL_DEFAULTS.wallFollowsFloor,
  lengthWeightedCutaway: DEMO_POOL_DEFAULTS.lengthWeightedCutaway,
  shapeFallback: DEMO_POOL_DEFAULTS.shapeFallback,
  shapeFallbackMargin: DEMO_POOL_DEFAULTS.shapeFallbackMargin,
})
const dynamicCutaway = ref(true)
const showFeatureLines = ref(true)
/** true = 地图缩成小窗，参数区放大 */
const compactStage = ref(false)

const report = ref(null)
const error = ref('')
const building = ref(false)
const mapRef = ref(null)

const selectMock = (key) => {
  selectedKey.value = key
  error.value = ''
}

const onFileChange = (event) => {
  const file = event.target.files?.[0]
  event.target.value = ''
  if (!file) return
  if (!/\.json$/i.test(file.name) && file.type && !file.type.includes('json')) {
    error.value = '请上传 .json 文件'
    return
  }
  const reader = new FileReader()
  reader.onload = () => {
    try {
      uploadedMap.value = JSON.parse(String(reader.result ?? ''))
      uploadedName.value = file.name
      selectedKey.value = 'upload'
      error.value = ''
      report.value = null
    } catch (err) {
      error.value = err?.message || 'JSON 解析失败'
    }
  }
  reader.onerror = () => {
    error.value = '读取文件失败'
  }
  reader.readAsText(file)
}

const onReady = (r) => {
  report.value = r
  error.value = ''
}
const onError = (message) => {
  report.value = null
  error.value = message
}

const fmt = (v, digits = 2) => (typeof v === 'number' ? v.toFixed(digits) : '—')
</script>

<template>
  <div class="demo">
    <label class="upload-btn">
      上传 JSON
      <input type="file" accept=".json,application/json" hidden @change="onFileChange" />
    </label>

    <div class="demo__stage" :class="{ 'demo__stage--compact': compactStage }">
      <div class="demo__map">
        <DemoPyPool3D
          ref="mapRef"
          :map-info="mapInfo"
          :options="options"
          :dynamic-cutaway="dynamicCutaway"
          :show-feature-lines="showFeatureLines"
          @ready="onReady"
          @error="onError"
          @building="building = $event"
        />
        <div v-if="building" class="demo__badge">建模中…</div>
        <div v-if="error && !building" class="demo__error">{{ error }}</div>
      </div>
    </div>

    <div class="panel" :class="{ 'panel--expanded': compactStage }">
      <p class="panel__hint">release 方案：整张池底三角网 + 区域约束 + 全局双调和平滑求解高度场，近侧池壁剖切</p>

      <div class="panel__row">
        <button
          v-for="mock in MOCKS"
          :key="mock.key"
          class="chip"
          :class="{ 'chip--active': selectedKey === mock.key }"
          type="button"
          @click="selectMock(mock.key)"
        >
          {{ mock.label }}
        </button>
        <button
          v-if="uploadedMap"
          class="chip"
          :class="{ 'chip--active': selectedKey === 'upload' }"
          type="button"
          @click="selectMock('upload')"
        >
          {{ uploadedName || '已上传' }}
        </button>
      </div>

      <div class="panel__row panel__row--controls">
        <label class="field">
          网格精度
          <select v-model.number="options.meshResolution">
            <option v-for="r in RESOLUTIONS" :key="r" :value="r">{{ r }} m</option>
          </select>
        </label>
        <label class="field">
          深区落差 {{ options.deepDepth.toFixed(2) }} m
          <input v-model.number="options.deepDepth" type="range" min="0.2" max="2" step="0.05" :disabled="options.useJsonAngle" />
        </label>
        <label class="field">
          池壁高度 {{ options.wallHeight.toFixed(2) }} m
          <input v-model.number="options.wallHeight" type="range" min="0.3" max="2" step="0.05" />
        </label>
        <label class="field">
          保留池壁比例 {{ options.wallFraction.toFixed(2) }}
          <input v-model.number="options.wallFraction" type="range" min="0.1" max="0.95" step="0.01" />
        </label>
      </div>

      <div class="panel__row panel__row--controls">
        <label class="toggle"><input v-model="options.useJsonAngle" type="checkbox" />按 JSON 坡度推算深度</label>
        <label class="toggle"><input v-model="dynamicCutaway" type="checkbox" />旋转时动态剖切</label>
        <label class="toggle"><input v-model="showFeatureLines" type="checkbox" />区域分界线</label>
        <label class="toggle"><input v-model="compactStage" type="checkbox" />紧凑地图</label>
        <button class="chip" type="button" @click="mapRef?.resetView()">重置视角</button>
      </div>

      <div class="panel__row panel__row--controls">
        <span class="panel__label">相对 demo.py 的修正：</span>
        <label class="toggle"><input v-model="options.wallFollowsFloor" type="checkbox" />池壁贴合池底</label>
        <label class="toggle"><input v-model="options.lengthWeightedCutaway" type="checkbox" />按池壁长度剖切</label>
      </div>

      <div class="panel__row panel__row--controls">
        <span class="panel__label">分区池缺 shape 时外轮廓：</span>
        <label class="field">
          策略
          <select v-model="options.shapeFallback">
            <option v-for="s in SHAPE_FALLBACKS" :key="s.value" :value="s.value">{{ s.label }}</option>
          </select>
        </label>
        <label class="field">
          外扩 {{ options.shapeFallbackMargin.toFixed(2) }} m
          <input
            v-model.number="options.shapeFallbackMargin"
            type="range"
            min="0"
            max="1.5"
            step="0.05"
            :disabled="options.shapeFallback === 'off'"
          />
        </label>
      </div>

      <div v-if="report" class="panel__info">
        <span>{{ MODE_LABEL[report.mode] ?? report.mode }} · type {{ report.inputType ?? '—' }}</span>
        <span v-if="report.shapeSource">外轮廓 {{ SHAPE_SOURCE_LABEL[report.shapeSource] ?? report.shapeSource }}</span>
        <span>深区落差 {{ fmt(report.deepDrop, 3) }} m</span>
        <span>顶点 {{ report.vertices }} / 三角形 {{ report.triangles }}</span>
        <span>覆盖率 {{ fmt(report.coverage, 3) }}</span>
        <span>建模 {{ report.buildMs }} ms</span>
        <span v-if="report.solver?.unknownVertices !== undefined">
          求解 {{ report.solver.unknownVertices }} 未知点 · {{ report.solver.iterations }} 次迭代
        </span>
      </div>
      <div v-for="slope in report?.slopes ?? []" :key="slope.index" class="panel__slope">
        斜坡 {{ slope.index }}：跨度 {{ fmt(slope.run) }} m，JSON {{ fmt(slope.inputAngle, 1) }}° → 实际 {{ fmt(slope.renderedAngle) }}°（网格均值 {{ fmt(slope.meshMean) }}°）
      </div>
      <ul v-if="report?.warnings?.length" class="panel__warnings">
        <li v-for="(w, i) in report.warnings" :key="i">{{ w }}</li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.demo {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: linear-gradient(136deg, #acd0ff 7%, #e5e9f1 43%, #ddecff 100%);
  font-family: 'PingFang SC', 'Helvetica Neue', sans-serif;
}

.upload-btn {
  position: absolute;
  top: 14px;
  right: 16px;
  z-index: 12;
  padding: 8px 14px;
  border-radius: 14px;
  border: 1px solid #253746;
  background: #253746;
  color: #fff;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 4px 16px rgba(31, 55, 72, 0.18);
}

.demo__stage {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 8px 12px 0;
}
.demo__stage--compact {
  flex: 0 0 280px;
  padding: 0;
}

.demo__map {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 260px;
}
.demo__stage--compact .demo__map {
  width: 342px;
  height: 260px;
  min-height: 0;
}

.demo__badge,
.demo__error {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  padding: 6px 12px;
  border-radius: 12px;
  font-size: 12px;
  pointer-events: none;
}
.demo__badge {
  background: rgba(255, 255, 255, 0.8);
  color: #1a78b8;
}
.demo__error {
  max-width: 90%;
  background: rgba(255, 237, 213, 0.92);
  color: #c2410c;
  text-align: center;
}

.panel {
  flex: 0 1 auto;
  max-height: min(30vh, 260px);
  min-height: 0;
  overflow-y: auto;
  background: linear-gradient(180deg, #ffffff 0%, #cbdef7 100%);
  border-radius: 19px 19px 0 0;
  box-shadow: 0 4px 60px rgba(0, 0, 0, 0.18);
  padding: 10px 14px 56px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.panel--expanded {
  flex: 1 1 auto;
  max-height: none;
}

.panel__hint {
  margin: 0;
  font-size: 12px;
  color: #4a6580;
}

.panel__row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.panel__row--controls {
  gap: 8px 16px;
  align-items: center;
}

.chip {
  padding: 6px 12px;
  border-radius: 13px;
  border: 1px solid #acc4e1;
  background: #ebeff7;
  color: #253746;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.chip--active {
  background: #253746;
  border-color: #253746;
  color: #ffffff;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: #253746;
}

.toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #253746;
}

.panel__label {
  font-size: 12px;
  color: #4a6580;
}

.panel__info {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  font-size: 12px;
  color: #4a6580;
}

.panel__slope {
  font-size: 12px;
  color: #4a6580;
}

.panel__warnings {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  color: #c2410c;
}
</style>
