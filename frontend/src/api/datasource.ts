import { request } from '@/utils/request'

export const datasourceApi = {
  check: (data: any) => request.post('/datasource/check', data),
  check_by_id: (id: any) => request.get(`/datasource/check/${id}`),
  relationGet: (id: any) => request.post(`/table_relation/get/${id}`),
  relationSuggest: (dsId: number) => request.post(`/table_relation/suggest/${dsId}`),
  relationSave: (dsId: any, data: any) => request.post(`/table_relation/save/${dsId}`, data),
  relationVersions: (dsId: number, currentPage = 1, pageSize = 20) =>
    request.post(
      `/table_relation/versions/${dsId}?current_page=${currentPage}&page_size=${pageSize}`
    ),
  relationRestore: (dsId: number, version: number) =>
    request.post(`/table_relation/restore/${dsId}/${version}`),
  relationCompare: (dsId: number, fromVersion: number, toVersion?: number) =>
    request.post(`/table_relation/compare/${dsId}`, {
      from_version: fromVersion,
      ...(toVersion !== undefined ? { to_version: toVersion } : {}),
    }),
  add: (data: any) => request.post('/datasource/add', data),
  importToDb: (data: any) => request.post('/datasource/importToDb', data),
  list: () => request.get('/datasource/list'),
  update: (data: any) => request.post('/datasource/update', data),
  // Names travel in the path: encode them, or a "/", "#" or "%" in a
  // datasource or table name breaks the route (or the server's decoding).
  delete: (id: number, name: string) =>
    request.post(`/datasource/delete/${id}/${encodeURIComponent(name)}`),
  getTables: (id: number) => request.post(`/datasource/getTables/${id}`),
  getTablesByConf: (data: any) => request.post('/datasource/getTablesByConf', data),
  getFields: (id: number, table_name: string) =>
    request.post(`/datasource/getFields/${id}/${encodeURIComponent(table_name)}`),
  execSql: (id: number | string, sql: string) =>
    request.post(`/datasource/execSql/${id}`, { sql: sql }),
  chooseTables: (id: number, data: any) => request.post(`/datasource/chooseTables/${id}`, data),
  tableList: (id: number) => request.post(`/datasource/tableList/${id}`),
  fieldList: (id: number, data = { fieldName: '' }) =>
    request.post(`/datasource/fieldList/${id}`, data),
  edit: (data: any) => request.post('/datasource/editLocalComment', data),
  previewData: (id: number, data: any) => request.post(`/datasource/previewData/${id}`, data),
  saveTable: (data: any) => request.post('/datasource/editTable', data),
  saveField: (data: any) => request.post('/datasource/editField', data),
  getDs: (id: number) => request.post(`/datasource/get/${id}`),
  cancelRequests: () => request.cancelRequests(),
  getSchema: (data: any) => request.post('/datasource/getSchemaByConf', data),
  syncFields: (id: number) => request.post(`/datasource/syncFields/${id}`),
  exportDsSchema: (id: any) =>
    request.get(`/datasource/exportDsSchema/${id}`, {
      responseType: 'blob',
      requestOptions: { customError: true },
    }),
}
