<script setup>
import { computed, reactive, ref } from 'vue'
import DemoPyPool3D from './components/DemoPyPool3D.vue'
import { DEMO_POOL_DEFAULTS } from './map/demoPyPool.js'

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

const mapInfo = ref(null)
const fileName = ref('')
const parseError = ref('')
const dragging = ref(false)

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
  outerSmooth: DEMO_POOL_DEFAULTS.outerSmooth,
  outerSmoothCornerDeg: DEMO_POOL_DEFAULTS.outerSmoothCornerDeg,
  outerSmoothPasses: DEMO_POOL_DEFAULTS.outerSmoothPasses,
  outerSmoothAlpha: DEMO_POOL_DEFAULTS.outerSmoothAlpha,
  outerSmoothChaikin: DEMO_POOL_DEFAULTS.outerSmoothChaikin,
  showWater: DEMO_POOL_DEFAULTS.showWater,
  wallInnerColor: DEMO_POOL_DEFAULTS.wallInnerColor,
})
const dynamicCutaway = ref(true)
const showFeatureLines = ref(true)

const report = ref(null)
const buildError = ref('')
const building = ref(false)
const mapRef = ref(null)

const hasMap = computed(() => !!mapInfo.value)

function applyJsonText(text, name) {
  try {
    const data = JSON.parse(text)
    mapInfo.value = data
    fileName.value = name || '未命名.json'
    parseError.value = ''
    report.value = null
    buildError.value = ''
  } catch (err) {
    parseError.value = err?.message || 'JSON 解析失败'
    mapInfo.value = null
    fileName.value = name || ''
    report.value = null
  }
}

function readFile(file) {
  if (!file) return
  if (!/\.json$/i.test(file.name) && file.type && !file.type.includes('json')) {
    parseError.value = '请上传 .json 文件'
    return
  }
  const reader = new FileReader()
  reader.onload = () => applyJsonText(String(reader.result ?? ''), file.name)
  reader.onerror = () => {
    parseError.value = '读取文件失败'
  }
  reader.readAsText(file)
}

function onFileChange(event) {
  const file = event.target.files?.[0]
  readFile(file)
  event.target.value = ''
}

function onDrop(event) {
  dragging.value = false
  const file = event.dataTransfer?.files?.[0]
  readFile(file)
}

function clearMap() {
  mapInfo.value = null
  fileName.value = ''
  parseError.value = ''
  report.value = null
  buildError.value = ''
}

const onReady = (r) => {
  report.value = r
  buildError.value = ''
}
const onError = (message) => {
  report.value = null
  buildError.value = message
}

const fmt = (v, digits = 2) => (typeof v === 'number' ? v.toFixed(digits) : '—')
</script>

<template>
  <div class="page">
    <header class="top">
      <div class="top__brand">
        <h1>泳池地图 · release 方案</h1>
        <p>上传泳池地图 JSON，局域网内可直接打开本页查看 3D 模型</p>
      </div>
      <div class="top__actions">
        <label class="btn btn--primary">
          上传 JSON
          <input type="file" accept=".json,application/json" hidden @change="onFileChange" />
        </label>
        <button v-if="hasMap" class="btn" type="button" @click="clearMap">清除</button>
        <a class="btn btn--ghost" href="/">返回示例</a>
      </div>
    </header>

    <main class="main">
      <section
        class="stage"
        :class="{ 'stage--empty': !hasMap, 'stage--dragging': dragging }"
        @dragenter.prevent="dragging = true"
        @dragover.prevent="dragging = true"
        @dragleave.prevent="dragging = false"
        @drop.prevent="onDrop"
      >
        <DemoPyPool3D
          v-if="hasMap"
          ref="mapRef"
          :map-info="mapInfo"
          :options="options"
          :dynamic-cutaway="dynamicCutaway"
          :show-feature-lines="showFeatureLines"
          @ready="onReady"
          @error="onError"
          @building="building = $event"
        />

        <div v-if="!hasMap" class="dropzone">
          <p class="dropzone__title">将 .json 拖到此处，或点击上方「上传 JSON」</p>
          <p class="dropzone__hint">支持与现有 mapdata 相同结构的泳池地图文件</p>
        </div>

        <div v-if="building" class="badge">建模中…</div>
        <div v-if="(parseError || buildError) && !building" class="error">
          {{ parseError || buildError }}
        </div>
      </section>

      <aside class="panel">
        <div class="panel__file">
          <span class="panel__label">当前文件</span>
          <strong>{{ fileName || '尚未选择' }}</strong>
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
            <input
              v-model.number="options.deepDepth"
              type="range"
              min="0.2"
              max="2"
              step="0.05"
              :disabled="options.useJsonAngle"
            />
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
          <label class="toggle"><input v-model="options.wallFollowsFloor" type="checkbox" />池壁贴合池底</label>
          <label class="toggle"><input v-model="options.lengthWeightedCutaway" type="checkbox" />按池壁长度剖切</label>
          <label class="toggle"><input v-model="options.outerSmooth" type="checkbox" />外轮廓平滑</label>
          <label class="toggle"><input v-model="options.showWater" type="checkbox" />透明水面</label>
          <label class="field">
            内墙颜色
            <input v-model="options.wallInnerColor" type="color" />
          </label>
          <button class="chip" type="button" :disabled="!hasMap" @click="mapRef?.resetView()">重置视角</button>
        </div>

        <div class="panel__row panel__row--controls">
          <span class="panel__label">分区池缺 shape 时外轮廓</span>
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
          斜坡 {{ slope.index }}：跨度 {{ fmt(slope.run) }} m，JSON {{ fmt(slope.inputAngle, 1) }}° → 实际
          {{ fmt(slope.renderedAngle) }}°（网格均值 {{ fmt(slope.meshMean) }}°）
        </div>
        <ul v-if="report?.warnings?.length" class="panel__warnings">
          <li v-for="(w, i) in report.warnings" :key="i">{{ w }}</li>
        </ul>
      </aside>
    </main>
  </div>
