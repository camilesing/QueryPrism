<script setup lang="ts">
import { computed, nextTick, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useClipboard } from '@vueuse/core'
import icon_copy_outlined from '@/assets/embedded/icon_copy_outlined.svg'
import EmptyBackground from '@/views/dashboard/common/EmptyBackground.vue'
import {
  dashboardEmbedApi,
  type DashboardEmbedItem,
  type DashboardEmbedWrite,
} from '@/api/dashboard-embed'
import { embedHostCode, embedIframeCode, embedPageUrl } from '@/views/embed/parent-origin'
import { formatTimestamp } from '@/utils/date'

/**
 * EmbedDashboardDialog — the embed links of ONE dashboard, for workspace admins
 * (the menu entry is hidden for everyone else). A link publishes the dashboard
 * to whoever opens its URL, so each one carries an optional password, an
 * optional expiry, an optional allow-list of parent origins, and can be
 * revoked at any time. "Embed code" shows the iframe tag and, when origins are
 * restricted, the host-page snippet the handshake needs.
 *
 * Known limitations: the password is typed, never shown again (reset it to
 * change it); the list is not refreshed while the dialog is open.
 */
const { t } = useI18n()
const { copy } = useClipboard({ legacy: true })

const visible = ref(false)
const loading = ref(false)
const dashboard = reactive({ id: 0, name: '' })
const list = ref<DashboardEmbedItem[]>([])
const showForm = ref(false)
const saving = ref(false)
const formRef = ref()

type ExpiryMode = 'never' | 'days' | 'custom'
const form = reactive({
  id: 0,
  name: '',
  password: '',
  clear_password: false,
  had_password: false,
  domain: '',
  expiryMode: 'never' as ExpiryMode,
  expiryDays: 7,
  expiryAt: null as Date | null,
})

const rules = computed(() => ({
  name: [
    {
      required: true,
      min: 1,
      max: 64,
      message: t('dashboard_embed.form_name_required'),
      trigger: 'blur',
    },
  ],
}))

const formTitle = computed(() =>
  t(form.id ? 'dashboard_embed.form_edit' : 'dashboard_embed.form_new')
)

const rowUrl = (row: DashboardEmbedItem) => embedPageUrl(row.token)

async function open(target: { id: number; name: string }) {
  dashboard.id = Number(target.id)
  dashboard.name = target.name
  showForm.value = false
  visible.value = true
  await load()
}

async function load() {
  loading.value = true
  try {
    list.value = (await dashboardEmbedApi.list(dashboard.id)) ?? []
  } catch {
    list.value = []
  } finally {
    loading.value = false
  }
}

function openForm(row: DashboardEmbedItem | null) {
  form.id = row?.id ?? 0
  form.name = row?.name ?? ''
  form.password = ''
  form.clear_password = false
  form.had_password = row?.has_password ?? false
  form.domain = row?.domain.join(', ') ?? ''
  if (row?.expires_at) {
    form.expiryMode = 'custom'
    form.expiryAt = new Date(row.expires_at)
  } else {
    form.expiryMode = 'never'
    form.expiryAt = null
  }
  showForm.value = true
  nextTick(() => formRef.value?.clearValidate())
}

function expiresAtIso(): string | null {
  if (form.expiryMode === 'days') {
    return new Date(Date.now() + form.expiryDays * 86_400_000).toISOString()
  }
  if (form.expiryMode === 'custom') {
    if (!form.expiryAt) throw new Error(t('dashboard_embed.form_expiry_required'))
    return new Date(form.expiryAt).toISOString()
  }
  return null
}

async function save() {
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) return
  let expires_at: string | null
  try {
    expires_at = expiresAtIso()
  } catch (e) {
    ElMessage.warning((e as Error).message)
    return
  }
  const body: DashboardEmbedWrite = {
    ...(form.id ? { id: form.id } : { dashboard_id: dashboard.id }),
    name: form.name.trim(),
    domain: form.domain.trim(),
    expires_at,
  }
  if (form.password) body.password = form.password
  if (form.id && form.clear_password) body.clear_password = true
  saving.value = true
  try {
    await (form.id ? dashboardEmbedApi.update(body) : dashboardEmbedApi.create(body))
    ElMessage.success(t('common.save_success'))
    showForm.value = false
    await load()
  } catch {
    // request.ts already surfaced the server's message
  } finally {
    saving.value = false
  }
}

async function toggle(row: DashboardEmbedItem) {
  const status = row.status === 'active' ? 'disabled' : 'active'
  await dashboardEmbedApi.update({ id: row.id, status })
  await load()
}

async function remove(row: DashboardEmbedItem) {
  try {
    await ElMessageBox.confirm(t('dashboard_embed.delete_confirm', { name: row.name }), {
      confirmButtonType: 'danger',
      confirmButtonText: t('common.confirm'),
      cancelButtonText: t('common.cancel'),
      customClass: 'confirm-no_icon',
      autofocus: false,
    })
  } catch {
    return
  }
  await dashboardEmbedApi.remove(row.id)
  await load()
}

