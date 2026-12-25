<script setup lang="ts">
import BaseAnswer from './BaseAnswer.vue'
import { Chat, chatApi, ChatInfo, type ChatMessage, ChatRecord, questionApi } from '@/api/chat.ts'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import ChartBlock from '@/views/chat/chat-block/ChartBlock.vue'
import ClarifyBlock from '@/views/chat/chat-block/ClarifyBlock.vue'
import FeedbackBar from '@/views/chat/chat-block/FeedbackBar.vue'
import JSONBig from 'json-bigint'

const props = withDefaults(
  defineProps<{
    recordId?: number
    chatList?: Array<ChatInfo>
    currentChatId?: number
    currentChat?: ChatInfo
    message?: ChatMessage
    loading?: boolean
    reasoningName: 'sql_answer' | 'chart_answer' | Array<'sql_answer' | 'chart_answer'>
  }>(),
  {
    recordId: undefined,
    chatList: () => [],
    currentChatId: undefined,
    currentChat: () => new ChatInfo(),
    message: undefined,
    loading: false,
  }
)

const emits = defineEmits([
  'finish',
  'error',
  'stop',
  'scrollBottom',
  'update:loading',
  'update:chatList',
  'update:currentChat',
  'update:currentChatId',
])

const index = computed(() => {
  if (props.message?.index) {
    return props.message.index
  }
  if (props.message?.index === 0) {
    return 0
  }
  return -1
})

const _currentChatId = computed({
  get() {
    return props.currentChatId
  },
  set(v) {
    emits('update:currentChatId', v)
  },
})

const _currentChat = computed({
  get() {
    return props.currentChat
  },
  set(v) {
    emits('update:currentChat', v)
  },
})

const _chatList = computed({
  get() {
    return props.chatList
  },
  set(v) {
    emits('update:chatList', v)
  },
})

const _loading = computed({
  get() {
    return props.loading
  },
  set(v) {
    emits('update:loading', v)
  },
})

const stopFlag = ref(false)

/** SQL retry loop: the `sql-retry` frames of the live stream, newest last. */
const sqlRetries = computed(() => props.message?.record?.sql_retries ?? [])

const { t } = useI18n()

/** Result truncation: set by the backend when an execution hit its row cap
 *  (QueryPrismDataShape.truncated). Data renders as-is; the banner warns. */
const dataTruncated = computed(() => props.message?.record?.data?.truncated === true)

/** Shared SSE consumption for both the fresh-question stream and the clarify
 *  resume stream — the event contract is identical (id → sql-result → … →
 *  finish). Accumulators are per-call so a resume starts from a clean slate. */