</template>

<style scoped>
.page {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: linear-gradient(136deg, #acd0ff 7%, #e5e9f1 43%, #ddecff 100%);
  font-family: 'PingFang SC', 'Helvetica Neue', sans-serif;
  color: #253746;
}

.top {
  flex: 0 0 auto;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 16px 20px 8px;
}

.top__brand h1 {
  margin: 0;
  font-size: 20px;
  font-weight: 650;
}

.top__brand p {
  margin: 4px 0 0;
  font-size: 12px;
  color: #4a6580;
}

.top__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 8px 14px;
  border-radius: 14px;
  border: 1px solid #acc4e1;
  background: #ebeff7;
  color: #253746;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  text-decoration: none;
}

.btn--primary {
  background: #253746;
  border-color: #253746;
  color: #fff;
}

.btn--ghost {
  background: rgba(255, 255, 255, 0.7);
}

.main {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-rows: minmax(320px, 1fr) auto;
  gap: 0;
}

.stage {
  position: relative;
  min-height: 280px;
  margin: 0 16px;
  border-radius: 18px;
  overflow: hidden;
  background: rgba(255, 255, 255, 0.28);
  border: 1.5px dashed transparent;
}

.stage--empty {
  border-color: rgba(172, 196, 225, 0.9);
  background: rgba(255, 255, 255, 0.45);
}

.stage--dragging {
  border-color: #1a78b8;
  background: rgba(26, 120, 184, 0.08);
}

.dropzone {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
  pointer-events: none;
}

.dropzone__title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.dropzone__hint {
  margin: 0;
  font-size: 12px;
  color: #4a6580;
}

.badge,
.error {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  padding: 8px 14px;
  border-radius: 12px;
  font-size: 12px;
  pointer-events: none;
  z-index: 2;
}

.badge {
  background: rgba(255, 255, 255, 0.85);
  color: #1a78b8;
}

.error {
  max-width: 90%;
  background: rgba(255, 237, 213, 0.95);
  color: #c2410c;
  text-align: center;
}

.panel {
  margin-top: 12px;
  background: linear-gradient(180deg, #ffffff 0%, #cbdef7 100%);
  border-radius: 19px 19px 0 0;
  box-shadow: 0 4px 60px rgba(0, 0, 0, 0.18);
  padding: 16px 16px 24px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: min(28vh, 240px);
  overflow-y: auto;
}

.panel__file {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.panel__file strong {
  font-size: 14px;
  word-break: break-all;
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

.chip:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}

.toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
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

@media (min-width: 960px) {
  .main {
    grid-template-columns: 1fr minmax(320px, 380px);
    grid-template-rows: 1fr;
    gap: 12px;
    padding: 0 16px 16px;
  }

  .stage {
    margin: 0;
    min-height: 0;
  }

  .panel {
    margin-top: 0;
    max-height: none;
    height: 100%;
    border-radius: 19px;
  }
}
</style>