const stateType = (row: DashboardEmbedItem) =>
  row.state === 'active' ? 'success' : row.state === 'expired' ? 'danger' : 'info'

// --- embed code ------------------------------------------------------------
const code = reactive({ show: false, iframe: '', host: '', restricted: false })

function openCode(row: DashboardEmbedItem) {
  code.iframe = embedIframeCode(row.token)
  code.host = row.domain.length > 0 ? embedHostCode() : ''
  code.restricted = row.domain.length > 0
  code.show = true
}

async function copyText(text: string) {
  try {
    await copy(text)
    ElMessage.success(t('embedded.copy_successful'))
  } catch {
    ElMessage.error(t('embedded.copy_failed'))
  }
}

defineExpose({ open })
</script>

<template>
  <div>
    <el-dialog
      v-model="visible"
      :title="t('dashboard_embed.dialog_title', { name: dashboard.name })"
      width="880px"
      append-to-body
      class="embed-links-dialog"
      @closed="showForm = false"
    >
      <template v-if="!showForm">
        <div class="embed-toolbar">
          <span class="embed-tip">{{ t('dashboard_embed.tip') }}</span>
          <el-button type="primary" @click="openForm(null)">
            {{ t('dashboard_embed.create') }}
          </el-button>
        </div>
        <el-table v-loading="loading" :data="list" size="small">
          <el-table-column
            prop="name"
            :label="t('dashboard_embed.link_name')"
            min-width="140"
            show-overflow-tooltip
          />
          <el-table-column :label="t('dashboard_embed.link_url')" min-width="250">
            <template #default="{ row }">
              <div class="url-cell">
                <span class="ellipsis" :title="rowUrl(row)">{{ rowUrl(row) }}</span>
                <el-tooltip :content="t('datasource.copy')" placement="top">
                  <el-icon class="op-icon" size="16" @click="copyText(rowUrl(row))">
                    <icon_copy_outlined />
                  </el-icon>
                </el-tooltip>
              </div>
            </template>
          </el-table-column>
          <el-table-column :label="t('dashboard_embed.protection')" width="96">
            <template #default="{ row }">
              <el-tag v-if="row.has_password" size="small" type="warning">
                {{ t('dashboard_embed.has_password') }}
              </el-tag>
              <el-tag v-else size="small" type="info">{{
                t('dashboard_embed.no_password')
              }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column :label="t('dashboard_embed.expiry')" width="200">
            <template #default="{ row }">
              <div class="expiry-cell">
                <span>
                  {{
                    row.expires_at
                      ? formatTimestamp(row.expires_at, 'YYYY-MM-DD HH:mm')
                      : t('dashboard_embed.never')
                  }}
                </span>
                <el-tag v-if="row.state !== 'active'" size="small" :type="stateType(row)">
                  {{ t('dashboard_embed.state_' + row.state) }}
                </el-tag>
              </div>
            </template>
          </el-table-column>
          <el-table-column :label="t('ds.actions')" width="230">
            <template #default="{ row }">
              <div class="actions">
                <el-button text size="small" @click="openForm(row)">
                  {{ t('datasource.edit') }}
                </el-button>
                <el-button text size="small" @click="openCode(row)">
                  {{ t('dashboard_embed.embed_code') }}
                </el-button>
                <el-button text size="small" @click="toggle(row)">
                  {{
                    row.status === 'active'
                      ? t('dashboard_embed.disable')
                      : t('dashboard_embed.enable')
                  }}
                </el-button>
                <el-button text size="small" class="danger" @click="remove(row)">
                  {{ t('dashboard.delete') }}
                </el-button>
              </div>
            </template>
          </el-table-column>
          <template #empty>
            <EmptyBackground
              v-if="!loading"
              :description="t('dashboard_embed.no_links')"
              img-type="noneWhite"
            />
          </template>
        </el-table>
      </template>

      <el-form
        v-else
        ref="formRef"
        :model="form"
        :rules="rules"
        label-position="top"
        @submit.prevent
      >
        <div class="form-title">{{ formTitle }}</div>
        <el-form-item :label="t('dashboard_embed.link_name')" prop="name">
          <el-input
            v-model="form.name"
            maxlength="64"
            clearable
            :placeholder="t('dashboard_embed.form_name_placeholder')"
          />
        </el-form-item>
        <el-form-item :label="t('dashboard_embed.form_password')">
          <el-input
            v-model="form.password"
            type="password"
            show-password
            maxlength="64"
            autocomplete="new-password"
            :placeholder="
              form.had_password
                ? t('dashboard_embed.form_keep_password')
                : t('dashboard_embed.form_password_placeholder')
            "
          />
          <el-checkbox
            v-if="form.had_password"
            v-model="form.clear_password"
            class="form-check"
            :disabled="!!form.password"
          >
            {{ t('dashboard_embed.form_clear_password') }}
          </el-checkbox>
        </el-form-item>
        <el-form-item :label="t('dashboard_embed.form_expiry')">
          <el-radio-group v-model="form.expiryMode">
            <el-radio value="never">{{ t('dashboard_embed.never') }}</el-radio>
            <el-radio value="days">{{ t('dashboard_embed.form_expiry_days') }}</el-radio>
            <el-radio value="custom">{{ t('dashboard_embed.form_expiry_custom') }}</el-radio>
          </el-radio-group>
          <div class="expiry-row">
            <el-select
              v-if="form.expiryMode === 'days'"
              v-model="form.expiryDays"
              class="expiry-input"
            >
              <el-option :value="1" :label="t('dashboard_embed.form_day', { n: 1 })" />
              <el-option :value="7" :label="t('dashboard_embed.form_day', { n: 7 })" />
              <el-option :value="30" :label="t('dashboard_embed.form_day', { n: 30 })" />
              <el-option :value="90" :label="t('dashboard_embed.form_day', { n: 90 })" />
            </el-select>
            <el-date-picker
              v-else-if="form.expiryMode === 'custom'"
              v-model="form.expiryAt"
              class="expiry-input"
              type="datetime"
              :placeholder="t('dashboard_embed.form_expiry_pick')"
            />
          </div>
        </el-form-item>
        <el-form-item :label="t('dashboard_embed.form_domain')">
          <el-input
            v-model="form.domain"
            type="textarea"
            :autosize="{ minRows: 2, maxRows: 4 }"
            :placeholder="t('dashboard_embed.form_domain_placeholder')"
          />
          <div class="form-tip">{{ t('dashboard_embed.form_domain_tip') }}</div>
        </el-form-item>
        <div class="form-footer">
          <el-button secondary @click="showForm = false">{{ t('common.cancel') }}</el-button>
          <el-button type="primary" :loading="saving" @click="save">
            {{ t('common.save') }}
          </el-button>
        </div>
      </el-form>
    </el-dialog>

    <el-dialog
      v-model="code.show"
      :title="t('dashboard_embed.embed_code')"
      width="640px"
      append-to-body
      class="embed-code-dialog"
    >
      <div class="code-block">
        <div class="code-head">
          <span>iframe</span>
          <el-tooltip :content="t('datasource.copy')" placement="top">
            <el-icon class="op-icon" size="16" @click="copyText(code.iframe)">
              <icon_copy_outlined />
            </el-icon>
          </el-tooltip>
        </div>
        <pre class="code-body">{{ code.iframe }}</pre>
      </div>
      <template v-if="code.restricted">
        <div class="code-block">
          <div class="code-head">
            <span>{{ t('dashboard_embed.host_snippet_title') }}</span>
            <el-tooltip :content="t('datasource.copy')" placement="top">
              <el-icon class="op-icon" size="16" @click="copyText(code.host)">
                <icon_copy_outlined />
              </el-icon>
            </el-tooltip>
          </div>
          <pre class="code-body">{{ code.host }}</pre>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<style lang="less" scoped>
.embed-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;

  .embed-tip {
    flex: 1;
    margin-right: 16px;
    font-size: 12px;
    line-height: 20px;
    color: #8f959e;
  }
}

