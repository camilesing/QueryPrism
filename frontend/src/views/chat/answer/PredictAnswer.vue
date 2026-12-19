<script setup lang="ts">
import BaseAnswer from './BaseAnswer.vue'
import { Chat, chatApi, ChatInfo, type ChatMessage, ChatRecord } from '@/api/chat.ts'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import MdComponent from '@/views/chat/component/MdComponent.vue'
import ChartBlock from '@/views/chat/chat-block/ChartBlock.vue'
const { t } = useI18n()

const props = withDefaults(
  defineProps<{
    recordId?: number
    chatList?: Array<ChatInfo>
    currentChatId?: number
    currentChat?: ChatInfo
    message?: ChatMessage
    loading?: boolean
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
  'scrollBottom',
  'stop',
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
const sendMessage = async () => {
  stopFlag.value = false
  _loading.value = true

  if (index.value < 0) {
    _loading.value = false
    return
  }

  const currentRecord: ChatRecord = _currentChat.value.records[index.value]

  let error: boolean = false
  if (_currentChatId.value === undefined || currentRecord.predict_record_id === undefined) {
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
    const response = await chatApi.predict(currentRecord.predict_record_id, controller)
    // Pre-stream failures (404 record, quota, 401) are plain-text non-2xx
    // bodies — without this check they are read as a stream and discarded.
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(text || `HTTP ${response.status}`)
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8')

    let predict_answer = ''
    let predict_content = ''

    let tempResult = ''

    while (true) {
      if (stopFlag.value) {
        controller.abort()
        _loading.value = false
        break
      }

      const { done, value } = await reader.read()
      if (done) {
        _loading.value = false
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
              data = JSON.parse(str.replace('data:{', '{'))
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
              return
            }

            switch (data.type) {
              case 'id':
                currentRecord.id = data.id
                currentRecord.id = data.id
                break
              case 'info':
                // `kind: 'consistency'` carries the answer-consistency report
                // of the predict prose: keep it on the record for the banner.
                if (data.kind === 'consistency' && data.check) {
                  currentRecord.predict_check = data.check
                } else {
                  console.info(data.msg)
                }
                break
              case 'error':
                currentRecord.error = data.content
                emits('error', currentRecord.id)
                break
              case 'predict-result':
                // reasoning/content events each carry only their own field;
                // appending the missing one would concatenate literal "undefined"
                if (data.reasoning_content) {
                  predict_answer += data.reasoning_content
                  currentRecord.predict = predict_answer
                }
                if (data.content) {
                  predict_content += data.content
                  currentRecord.predict_content = predict_content
                }
                break
              case 'predict-failed':
                emits('error', currentRecord.id)
                break
              case 'predict-success':
                //currentChat.value.records[_index].predict_data = data.content
                getChatPredictData(currentRecord.id)
                emits('finish', currentRecord.id)
                break
              // predict_finish closes the stream; the record itself keeps its
              // finish flag from the Q&A (a failed predict emits error instead)
              case 'predict_finish':
                _loading.value = false
                break
            }
            await nextTick()
          }
        }
      }
    }
  } catch (error) {
    if (!currentRecord.error) {
      currentRecord.error = ''
    }
    if (currentRecord.error.trim().length !== 0) {
      currentRecord.error = currentRecord.error + '\n'
    }
    currentRecord.error = currentRecord.error + 'Error:' + error
    console.error('Error:', error)
    emits('error')
  } finally {
    _loading.value = false
  }
}

const loadingData = ref(false)

function getChatPredictData(recordId?: number) {
  loadingData.value = true
  chatApi
    .get_chart_predict_data(recordId)
    .then((response) => {
      let has = false
      _currentChat.value.records.forEach((record) => {
        if (record.id === recordId) {
          has = true
          record.predict_data = response ?? []

          if (record.predict_data.length > 0) {
            getChatData(recordId)
          } else {
            loadingData.value = false
          }
        }
      })
      if (!has) {
        _loading.value = false
      }
    })
    .catch((e) => {
      loadingData.value = false
      console.error(e)
    })
}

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
 *  once instead of waiting for the next frame or keep-alive ping. */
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
    getChatPredictData(props.message.record.id)
  }
})

defineExpose({ sendMessage, index: () => index.value, chatList: () => _chatList, stop })
</script>

<template>
  <BaseAnswer v-if="message" :message="message" :reasoning-name="['predict']" :loading="_loading">
    <el-alert
      v-if="message.record?.predict_check?.flagged"
      class="sql-retry"
      :title="t('chat.analysis_inconsistent')"
      type="warning"
      :closable="false"
      show-icon
      style="margin-top: 12px"
    />
    <MdComponent :message="message.record?.predict_content" style="margin-top: 12px" />
    <ChartBlock
      v-if="message.record?.predict_data?.length > 0 && message.record?.data"
      v-model:show-label="showLabel"
      v-model:thousands-separator-list="enableThousandsSeparatorList"
      style="margin-top: 12px"
      :record-id="recordId"
      :message="message"
      :loading-data="loadingData"
      is-predict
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

<style scoped lang="less"></style>
