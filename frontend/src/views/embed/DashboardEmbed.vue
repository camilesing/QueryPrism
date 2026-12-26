<script setup lang="ts">
import { onBeforeMount, reactive, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import SQPreview from '@/views/dashboard/preview/SQPreview.vue'
import {
  EmbedRequestError,
  embedPublicApi,
  type EmbedContent,
  type EmbedInfo,
  type EmbedSession,
} from '@/api/dashboard-embed'
import { useUserStore } from '@/stores/user'
import FilterBar from '@/views/dashboard/common/FilterBar.vue'
import {
  mergeViewResults,
  parseFilters,
  type DashboardEnumOption,
  type DashboardFilter,
} from '@/utils/dashboard-filters'
import { verifyParentOrigin } from './parent-origin'

/**
 * The public iframe page of a dashboard embed link (/#/embed/dashboard/:token).
 *
 * info → (password gate) → session → content → (parent-origin handshake) → the
 * same dashboard preview the editor uses. There is no login: the route is on
 * the router's public list and talks to the API through embedPublicApi (plain
 * fetch — never the admin JWT of request.ts). The session token lives in
 * sessionStorage: scoped to this tab / frame, so a reload inside the iframe
 * stays signed in while nothing is shared with the host page or other tabs.
 *
 * Filters: when the dashboard has filter definitions (content.filters — never
 * their option SQL) a filter bar renders above the preview; a commit posts the
 * values to /query and the returned rows are merged into the preview. Both
 * /query and /filter_options share content's per-link rate limit.
 *
 * Known limitations: no auto-refresh; a failing component is reported on that
 * component by the preview (the rest of the dashboard still renders); the
 * handshake only runs when the link restricts its origins.
 */
type Phase = 'loading' | 'password' | 'ready' | 'error'

/** Rejection reasons of verifyParentOrigin → i18n keys of this page. */
const HANDSHAKE_MESSAGES: Record<string, string> = {
  not_embedded: 'not_embedded',
  origin_not_allowed: 'origin_not_allowed',
  timeout: 'handshake_timeout',
}

const route = useRoute()
const { t } = useI18n()
const userStore = useUserStore()

const phase = ref<Phase>('loading')
const errorMessage = ref('')
const password = ref('')
const passwordError = ref('')
const unlocking = ref(false)
const embedInfo = ref<EmbedInfo | null>(null)
const token = ref('')
const state = reactive({
  componentData: [] as unknown[],
  canvasStyleData: {} as Record<string, unknown>,
  canvasViewInfo: {} as Record<string, unknown>,
  dashboardInfo: {} as Record<string, unknown>,
  filters: [] as DashboardFilter[],
  filterValues: {} as Record<string, unknown>,
})
const filterLoading = ref(false)

const sessionKey = (tk: string) => 'queryprism.embed.session.' + tk

function readSession(tk: string): EmbedSession | null {
  try {
    const raw = sessionStorage.getItem(sessionKey(tk))
    if (!raw) return null
    const session = JSON.parse(raw) as EmbedSession
    if (!session.access_token || session.expires_at <= Date.now()) {
      clearSession(tk)
      return null
    }
    return session
  } catch {
    return null
  }
}

function saveSession(tk: string, session: EmbedSession) {
  sessionStorage.setItem(sessionKey(tk), JSON.stringify(session))
}

function clearSession(tk: string) {
  sessionStorage.removeItem(sessionKey(tk))
}

function fail(message: string) {
  errorMessage.value = message
  phase.value = 'error'
}

function messageOf(e: unknown): string {
  // HTTP errors carry the server's (localized) plain-text message
  if (e instanceof EmbedRequestError && e.message) return e.message
  return t('dashboard_embed.unavailable')
}

/** Fetch the dashboard. A dead session (401) is retried ONCE — a public
 *  link silently re-issues it, a protected one returns to the gate — so a
 *  link whose content keeps failing cannot loop. */
async function load(retried = false): Promise<void> {
  phase.value = 'loading'
  try {
    const session = readSession(token.value)
    if (!session) throw new EmbedRequestError(401, '')
    const content: EmbedContent = await embedPublicApi.content(token.value, session.access_token)
    if (content.allowed_origins.length > 0) {
      try {
        await verifyParentOrigin(content.allowed_origins)
      } catch (e) {
        const key =
          e instanceof Error && HANDSHAKE_MESSAGES[e.message]
            ? HANDSHAKE_MESSAGES[e.message]
            : 'handshake_failed'
        throw new EmbedRequestError(403, t('dashboard_embed.' + key))
      }
    }
    state.componentData = JSON.parse(content.component_data)
    state.canvasStyleData = JSON.parse(content.canvas_style_data)
    state.canvasViewInfo = JSON.parse(content.canvas_view_info)
    state.dashboardInfo = { id: content.id, name: content.name }
    state.filters = parseFilters(content.filters)
    state.filterValues = { ...(content.resolved_params ?? {}) }
    phase.value = 'ready'
  } catch (e) {
    if (e instanceof EmbedRequestError && e.status === 401 && !retried) {
      // the session died (expired, password / whitelist / status changed):
      // ask again once — silently for a public link, at the gate for a protected one
      clearSession(token.value)
      if (embedInfo.value) {
        passwordError.value = t('dashboard_embed.session_expired')
        phase.value = 'password'
      } else {
        try {
          const info = await embedPublicApi.info(token.value)
          if (info.has_password) {
            embedInfo.value = info
            phase.value = 'password'
          } else {
            saveSession(token.value, await embedPublicApi.session(token.value))
            await load(true)
          }
        } catch (retry) {
          fail(messageOf(retry))
        }
      }
      return
    }
    fail(messageOf(e))
  }
}

async function unlock() {
  if (!password.value || unlocking.value) return
  unlocking.value = true
  passwordError.value = ''
  try {
    saveSession(token.value, await embedPublicApi.session(token.value, password.value))
    password.value = ''
    await load()
  } catch (e) {
    passwordError.value = messageOf(e)
  } finally {
    unlocking.value = false
  }
}

/** A filter commit: the link's dashboard is re-queried with the values; a dead
 *  session (401) goes back through load() like a content read. */
async function applyFilters(values: Record<string, unknown>): Promise<void> {
  state.filterValues = values
  const session = readSession(token.value)
  if (!session) return
  filterLoading.value = true
  try {
    const res = await embedPublicApi.query(token.value, session.access_token, { params: values })
    mergeViewResults(state.canvasViewInfo, res.views)
    state.filterValues = res.params
  } catch (e) {
    if (e instanceof EmbedRequestError && e.status === 401) {
      clearSession(token.value)
      void load()
      return
    }
    // a failed refresh (rate limit, bad value) keeps the dashboard on screen
    ElMessage.error(messageOf(e))
  } finally {
    filterLoading.value = false
  }
}

async function loadFilterOptions(f: DashboardFilter): Promise<DashboardEnumOption[]> {
  const session = readSession(token.value)
  if (!session) return []
  return embedPublicApi.filterOptions(token.value, session.access_token, f.name)
}

/** The whole flow for one link token: info → (password gate) → session → content. */
async function init(rawToken: unknown) {
  const tk = String(rawToken ?? '')
  phase.value = 'loading'
  errorMessage.value = ''
  passwordError.value = ''
  embedInfo.value = null
  if (!tk) {
    fail(t('dashboard_embed.missing_token'))
    return
  }
  token.value = tk
  try {
    const info = await embedPublicApi.info(tk)
    if (!readSession(tk)) {
      if (info.has_password) {
        embedInfo.value = info
        phase.value = 'password'
        return
      }
      saveSession(tk, await embedPublicApi.session(tk))
    }
    await load()
  } catch (e) {
    fail(messageOf(e))
  }
}

onBeforeMount(() => {
  const lang = route.query.lang
  if (lang) userStore.setLanguage(String(lang))
  void init(route.params.token)
})

// the router reuses this component when only the path token changes
watch(
  () => route.params.token,
  (tk) => {
    if (tk !== undefined && String(tk) !== token.value) void init(tk)
  }
)
</script>

<template>
  <div class="dashboard-embed">
    <div v-if="phase === 'password'" class="gate">
      <div class="gate-card">
        <div class="gate-title ellipsis">{{ embedInfo?.name }}</div>
        <div class="gate-desc">{{ t('dashboard_embed.password_desc') }}</div>
        <el-input
          v-model="password"
          class="gate-input"
          type="password"
          show-password
          maxlength="64"
          :placeholder="t('dashboard_embed.password_placeholder')"
          @keydown.enter.exact.prevent="unlock"
        />
        <div v-if="passwordError" class="gate-error">{{ passwordError }}</div>
        <el-button
          type="primary"
          class="gate-button"
          :loading="unlocking"
          :disabled="!password"
          @click="unlock"
        >
          {{ t('dashboard_embed.unlock') }}
        </el-button>
      </div>
    </div>

    <div v-else-if="phase === 'error'" class="gate">
      <div class="gate-card">
        <div class="gate-title">{{ t('dashboard_embed.unavailable') }}</div>
        <div class="gate-desc">{{ errorMessage }}</div>
      </div>
    </div>

    <div
      v-else-if="phase !== 'ready'"
      v-loading="true"
      class="gate"
      :element-loading-text="t('dashboard_embed.loading')"
    />

    <template v-else>
      <FilterBar
        v-if="state.filters.length"
        :filters="state.filters"
        :model-value="state.filterValues"
        :loading="filterLoading"
        :load-options="loadFilterOptions"
        @update:model-value="(v) => (state.filterValues = v)"
        @change="applyFilters"
      />
      <div class="embed-canvas">
        <SQPreview
          :dashboard-info="state.dashboardInfo"
          :component-data="state.componentData"
          :canvas-style-data="state.canvasStyleData"
          :canvas-view-info="state.canvasViewInfo"
        />
      </div>
    </template>
  </div>
</template>

<style lang="less" scoped>
.dashboard-embed {
  width: 100%;
  height: 100vh;
  overflow: hidden;
  background: #fff;
  display: flex;
  flex-direction: column;

  .embed-canvas {
    flex: 1;
    min-height: 0;
  }

  .gate {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #f5f6f7;
  }

  .gate-card {
    width: 360px;
    padding: 32px;
    background: #fff;
    border-radius: 12px;
    box-shadow: 0 4px 16px rgba(31, 35, 41, 0.1);
    text-align: center;
  }

  .gate-title {
    font-size: 18px;
    font-weight: 500;
    line-height: 26px;
    color: #1f2329;
  }

  .gate-desc {
    margin: 8px 0 20px;
    font-size: 13px;
    line-height: 20px;
    color: #646a73;
    word-break: break-word;
  }

  .gate-input {
    margin-bottom: 16px;
  }

  .gate-button {
    width: 100%;
  }

  .gate-error {
    margin: -8px 0 12px;
    font-size: 12px;
    line-height: 18px;
    color: var(--ed-color-danger);
    text-align: left;
  }
}
</style>
