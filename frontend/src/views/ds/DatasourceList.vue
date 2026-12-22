<script lang="ts" setup>
import { ref, shallowRef, computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import icon_searchOutline_outlined from '@/assets/svg/icon_search-outline_outlined.svg'
import EmptyBackground from '@/views/dashboard/common/EmptyBackground.vue'
import { dsTypeWithImg } from './js/ds-type'
import { readinessApi, type ReadinessReport } from '@/api/system'

interface Datasource {
  name: string
  type: string
  img: string
  rate?: string
  id?: string
}
const keywords = ref('')
const modelList = shallowRef(dsTypeWithImg as Datasource[])
const modelListWithSearch = computed(() => {
  if (!keywords.value) return modelList.value
  return modelList.value.filter((ele) =>
    ele.name.toLowerCase().includes(keywords.value.toLowerCase())
  )
})
const emits = defineEmits(['clickDatasource'])
const handleModelClick = (item: any) => {
  emits('clickDatasource', item)
}

// Workspace readiness (semantic-layer plan M6): one chip under the title says
// whether this workspace can answer at all; a click lists every check with the
// server-localized detail. Advisory only — nothing here blocks picking a
// datasource.
const { t } = useI18n()
const readiness = ref<ReadinessReport | null>(null)
const fails = computed(() => readiness.value?.checks.filter((c) => c.status === 'fail').length ?? 0)
const warns = computed(() => readiness.value?.checks.filter((c) => c.status === 'warn').length ?? 0)
const readinessTagType = computed(() =>
  fails.value > 0 ? 'danger' : warns.value > 0 ? 'warning' : 'success',
)
const readinessLabel = computed(() => {
  if (!readiness.value) return ''
  if (fails.value > 0) return t('readiness.blocking', [fails.value])
  if (warns.value > 0) return t('readiness.ready_with_warnings', [warns.value])
  return t('readiness.ready')
})
const statusType = (status: string) =>
  status === 'fail' ? 'danger' : status === 'warn' ? 'warning' : 'success'
onMounted(() => {
  readinessApi
    .check()
    .then((res) => {
      readiness.value = res
    })
    .catch(() => {
      // the request layer already surfaced the failure; the chip simply stays hidden
    })
})
</script>

<template>
  <div class="datasouce-list">
    <div class="title">{{ $t('qa.select_datasource') }}</div>
    <el-popover v-if="readiness" placement="bottom-start" :width="420" trigger="click">
      <template #reference>
        <el-tag :type="readinessTagType" effect="plain" class="readiness-chip" round>
          {{ readinessLabel }}
        </el-tag>
      </template>
      <div class="readiness-list">
        <div v-for="c in readiness.checks" :key="c.key" class="readiness-item">
          <el-tag size="small" :type="statusType(c.status)" effect="plain" class="readiness-key">
            {{ $t(`readiness.check.${c.key}`) }}
          </el-tag>
          <span class="readiness-detail">{{ c.detail }}</span>
        </div>
      </div>
    </el-popover>
    <el-input
      v-model="keywords"
      clearable
      style="width: 100%; margin-right: 12px"
      :placeholder="$t('datasource.search')"
    >
      <template #prefix>
        <el-icon>
          <icon_searchOutline_outlined class="svg-icon" />
        </el-icon>
      </template>
    </el-input>
    <div class="list-content">
      <div
        v-for="ele in modelListWithSearch"
        :key="ele.name"
        class="model"
        @click="handleModelClick(ele)"
      >
        <img width="32px" height="32px" :src="ele.img" />
        <span class="name">{{ ele.name }}</span>
      </div>
      <EmptyBackground
        v-if="!!keywords && !modelListWithSearch.length"
        :description="$t('datasource.relevant_content_found')"
        img-type="tree"
        style="width: 100%; margin-top: 100px"
      />
    </div>
  </div>
</template>

<style lang="less" scoped>
.datasouce-list {
  width: 800px;
  margin: 0 auto;
  max-height: 100%;
  padding-top: 24px;
  .title {
    font-weight: 500;
    font-size: 16px;
    line-height: 24px;
    margin-bottom: 16px;
  }

  .readiness-chip {
    margin-bottom: 12px;
    cursor: pointer;
  }
  .readiness-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .readiness-item {
    display: flex;
    align-items: flex-start;
    gap: 8px;
  }
  .readiness-key {
    flex: none;
    width: 88px;
    justify-content: center;
  }
  .readiness-detail {
    font-size: 12px;
    line-height: 20px;
    color: var(--el-text-color-secondary);
  }

  .list-content {
    margin-top: 16px;
    display: flex;
    height: calc(100% - 40px);
    flex-wrap: wrap;

    .model:nth-child(odd) {
      margin-left: 0;
    }

    .model {
      width: 392px;
      height: 64px;
      display: flex;
      align-items: center;
      padding-left: 16px;
      margin-bottom: 16px;
      border: 1px solid #dee0e3;
      border-radius: 12px;
      margin-left: 16px;
      cursor: pointer;
      &:hover {
        box-shadow: 0px 6px 24px 0px #1f232914;
      }
      .name {
        margin-left: 12px;
        font-weight: 500;
        font-size: 14px;
        line-height: 22px;
      }
    }
  }
}
</style>
