import { request } from '@/utils/request'
import { getDate } from '@/utils/utils.ts'
import { i18n } from '@/i18n'

const { t } = i18n.global

export const questionApi = {
  add: (data: any, controller?: AbortController) =>
    request.fetchStream('/chat/question', data, controller),
}

export interface ChatMessage {
  role: 'user' | 'assistant'
  create_time?: Date | string
  content?: string | number
  record?: ChatRecord
  isTyping?: boolean
  first_chat?: boolean
  recommended_question?: string
  index: number
}

/** SQL retry loop: one `sql-retry` SSE frame of the live stream. */
export interface SqlRetryNotice {
  round: number
  max_rounds: number
  stage: string
  /** Registered pipeline gate that rejected the round (pipeline-gates id). */
  gate_id: string
  error: string
  msg: string
}

/** Answer-consistency report (backend chat/answer-consistency.ts): the
 *  headline figure of an analysis / predict text checked against the query
 *  result rows. Persisted on the record and carried live by the `info` frame
 *  of kind `consistency`; `flagged` drives the "trust the table" banner. */
export interface ConsistencyReport {
  version: 1
  kind: 'analysis' | 'predict'
  headline: { raw: string; value: number; percent: boolean } | null
  pool: { cells: number; column_sums: number; truncated: boolean }
  matched: { by: 'cell' | 'column_sum'; value: number } | null
  refusal_with_data: boolean
  flagged: boolean
  reasons: Array<'headline_mismatch' | 'refused_with_data'>
  /** The final text came from the `analysis.rewrite_once` round. */
  rewritten?: boolean
}

/** Answer feedback (item 19): 👍 / 👎 on a record — the two counts plus the
 *  caller's own verdict (null when they have not voted). */
export interface ChatFeedbackView {
  up: number
  down: number
  mine: { rating: 1 | -1; comment: string | null } | null
}

export class ChatRecord {
  id?: number
  chat_id?: number
  create_time?: Date | string
  finish_time?: Date | string
  question?: string
  sql_answer?: string
  sql?: string
  datasource?: number
  data?: string | any
  chart_answer?: string
  chart?: string
  analysis?: string
  analysis_thinking?: string
  /** Answer-consistency report of the analysis (null: never produced). */
  analysis_check?: ConsistencyReport | null
  predict?: string
  predict_content?: string
  predict_check?: ConsistencyReport | null
  predict_data?: string | any
  finish?: boolean = false
  error?: string
  run_time: number = 0
  first_chat: boolean = false
  recommended_question?: string
  analysis_record_id?: number
  predict_record_id?: number
  regenerate_record_id?: number
  duration?: number
  total_tokens?: number
  /** Clarify round (MetaDataImprove M1): clarify = {round, question, candidates:
   *  [{table_id, table_name, comment}], max_select}; clarify_answer = {table_ids?,
   *  table_names?, text?, texts?, skip?} (texts accumulates supplements across
   *  rounds); clarify_status = pending | answered | skipped. `round` is the
   *  pause token and must be sent back when answering. */
  clarify?: any
  clarify_answer?: any
  clarify_status?: string
  /** SQL retry loop: the `sql-retry` frames of the live stream, newest last.
   *  In memory only (never persisted) — gone after a reload; the retry trail
   *  then lives in the execution details (one log row per round). */
  sql_retries?: SqlRetryNotice[]
  /** 👍 / 👎 view of this record for the caller. The chat detail routes attach
   *  it to every record (one grouped query per chat); a record built from the
   *  live stream has none yet and the FeedbackBar asks for it once. */
  feedback?: ChatFeedbackView | null

