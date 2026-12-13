<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage } from 'element-plus-secondary'
import { chatApi, type ChatFeedbackView, type ChatRecord } from '@/api/chat.ts'

/** 👍 / 👎 on one answer (item 19). Draws the view the chat detail routes
 *  attach to every record (no request per answer); only a record built from
 *  the live stream — no view yet — asks for it, once. Submits or withdraws
 *  the caller's verdict (one per user per record — the server replaces an
 *  earlier verdict, so clicking the active button again removes it), and for
 *  a down vote offers an optional comment (what was wrong). The view every
 *  call returns replaces the local state, so the counts shown next to the
 *  buttons never drift from the server. */
const props = defineProps<{ record: ChatRecord }>()
const { t } = useI18n()

const view = ref<ChatFeedbackView | null>(props.record.feedback ?? null)
const busy = ref(false)
const commentOpen = ref(false)
const comment = ref('')

async function load(): Promise<void> {
  if (!props.record.id) return
  try {
    view.value = await chatApi.getFeedback(props.record.id)
  } catch {
    view.value = null
  }
}
// a loaded conversation already carries every record's view
if (!props.record.feedback) load()

// A regenerated answer keeps the record id but is a new answer: reload the
// view and drop the half-typed comment of the previous one.
watch(
  () => props.record.id,
  () => {
    commentOpen.value = false
    comment.value = ''
    load()
  }
)

const mineRating = computed(() => view.value?.mine?.rating ?? 0)

async function apply(p: Promise<ChatFeedbackView>, thanks?: string): Promise<void> {
  busy.value = true
  try {
    view.value = await p
    if (thanks) ElMessage.success(thanks)
  } catch {
    // the global request handler already surfaced the error
  } finally {
    busy.value = false
  }
}

function up(): void {
  if (busy.value || !props.record.id) return
  commentOpen.value = false
  if (mineRating.value === 1) {
    apply(chatApi.removeFeedback(props.record.id))
    return
  }
  apply(chatApi.submitFeedback(props.record.id, { rating: 1 }), t('chat.feedback_thanks'))
}

function down(): void {
  if (busy.value || !props.record.id) return
  if (mineRating.value === -1) {
    apply(chatApi.removeFeedback(props.record.id))
    return
  }
  commentOpen.value = !commentOpen.value
}

function submitDown(): void {
  if (busy.value || !props.record.id) return
  const text = comment.value.trim()
  commentOpen.value = false
  comment.value = ''
  apply(
    chatApi.submitFeedback(props.record.id, {
      rating: -1,
      comment: text || undefined,
    }),
    t('chat.feedback_thanks')
  )
}
</script>

<template>
  <div v-if="record.id" class="feedback-bar">
    <span class="feedback-label">{{ t('chat.feedback_label') }}</span>
    <button
      type="button"
      class="feedback-btn"
      :class="{ active: mineRating === 1 }"
      :disabled="busy"
      :title="t('chat.feedback_up')"
      @click="up"
    >
      👍
    </button>
    <span v-if="view && view.up > 0" class="feedback-count">{{ view.up }}</span>
    <button
      type="button"
      class="feedback-btn"
      :class="{ active: mineRating === -1 }"
      :disabled="busy"
      :title="t('chat.feedback_down')"
      @click="down"
    >
      👎
    </button>
    <span v-if="view && view.down > 0" class="feedback-count">{{ view.down }}</span>
    <div v-if="commentOpen" class="feedback-comment">
      <el-input
        v-model="comment"
        type="textarea"
        :rows="2"
        maxlength="500"
        :placeholder="t('chat.feedback_comment_placeholder')"
      />
      <el-button type="primary" size="small" :disabled="busy" @click="submitDown">
        {{ t('chat.feedback_submit') }}
      </el-button>
    </div>
    <span v-else-if="mineRating === -1 && view?.mine?.comment" class="feedback-note">
      {{ view.mine.comment }}
    </span>
  </div>
</template>

<style scoped lang="less">
.feedback-bar {
  margin-top: 10px;
  display: flex;
  flex-direction: row;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  line-height: 20px;
  color: rgba(143, 149, 158, 1);

  .feedback-btn {
    width: 28px;
    height: 24px;
    padding: 0;
    border: 1px solid rgba(222, 224, 227, 1);
    border-radius: 4px;
    background: transparent;
    font-size: 14px;
    line-height: 22px;
    cursor: pointer;
    opacity: 0.7;

    &:hover {
      opacity: 1;
    }

    &.active {
      border-color: rgba(51, 112, 255, 1);
      opacity: 1;
    }

    &:disabled {
      cursor: default;
      opacity: 0.5;
    }
  }

  .feedback-count {
    margin-right: 6px;
  }

  .feedback-comment {
    flex-basis: 100%;
    display: flex;
    flex-direction: row;
    align-items: flex-start;
    gap: 8px;
  }

  .feedback-note {
    flex-basis: 100%;
    color: rgba(31, 35, 41, 1);
  }
}
</style>
