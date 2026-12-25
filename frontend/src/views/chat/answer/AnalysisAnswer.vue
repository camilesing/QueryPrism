<script setup lang="ts">
import BaseAnswer from './BaseAnswer.vue'
import { Chat, chatApi, ChatInfo, type ChatMessage, ChatRecord } from '@/api/chat.ts'
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import MdComponent from '@/views/chat/component/MdComponent.vue'
const { t } = useI18n()
const props = withDefaults(
  defineProps<{
    chatList?: Array<ChatInfo>
    currentChatId?: number
    currentChat?: ChatInfo
    message?: ChatMessage
    loading?: boolean
  }>(),
  {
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
  if (_currentChatId.value === undefined || currentRecord.analysis_record_id === undefined) {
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
    const response = await chatApi.analysis(currentRecord.analysis_record_id, controller)
    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8')

    let analysis_answer = ''
    let analysis_answer_thinking = ''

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
        tempResult = tempResult.replace(chunk, '')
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
              _loading.value = false
              return
            }

            switch (data.type) {
              case 'id':
                currentRecord.id = data.id
                currentRecord.id = data.id
                break
              case 'info':
                // `kind: 'consistency'` carries the answer-consistency report
                // (a figure in this answer is not in the result rows): keep it
                // on the record so the banner shows live and after reload.
                if (data.kind === 'consistency' && data.check) {
                  currentRecord.analysis_check = data.check
                } else {
                  console.info(data.msg)
                }
                break
              case 'error':
                currentRecord.error = data.content
                emits('error', currentRecord.id)
                break
              case 'analysis-result':
                // `reset` opens a rewrite round (analysis.rewrite_once): the
                // text collected so far is replaced by what follows.
                if (data.reset) {
                  analysis_answer = ''
                  analysis_answer_thinking = ''
                  currentRecord.analysis = ''
                  currentRecord.analysis_thinking = ''
                  currentRecord.analysis_check = null
                  break
                }
                // reasoning/content events each carry only their own field;
                // appending the missing one would concatenate literal "undefined"
                if (data.content) {
                  analysis_answer += data.content
                  currentRecord.analysis = analysis_answer
                }
                if (data.reasoning_content) {
                  analysis_answer_thinking += data.reasoning_content
                  currentRecord.analysis_thinking = analysis_answer_thinking
                }
                break
              case 'analysis_finish':
                emits('finish', currentRecord.id)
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
function stop() {
  stopFlag.value = true
  _loading.value = false
  emits('stop')
}

onBeforeUnmount(() => {
  stop()
})
defineExpose({ sendMessage, index: () => index.value, chatList: () => _chatList.value, stop })
</script>

<template>
  <BaseAnswer
    v-if="message"
    :message="message"
    :reasoning-name="['analysis_thinking']"
    :loading="_loading"
  >
    <el-alert
      v-if="message.record?.analysis_check?.flagged"
      class="sql-retry"
      :title="t('chat.analysis_inconsistent')"
      type="warning"
      :closable="false"
      show-icon
      style="margin-top: 12px"
    />
    <MdComponent :message="message.record?.analysis" style="margin-top: 12px" />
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