  constructor()
  constructor(
    id: number,
    chat_id: number,
    create_time: Date | string,
    finish_time: Date | string | undefined,
    question: string,
    sql_answer: string | undefined,
    sql: string | undefined,
    datasource: number | undefined,
    data: string | any | undefined,
    chart_answer: string | undefined,
    chart: string | undefined,
    analysis: string | undefined,
    analysis_thinking: string | undefined,
    predict: string | undefined,
    predict_content: string | undefined,
    predict_data: string | any | undefined,
    finish: boolean,
    error: string | undefined,
    run_time: number,
    first_chat: boolean,
    recommended_question: string | undefined,
    analysis_record_id: number | undefined,
    predict_record_id: number | undefined,
    regenerate_record_id: number | undefined,
    duration: number | undefined,
    total_tokens: number | undefined
  )
  constructor(
    id?: number,
    chat_id?: number,
    create_time?: Date | string,
    finish_time?: Date | string,
    question?: string,
    sql_answer?: string,
    sql?: string,
    datasource?: number | undefined,
    data?: string | any,
    chart_answer?: string,
    chart?: string,
    analysis?: string,
    analysis_thinking?: string,
    predict?: string,
    predict_content?: string,
    predict_data?: string | any,
    finish?: boolean,
    error?: string,
    run_time?: number,
    first_chat?: boolean,
    recommended_question?: string,
    analysis_record_id?: number,
    predict_record_id?: number,
    regenerate_record_id?: number,
    duration?: number,
    total_tokens?: number
  ) {
    this.id = id
    this.chat_id = chat_id
    this.create_time = getDate(create_time)
    this.finish_time = getDate(finish_time)
    this.question = question
    this.sql_answer = sql_answer
    this.sql = sql
    this.datasource = datasource
    this.data = data
    this.chart_answer = chart_answer
    this.chart = chart
    this.analysis = analysis
    this.analysis_thinking = analysis_thinking
    this.predict = predict
    this.predict_content = predict_content
    this.predict_data = predict_data
    this.finish = !!finish
    this.error = error
    this.run_time = run_time ?? 0
    this.first_chat = !!first_chat
    this.recommended_question = recommended_question
    this.analysis_record_id = analysis_record_id
    this.predict_record_id = predict_record_id
    this.regenerate_record_id = regenerate_record_id
    this.duration = duration
    this.total_tokens = total_tokens
  }
}

export class Chat {
  id?: number
  create_time?: Date | string
  latest_record_time?: Date | string
  create_by?: number
  brief?: string
  chat_type?: string
  datasource?: number
  engine_type?: string
  ds_type?: string
  recommended_question?: string | undefined
  recommended_generate?: boolean | undefined

  constructor()
  constructor(
    id: number,
    create_time: Date | string,
    latest_record_time: Date | string,
    create_by: number,
    brief: string,
    chat_type: string,
    datasource: number,
    engine_type: string
  )
  constructor(
    id?: number,
    create_time?: Date | string,
    latest_record_time?: Date | string,
    create_by?: number,
    brief?: string,
    chat_type?: string,
    datasource?: number,
    engine_type?: string
  ) {
    this.id = id
    this.create_time = getDate(create_time)
    this.latest_record_time = getDate(latest_record_time ?? create_time)
    this.create_by = create_by
    this.brief = brief
    this.chat_type = chat_type
    this.datasource = datasource
    this.engine_type = engine_type
  }
}

export class ChatInfo extends Chat {
  datasource_name?: string
  datasource_exists: boolean = true
  records: Array<ChatRecord> = []

  constructor()
  constructor(chat: Chat)
  constructor(
    id: number,
    create_time: Date | string,
    latest_record_time: Date | string,
    create_by: number,
    brief: string,
    chat_type: string,
    datasource: number,
    engine_type: string,
    ds_type: string,
    datasource_name: string,
    datasource_exists: boolean,
    records: Array<ChatRecord>,
    recommended_question?: string | undefined,
    recommended_generate?: boolean | undefined
  )
  constructor(
    param1?: number | Chat,
    create_time?: Date | string,
    latest_record_time?: Date | string,
    create_by?: number,
    brief?: string,
    chat_type?: string,
    datasource?: number,
    engine_type?: string,
    ds_type?: string,
    datasource_name?: string,
    datasource_exists: boolean = true,
    records: Array<ChatRecord> = [],
    recommended_question?: string | undefined,
    recommended_generate?: boolean | undefined
  ) {
    super()
    if (param1 !== undefined) {
      if (param1 instanceof Chat) {
        this.id = param1.id
        this.create_time = getDate(param1.create_time)
        this.latest_record_time = getDate(param1.latest_record_time ?? param1.create_time)
        this.create_by = param1.create_by
        this.brief = param1.brief
        this.chat_type = param1.chat_type
        this.datasource = param1.datasource
        this.engine_type = param1.engine_type
        this.ds_type = param1.ds_type
        this.recommended_question = recommended_question
        this.recommended_generate = recommended_generate
      } else {
        this.id = param1
        this.create_time = getDate(create_time)
        this.latest_record_time = getDate(latest_record_time ?? create_time)
        this.create_by = create_by
        this.brief = brief
        this.chat_type = chat_type
        this.datasource = datasource
        this.engine_type = engine_type
        this.ds_type = ds_type
        this.recommended_question = recommended_question
        this.recommended_generate = recommended_generate
      }
    }
    this.datasource_name = datasource_name
    this.datasource_exists = datasource_exists
    this.records = records
  }
}