async function consumeChatStream(
  response: any,
  currentRecord: ChatRecord,
  controller: AbortController
) {
  // Pre-stream failures (stale clarify round, quota, 401) are plain-text
  // non-2xx bodies — without this check they are read as a stream, discarded
  // and the card silently disappears.
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(text || `HTTP ${response.status}`)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')

  let sql_answer = ''
  let chart_answer = ''

  let tempResult = ''
  // Set by the `finish` frame — the only legitimate end of a stream (a
  // pending-clarify record gets one too). EOF without it means the backend
  // went away mid-answer.
  let sawFinish = false

  while (true) {
    if (stopFlag.value) {
      controller.abort()
      break
    }

    const { done, value } = await reader.read()
    if (done) {
      _loading.value = false
      // EOF before a finish frame = the stream was cut (backend restart,
      // network drop) mid-answer. The backend marks such a record failed on
      // its next startup; without this the live card keeps its partial SQL,
      // shows no chart and says nothing.
      if (!sawFinish && !currentRecord.error) {
        currentRecord.error = t('chat.stream_interrupted')
        emits('error', currentRecord.id)
      }
      break
    }

    let chunk = decoder.decode(value, { stream: true })
    tempResult += chunk
    const split = tempResult.match(/data:.*}\n\n/g)
    if (split) {
      chunk = split.join('')
      // Trim by position: a `: ping` between two frames made replace() a
      // no-op, so every later read re-processed the same frames.
      const last = split[split.length - 1]
      tempResult = tempResult.slice(tempResult.lastIndexOf(last) + last.length)
    } else {
      continue
    }
    if (chunk && chunk.startsWith('data:{')) {
      if (split) {
        for (const str of split) {
          let data
          try {
            data = JSONBig.parse(str.replace('data:{', '{'))
          } catch (err) {
            console.error('JSON string:', str)
            throw err
          }

          if (data.code && data.code !== 200) {
            ElMessage({
              message: data.msg,
              type: 'error',
              showClose: true,
            })
            _loading.value = false
            return
          }

          switch (data.type) {
            case 'id':
              currentRecord.id = data.id
              break
            case 'regenerate_record_id':
              currentRecord.regenerate_record_id = data.regenerate_record_id
              break
            case 'question':
              currentRecord.question = data.question
              break
            case 'info':
              console.info(data.msg)
              break
            case 'brief':
              _currentChat.value.brief = data.brief
              _chatList.value.forEach((c: Chat) => {
                if (c.id === _currentChat.value.id) {
                  c.brief = _currentChat.value.brief
                }
              })
              break
            case 'error':
              currentRecord.error = data.content
              emits('error', currentRecord.id)
              break
            case 'sql-result':
              // content-only events carry no reasoning_content (and vice versa);
              // appending the missing field would concatenate literal "undefined"
              if (data.reasoning_content) {
                sql_answer += data.reasoning_content
                currentRecord.sql_answer = sql_answer
              }
              break
            case 'sql':
              currentRecord.sql = data.content
              break
            case 'sql-retry':
              // a new round starts: separate its reasoning from the rejected
              // round's in the thinking block
              sql_answer += '\n\n---\n\n'
              currentRecord.sql_answer = sql_answer
              currentRecord.sql_retries = [
                ...(currentRecord.sql_retries ?? []),
                {
                  round: data.round,
                  max_rounds: data.max_rounds,
                  stage: data.stage,
                  gate_id: data.gate_id,
                  error: data.error,
                  msg: data.msg,
                },
              ]
              break
            case 'sql-data':
              getChatData(currentRecord.id)
              break
            case 'chart-result':
              if (data.reasoning_content) {
                chart_answer += data.reasoning_content
                currentRecord.chart_answer = chart_answer
              }
              break
            case 'chart':
              currentRecord.chart = data.content
              break
            case 'datasource':
              if (!_currentChat.value.datasource) {
                _currentChat.value.datasource = data.id
              }
              break
            case 'clarify':
              // MetaDataImprove M1: the pipeline paused — store the payload so
              // ClarifyBlock renders the candidates; the stream then closes
              // with a terminal finish (handled below as 'stop').
              currentRecord.clarify = {
                ...(typeof data.round === 'number' ? { round: data.round } : {}),
                question: data.question,
                candidates: data.candidates,
                max_select: data.max_select,
                ...(data.reason ? { reason: data.reason } : {}),
                ...(Array.isArray(data.suggested_table_ids)
                  ? { suggested_table_ids: data.suggested_table_ids }
                  : {}),
                // values pause: `kind` + `options` must ride along, or
                // ClarifyBlock draws an empty TABLE card until the next reload
                ...(data.kind ? { kind: data.kind } : {}),
                ...(Array.isArray(data.options) ? { options: data.options } : {}),
              }
              currentRecord.clarify_status = 'pending'
              break
            case 'finish':
              sawFinish = true
              // A pending-clarify record is not "done" — emit stop (clears the
              // typing state without triggering recommend questions); the
              // answer resumes this record through answerClarify.
              if (currentRecord.clarify_status === 'pending') {
                emits('stop', currentRecord.id)
              } else {
                // The record object is shared with the parent: the feedback
                // bar and the empty-result tip gate on `finish`, which the
                // live stream never set until a reload.
                currentRecord.finish = true
                emits('finish', currentRecord.id)
              }
              break
          }
          await nextTick()
        }
      }
    }
  }
}

const sendMessage = async () => {
  stopFlag.value = false
  _loading.value = true

  if (index.value < 0) {
    _loading.value = false
    return
  }

  const currentRecord: ChatRecord = _currentChat.value.records[index.value]

  let error: boolean = false
  if (_currentChatId.value === undefined) {
    error = true
  }
  if (error) return

  try {
    _currentChat.value.latest_record_time = new Date()
    _chatList.value.forEach((c: Chat) => {
      if (c.id === _currentChat.value.id) {
        c.latest_record_time = _currentChat.value.latest_record_time
      }
    })

    const controller: AbortController = new AbortController()
    streamController = controller
    const param = {
      question: currentRecord.question,
      chat_id: _currentChatId.value,
    }
    const response = await questionApi.add(param, controller)
    await consumeChatStream(response, currentRecord, controller)
  } catch (error) {
    if (!currentRecord.error) {
      currentRecord.error = ''
    }
    // A stop is the user's own action: say so instead of printing the
    // fetch layer's AbortError as if the answer had failed.
    if (stopFlag.value || (error as { name?: string })?.name === 'AbortError') {
      currentRecord.error = t('chat.stopped_generation')
    } else {
      if (currentRecord.error.trim().length !== 0) {
        currentRecord.error = currentRecord.error + '\n'
      }
      currentRecord.error = currentRecord.error + 'Error:' + error
    }
    console.error('Error:', error)
    emits('error')
  } finally {
    _loading.value = false
  }
}