.url-cell {
  display: flex;
  align-items: center;

  span {
    max-width: 220px;
  }

  .op-icon {
    flex: none;
    margin-left: 8px;
    color: #646a73;
    cursor: pointer;
  }
}

.expiry-cell {
  display: flex;
  align-items: center;
  gap: 8px;
}

.actions {
  display: flex;
  align-items: center;

  .ed-button + .ed-button {
    margin-left: 4px;
  }

  .danger {
    color: var(--ed-color-danger);
  }
}

.form-title {
  font-weight: 500;
  font-size: 16px;
  line-height: 24px;
  margin-bottom: 16px;
}

.form-check {
  height: auto;
  margin-top: 4px;
}

.expiry-row {
  width: 100%;
  margin-top: 8px;

  .expiry-input {
    width: 240px;
  }
}

.form-tip {
  width: 100%;
  font-size: 12px;
  line-height: 20px;
  color: #8f959e;
}

.form-footer {
  display: flex;
  justify-content: flex-end;
}

.code-block {
  margin-bottom: 16px;

  .code-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-weight: 500;
    font-size: 14px;
    line-height: 22px;
    margin-bottom: 8px;

    .op-icon {
      color: #646a73;
      cursor: pointer;
    }
  }

  .code-body {
    margin: 0;
    padding: 12px;
    max-height: 240px;
    overflow: auto;
    background: #f5f6f7;
    border-radius: 6px;
    font-size: 12px;
    line-height: 20px;
    white-space: pre-wrap;
    word-break: break-all;
  }
}
</style>