const toChatRecord = (data?: any): ChatRecord | undefined => {
  if (!data) {
    return undefined
  }
  const record = new ChatRecord(
    data.id,
    data.chat_id,
    data.create_time,
    data.finish_time,
    data.question,
    data.sql_answer,
    data.sql,
    data.datasource,
    data.data,
    data.chart_answer,
    data.chart,
    data.analysis,
    data.analysis_thinking,
    data.predict,
    data.predict_content,
    data.predict_data,
    data.finish,
    data.error,
    data.run_time,
    data.first_chat,
    data.recommended_question,
    data.analysis_record_id,
    data.predict_record_id,
    data.regenerate_record_id,
    data.duration,
    data.total_tokens
  )
  record.clarify = data.clarify
  record.clarify_answer = data.clarify_answer
  record.clarify_status = data.clarify_status
  record.analysis_check = data.analysis_check ?? null
  record.predict_check = data.predict_check ?? null
  record.feedback = data.feedback ?? null
  return record
}
const toChatRecordList = (list: any = []): ChatRecord[] => {
  const records: Array<ChatRecord> = []
  for (let i = 0; i < list.length; i++) {
    const record = toChatRecord(list[i])
    if (record) {
      records.push(record)
    }
  }
  return records
}

export class ChatLogHistoryItem {
  start_time?: Date | string
  finish_time?: Date | string
  duration?: number | undefined
  total_tokens?: number | undefined
  operate?: string | undefined
  operate_key?: string | undefined
  local_operation?: boolean | undefined
  error?: boolean | undefined
  /** Rejected SQL round: gate id + localized error (absent otherwise). */
  gate_id?: string | undefined
  gate_error?: string | undefined
  /** Answer-consistency report of an ANALYSIS / PREDICT_DATA step (null on
   *  other steps and on rows written before the check existed). */
  consistency?: ConsistencyReport | null
  message?: any

  constructor()
  constructor(
    start_time: Date | string,
    finish_time: Date | string,
    duration: number | undefined,
    total_tokens: number | undefined,
    operate: string | undefined,
    local_operation: boolean | undefined,
    error: boolean | undefined,
    message: any | undefined
  )
  constructor(
    start_time?: Date | string,
    finish_time?: Date | string,
    duration?: number | undefined,
    total_tokens?: number | undefined,
    operate?: string | undefined,
    local_operation?: boolean | undefined,
    error?: boolean | undefined,
    message?: any | undefined
  ) {
    this.start_time = getDate(start_time)
    this.finish_time = getDate(finish_time)
    this.duration = duration
    this.total_tokens = total_tokens
    this.operate_key = operate
    this.operate = t('chat.log.' + operate)
    this.local_operation = !!local_operation
    this.error = !!error
    this.message = message
  }
}

export class ChatLogHistory {
  start_time?: Date | string
  finish_time?: Date | string
  duration?: number | undefined
  total_tokens?: number | undefined
  steps?: Array<ChatLogHistoryItem> | undefined

  constructor()
  constructor(
    start_time: Date | string,
    finish_time: Date | string,
    duration: number | undefined,
    total_tokens: number | undefined,
    steps: Array<ChatLogHistoryItem> | undefined
  )
  constructor(
    start_time?: Date | string,
    finish_time?: Date | string,
    duration?: number | undefined,
    total_tokens?: number | undefined,
    steps?: Array<ChatLogHistoryItem> | undefined
  ) {
    this.start_time = getDate(start_time)
    this.finish_time = getDate(finish_time)
    this.duration = duration
    this.total_tokens = total_tokens
    this.steps = steps ? steps : []
  }
}

const toChatLogHistoryItem = (data?: any): any | undefined => {
  if (!data) {
    return undefined
  }
  const item = new ChatLogHistoryItem(
    data.start_time,
    data.finish_time,
    data.duration,
    data.total_tokens,
    data.operate,
    data.local_operation,
    data.error,
    data.message
  )
  item.gate_id = data.gate_id ?? undefined
  item.gate_error = data.gate_error ?? undefined
  item.consistency = data.consistency ?? null
  return item
}

const toChatLogHistoryItemList = (list: any = []): ChatLogHistoryItem[] => {
  const records: Array<ChatLogHistoryItem> = []
  for (let i = 0; i < list.length; i++) {
    const record = toChatLogHistoryItem(list[i])
    if (record) {
      records.push(record)
    }
  }
  return records
}

