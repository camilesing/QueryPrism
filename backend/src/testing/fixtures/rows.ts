// Shared row builders for unit specs. Each builder returns a complete, valid
// row of its type with neutral defaults and accepts overrides, so specs stop
// re-declaring dsRow()/item()/mockDatasourceRow() per file.
//
// Known limitation: these are mock return values, not a fake database — a
// builder says nothing about what other rows exist or how they relate.
import type { Chat, ChatRecord, User } from '@prisma/client';
import type {
  DatasourceRow,
  FieldRow,
  TableRow,
} from '../../datasource/datasource-snake-mapper';

/** Fixed timestamp so date-dependent output is deterministic. */
export const T0 = new Date('2026-01-02T03:04:05.678Z');

export function aDatasourceRow(
  over: Partial<DatasourceRow> = {},
): DatasourceRow {
  return {
    id: 7,
    name: 'orders db',
    description: 'main warehouse',
    type: 'mysql',
    configuration: 'enc-secret',
    status: 'active',
    tableRelation: null,
    recommendedConfig: null,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

export function aTableRow(over: Partial<TableRow> = {}): TableRow {
  return {
    id: 11,
    datasourceId: 7,
    tableName: 'users',
    tableComment: 'members',
    customComment: null,
    checked: true,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

export function aFieldRow(over: Partial<FieldRow> = {}): FieldRow {
  return {
    id: 21,
    tableId: 11,
    fieldName: 'uid',
    fieldType: 'int',
    fieldComment: 'pk',
    customComment: 'user id',
    isPrimaryKey: true,
    fieldIndex: 0,
    checked: true,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

export function aChatRow(over: Partial<Chat> = {}): Chat {
  return {
    id: 1,
    oid: 1,
    datasourceId: 1,
    engineType: null,
    createBy: 1,
    title: '新对话',
    brief: null,
    origin: 0,
    recommendedQuestion: null,
    chatType: null,
    dsType: null,
    recommendedGenerate: null,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

export function aChatRecordRow(over: Partial<ChatRecord> = {}): ChatRecord {
  return {
    id: 100,
    chatId: 1,
    oid: 1,
    createBy: 1,
    question: '查询所有用户',
    sqlAnswer: null,
    sql: null,
    sqlExecResult: null,
    data: null,
    chartAnswer: null,
    chart: null,
    chartType: null,
    brief: null,
    extractedKeywords: null,
    expandedKeywords: null,
    analysis: null,
    predict: null,
    predictData: null,
    recommendedQuestion: null,
    analysisRecordId: null,
    predictRecordId: null,
    regenerateRecordId: null,
    finish: false,
    error: null,
    clarify: null,
    clarifyAnswer: null,
    clarifyStatus: null,
    clarifyRound: 0,
    analysisThinking: null,
    predictContent: null,
    analysisCheck: null,
    predictCheck: null,
    runTime: 0,
    firstChat: false,
    duration: null,
    totalTokens: null,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

export function aUserRow(over: Partial<User> = {}): User {
  return {
    id: 7,
    account: 'member',
    // bcrypt-shaped placeholder, never a real hash.
    password: '$2b$10$testplaceholderhashxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
    email: 'member@example.com',
    name: 'member',
    oid: 1,
    status: 1,
    origin: 0,
    language: 'zh-CN',
    systemVariables: null,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}