/** Answer a clarify-paused record (MetaDataImprove M1): resume the SAME
 *  record over SSE. Called by the ClarifyBlock card rendered in this slot. */
const answerClarify = async (body: {
  table_ids?: number[]
  text?: string
  skip?: boolean
  round?: number
  values?: string[]
}) => {
  stopFlag.value = false
  _loading.value = true

  if (index.value < 0) {
    _loading.value = false
    return
  }
  const currentRecord: ChatRecord = _currentChat.value.records[index.value]
  if (!currentRecord.id) {
    _loading.value = false
    return
  }
  // Optimistic settle so the card collapses immediately; the resumed stream
  // re-renders the same record's sql/chart blocks.
  currentRecord.clarify_status = body.skip ? 'skipped' : 'answered'

  try {
    const controller: AbortController = new AbortController()
    streamController = controller
    const response = await chatApi.answerClarify(currentRecord.id, body, controller)
    await consumeChatStream(response, currentRecord, controller)
  } catch (error) {
    // The optimistic settle was wrong (the server rejected the answer before
    // claiming it) — restore the card so the user can retry.
    currentRecord.clarify_status = 'pending'
    if (!currentRecord.error) {
      currentRecord.error = ''
    }
    currentRecord.error = currentRecord.error + 'Error:' + error
    console.error('Error:', error)
    emits('error')
  } finally {
    _loading.value = false
  }
}

const loadingData = ref(false)

function getChatData(recordId?: number) {
  loadingData.value = true
  chatApi
    .get_chart_data(recordId)
    .then((response) => {
      _currentChat.value.records.forEach((record) => {
        if (record.id === recordId) {
          record.data = response
        }
      })
    })
    .finally(() => {
      loadingData.value = false
      emits('scrollBottom')
    })
}

/** The in-flight stream's controller: `stop()` aborts the pending read at
 *  once instead of waiting for the next frame or 15 s keep-alive ping. */
let streamController: AbortController | undefined

function stop() {
  stopFlag.value = true
  streamController?.abort()
  _loading.value = false
  emits('stop')
}

const enableThousandsSeparatorList = ref<Array<string>>([])
const showLabel = ref<boolean>(false)

onBeforeUnmount(() => {
  stop()
})

onMounted(() => {
  if (props.message?.record?.id && props.message?.record?.finish) {
    getChatData(props.message.record.id)
  }
})

defineExpose({ sendMessage, answerClarify, index: () => index.value, stop })
</script>

<template>
  <BaseAnswer v-if="message" :message="message" :reasoning-name="reasoningName" :loading="_loading">
    <ClarifyBlock v-if="message.record?.clarify" :record="message.record" @answer="answerClarify" />
    <!-- amber while the answer is still streaming, neutral once it settles -->
    <el-alert
      v-for="(retry, retryIndex) in sqlRetries"
      :key="retryIndex"
      class="sql-retry"
      :title="retry.msg"
      :type="_loading ? 'warning' : 'info'"
      :closable="false"
      show-icon
    />
    <ChartBlock
      v-model:show-label="showLabel"
      v-model:thousands-separator-list="enableThousandsSeparatorList"
      style="margin-top: 6px"
      :message="message"
      :record-id="recordId"
      :loading-data="loadingData"
    />
    <el-alert
      v-if="dataTruncated"
      class="sql-retry"
      :title="t('chat.data_truncated')"
      type="info"
      :closable="false"
      show-icon
    />
    <!-- 👍 / 👎 once the answer has settled (item 19) -->
    <FeedbackBar
      v-if="message.record?.finish && message.record?.id && !_loading"
      :key="message.record.id"
      :record="message.record"
    />
    <slot></slot>
    <template #tool>
      <slot name="tool"></slot>
    </template>
    <template #footer>
      <slot name="footer"></slot>
    </template>
  </BaseAnswer>
</template>

<style scoped lang="less">
.sql-retry {
  margin-top: 6px;

  // the server line embeds raw driver text: let a long token wrap instead
  // of being clipped inside the alert's overflow-hidden flex content
  :deep(.ed-alert__content) {
    min-width: 0;
  }

  :deep(.ed-alert__title) {
    word-break: break-word;
  }
}
</style>