export const chatApi = {
  toChatInfo: (data?: any): ChatInfo | undefined => {
    if (!data) {
      return undefined
    }
    return new ChatInfo(
      data.id,
      data.create_time,
      data.latest_record_time,
      data.create_by,
      data.brief,
      data.chat_type,
      data.datasource,
      data.engine_type,
      data.ds_type,
      data.datasource_name,
      data.datasource_exists,
      toChatRecordList(data.records),
      data.recommended_question,
      data.recommended_generate
    )
  },
  toChatInfoList: (list: any[] = []): ChatInfo[] => {
    const infos: Array<ChatInfo> = []
    for (let i = 0; i < list.length; i++) {
      const chatInfo = chatApi.toChatInfo(list[i])
      if (chatInfo) {
        infos.push(chatInfo)
      }
    }
    return infos
  },
  toChatLogHistory: (data?: any): ChatLogHistory | undefined => {
    if (!data) {
      return undefined
    }
    return new ChatLogHistory(
      data.start_time,
      data.finish_time,
      data.duration,
      data.total_tokens,
      toChatLogHistoryItemList(data.steps)
    )
  },
  list: (): Promise<Array<ChatInfo>> => {
    return request.get('/chat/list')
  },
  get: (id: number): Promise<ChatInfo> => {
    return request.get(`/chat/${id}`)
  },
  get_with_Data: (id: number): Promise<ChatInfo> => {
    return request.get(`/chat/${id}/with_data`)
  },
  get_chart_data: (record_id?: number): Promise<any> => {
    return request.get(`/chat/record/${record_id}/data`)
  },
  get_chart_predict_data: (record_id?: number): Promise<any> => {
    return request.get(`/chat/record/${record_id}/predict_data`)
  },
  get_chart_log_history: (record_id?: number): Promise<any> => {
    return request.get(`/chat/record/${record_id}/log`)
  },
  get_chart_usage: (record_id?: number): Promise<any> => {
    return request.get(`/chat/record/${record_id}/usage`)
  },
  startChat: (data: any): Promise<ChatInfo> => {
    return request.post('/chat/start', data)
  },
  startAssistantChat: (data?: any): Promise<ChatInfo> => {
    return request.post('/chat/assistant/start', Object.assign({ origin: 2 }, data))
  },
  renameChat: (chat_id: number | undefined, brief: string): Promise<string> => {
    return request.post('/chat/rename', { id: chat_id, brief: brief })
  },
  deleteChat: (id: number | undefined, brief: any): Promise<string> => {
    return request.delete(`/chat/${id}`, { data: { id: id, brief: brief } })
  },
  analysis: (record_id: number | undefined, controller?: AbortController) => {
    return request.fetchStream(`/chat/record/${record_id}/analysis`, {}, controller)
  },
  /** Answer a clarify-paused record (MetaDataImprove M1) — resumes the same
   *  record over SSE, so it uses the same streaming consumption path. */
  answerClarify: (
    record_id: number | undefined,
    data: {
      table_ids?: number[]
      text?: string
      skip?: boolean
      round?: number
      /** Values pause (item 18): picked option ids of the pause's `options`. */
      values?: string[]
    },
    controller?: AbortController
  ) => {
    return request.fetchStream(`/chat/record/${record_id}/clarify`, data, controller)
  },
  /** Answer feedback (item 19): read the counts + own verdict, submit or
   *  replace a 👍 / 👎 (comment optional, down votes only), withdraw it. */
  getFeedback: (record_id: number): Promise<ChatFeedbackView> => {
    return request.get(`/chat/record/${record_id}/feedback`)
  },
  submitFeedback: (
    record_id: number,
    data: { rating: 1 | -1; comment?: string }
  ): Promise<ChatFeedbackView> => {
    return request.post(`/chat/record/${record_id}/feedback`, data)
  },
  removeFeedback: (record_id: number): Promise<ChatFeedbackView> => {
    return request.delete(`/chat/record/${record_id}/feedback`)
  },
  /** Restyle (instruction → one LLM round) or re-style (style / type / title)
   *  the chart of a record; the server persists it and returns the chart. */
  recordChartStyle: (
    record_id: number | undefined,
    data: {
      instruction?: string
      style?: object
      type?: string
      title?: string
      model_id?: number
    }
  ): Promise<{ chart: Record<string, unknown> }> => {
    return request.post(`/chat/record/${record_id}/chart-style`, data)
  },
  predict: (record_id: number | undefined, controller?: AbortController) => {
    return request.fetchStream(`/chat/record/${record_id}/predict`, {}, controller)
  },
  recommendQuestions: (
    record_id: number | undefined,
    controller?: AbortController,
    params?: any
  ) => {
    return request.fetchStream(`/chat/recommend_questions/${record_id}${params}`, {}, controller)
  },
  recentQuestions: (datasource_id?: number): Promise<any> => {
    return request.get(`/chat/recent_questions/${datasource_id}`)
  },
  checkLLMModel: () => request.get('/system/aimodel/default', { requestOptions: { silent: true } }),
  export2Excel: (record_id: number | undefined, chat_id: any) =>
    request.get(`/chat/record/${record_id}/excel/export/${chat_id}`, {
      responseType: 'blob',
      requestOptions: { customError: true },
    }),
}
