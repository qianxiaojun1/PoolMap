<script setup>
import { computed, ref } from 'vue'
import PoolMap3D from './PoolMap3D.vue'
import { AREA_KIND, MAP_TYPE_LABEL, parseMapInfoText } from '../map/adapter.js'

import mockRaw from '../../map_mock.json?raw'
import mockSlopeRaw from '../../map_mock_slope.json?raw'
import mockFlatRaw from '../../map_mock_flat.json?raw'
import mockStepRaw from '../../map_mock_step.json?raw'
import mockLShapeRaw from '../../map_mock_lshape.json?raw'
import mockRectRaw from '../../mapdata/矩形.json?raw'
import mockStepPlatformRaw from '../../mapdata/高低台.json?raw'
import mockKidneyRaw from '../../mapdata/Kidney-shaped pool.json?raw'
import mockDiamondMidRaw from '../../mapdata/中间钻石.json?raw'
import mockDiamondEndRaw from '../../mapdata/一端钻石.json?raw'

const MOCKS = [
  { key: 'rect', label: '矩形', raw: mockRectRaw },
  { key: 'platform', label: '高低台', raw: mockStepPlatformRaw },
  { key: 'kidney', label: '肾形', raw: mockKidneyRaw },
  { key: 'diamond-mid', label: '中间钻石', raw: mockDiamondMidRaw },
  { key: 'diamond-end', label: '一端钻石', raw: mockDiamondEndRaw },
  { key: 'slope', label: '深→坡→浅', raw: mockSlopeRaw },
  { key: 'origin', label: 'map_mock.json', raw: mockRaw },
  { key: 'flat', label: '单平面', raw: mockFlatRaw },
  { key: 'step', label: '高低台(旧)', raw: mockStepRaw },
  { key: 'lshape', label: 'L 形池', raw: mockLShapeRaw },
]

const selectedKey = ref('kidney')

const parsed = computed(() => parseMapInfoText(MOCKS.find((m) => m.key === selectedKey.value).raw))
const mapInfo = computed(() => JSON.parse(MOCKS.find((m) => m.key === selectedKey.value).raw))

const areaSummary = computed(() => {
  const counts = { deep: 0, shallow: 0, slope: 0 }
  for (const area of parsed.value.areas) counts[area.kind] += 1
  return counts
})

const builtModel = ref(null)
const onReady = (model) => {
  builtModel.value = model
}

const shallowLift = computed(() => {
  const areas = builtModel.value?.areas ?? []
  const shallow = areas.find((a) => a.kind === AREA_KIND.SHALLOW)
  if (!shallow) return null
  return shallow.plane.c.toFixed(2)
})

const slopeInfo = computed(() => {
  const slope = (builtModel.value?.areas ?? []).find((a) => a.kind === AREA_KIND.SLOPE)
  if (!slope || slope.slopeSpan === undefined) return null
  const raw = Math.tan((slope.angle * Math.PI) / 180) * slope.slopeSpan
  return {
    angle: slope.angle,
    span: slope.slopeSpan.toFixed(2),
    raw: raw.toFixed(2),
    actual: slope.slopeRise.toFixed(2),
    clamped: raw - slope.slopeRise > 0.01,
  }
})
</script>

<template>
  <div class="demo">
    <div class="demo__stage">
      <div class="demo__map">
        <PoolMap3D :map-info="mapInfo" @ready="onReady" />
      </div>
    </div>

    <div class="panel">
      <p class="panel__hint">
        量子 swimming 首页 3D 方案；有 shape 外轮廓时，内部区域到水面做缓坡
      </p>
      <div class="panel__row panel__row--files">
        <button
          v-for="mock in MOCKS"
          :key="mock.key"
          class="chip"
          :class="{ 'chip--active': selectedKey === mock.key }"
          @click="selectedKey = mock.key"
        >
          {{ mock.label }}
        </button>
      </div>

      <div class="panel__info">
        <span>type {{ parsed.type }} · {{ MAP_TYPE_LABEL[parsed.type] ?? '未知' }}</span>
        <span>slam {{ parsed.slam }}</span>
        <span>深 {{ areaSummary.deep }} / 浅 {{ areaSummary.shallow }} / 坡 {{ areaSummary.slope }}</span>
        <span v-if="shallowLift">浅区抬升 {{ shallowLift }} m</span>
        <span v-if="builtModel?.hasBeach">外轮廓缓坡 {{ builtModel.outerRing.length }} 点</span>
      </div>
      <div class="panel__mapid">mapId {{ parsed.mapId || '—' }}</div>
      <div v-if="slopeInfo" class="panel__slope" :class="{ 'panel__slope--warn': slopeInfo.clamped }">
        斜坡 {{ slopeInfo.angle }}° × 跨度 {{ slopeInfo.span }} m = 抬升 {{ slopeInfo.raw }} m
        <template v-if="slopeInfo.clamped">→ 已钳制到 {{ slopeInfo.actual }} m</template>
      </div>
      <label v-if="builtModel" class="toggle toggle--readout">
        <span>
          池深 {{ builtModel.wallTop.toFixed(2) }} m · 池底跨度
          {{ (builtModel.bounds.maxZ - builtModel.bounds.minZ).toFixed(2) }} m
        </span>
      </label>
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

.demo__stage {
  flex: 0 0 320px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.demo__map {
  width: 342px;
  height: 300px;
}

.panel {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  background: linear-gradient(180deg, #ffffff 0%, #cbdef7 100%);
  border-radius: 19px 19px 0 0;
  box-shadow: 0 4px 60px rgba(0, 0, 0, 0.18);
  padding: 18px 16px 24px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.panel__hint {
  margin: 0;
  font-size: 12px;
  color: #4a6580;
}

.panel__row--files {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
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

.panel__info {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  font-size: 12px;
  color: #4a6580;
}

.panel__mapid {
  font-family: 'SF Mono', 'Fira Code', monospace;
  font-size: 11px;
  color: #7d9dbf;
  word-break: break-all;
}

.panel__slope {
  font-size: 12px;
  color: #4a6580;
}
.panel__slope--warn {
  color: #c2410c;
}

.toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: #253746;
}
.toggle--readout {
  color: #4a6580;
}
</style>
