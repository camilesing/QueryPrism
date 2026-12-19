import { request } from '@/utils/request'

export const dashboardApi = {
  list_resource: (params: any) => request.post('/dashboard/list_resource', params),
  load_resource: (params: any) => request.post('/dashboard/load_resource', params),
  create_resource: (params: any) => request.post('/dashboard/create_resource', params),
  update_resource: (params: any) => request.post('/dashboard/update_resource', params),
  create_canvas: (params: any) => request.post('/dashboard/create_canvas', params),
  update_canvas: (params: any) => request.post('/dashboard/update_canvas', params),
  check_name: (params: any) => request.post('/dashboard/check_name', params),
  delete_resource: (params: any) =>
    request.delete(`/dashboard/delete_resource/${params.id}/${params.name}`, params),
  // The move target travels in the BODY (the backend reads body.pid); the
  // params object used to be spread into the axios config instead, so every
  // move reached the server without a pid and landed in the root folder.
  move_resource: (params: any) =>
    request.delete(`/dashboard/move_resource/${params.id}`, { data: { pid: params.pid } }),
}
