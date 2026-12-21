/** 统一 fetch 封装：所有请求走相对路径 ./api/...，同一份产物可挂载在任意子路径下 */
export class ApiError extends Error {
  code: string;
  status: number;
  field?: string;
  constructor(message: string, code: string, status: number, field?: string) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.field = field;
  }
}

export const UNAUTHORIZED_EVENT = 'coachmate:unauthorized';

function apiUrl(path: string): string {
  const base = new URL('/assessment/', window.location.origin);
  return new URL(path.replace(/^\//, ''), base).toString();
}

type RequestOptions = { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown; silent401?: boolean };

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, silent401 = false } = options;
  let response: Response;
  try {
    response = await fetch(apiUrl(path), {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch {
    throw new ApiError('网络连接异常，请检查网络后重试', 'NETWORK_ERROR', 0);
  }
  const payload = (await response.json().catch(() => ({}))) as { success?: boolean; data?: T; code?: string; message?: string; field?: string };
  if (!response.ok || payload.success !== true) {
    if (response.status === 401 && !silent401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    throw new ApiError(payload.message || '操作失败，请稍后重试', payload.code || 'ERROR', response.status, payload.field);
  }
  return payload.data as T;
}

import type {
  AdvisorAskContext, AdvisorAskResponse, AdvisorBriefKind, AdvisorJobView, AdvisorLatestResponse,
  ManagerReportsOverview, TaskMutateResult, TasksResponse, TaskSubmitResult, TaskVisibility,
  TvCreateDeviceResponse, TvDeviceItem, TvDevicesResponse, TvSnapshotLite, TvTestCelebrationResponse
} from './types';
import type { PerfSnapshot } from './s4-model';

export const api = {
  get: <T>(path: string, options: Omit<RequestOptions, 'method' | 'body'> = {}) => request<T>(path, { ...options, method: 'GET' }),
  post: <T>(path: string, body?: unknown, options: Omit<RequestOptions, 'method' | 'body'> = {}) => request<T>(path, { ...options, method: 'POST', body }),
  patch: <T>(path: string, body?: unknown, options: Omit<RequestOptions, 'method' | 'body'> = {}) => request<T>(path, { ...options, method: 'PATCH', body }),
  del: <T>(path: string) => request<T>(path, { method: 'DELETE' })
};

export const tasksApi = {
  list: () => api.get<TasksResponse>('/api/tasks'),
  create: (payload: {
    title: string;
    detail?: string;
    assigneeUserIds: string[];
    visibility: TaskVisibility;
    status: 'open' | 'draft';
    dueDate: string | null;
    sourceType?: 'manual' | 'chat';
    sourceTitle?: string;
    sourceDedupeKey?: string;
  }) => api.post<TaskMutateResult>('/api/tasks', payload),
  patch: (id: string, payload: Record<string, unknown>) =>
    api.patch<TaskMutateResult>(`/api/tasks/${encodeURIComponent(id)}`, payload),
  batch: (payload: { action: 'publish'; ids: string[] } | { action: 'discard_meeting'; sourceNoteId?: string | null; sourceTitle?: string }) =>
    api.patch<TaskMutateResult>('/api/tasks/batch', payload),
  submit: (id: string, payload: { submitNote: string; evidence: string }) =>
    api.post<TaskSubmitResult>(`/api/tasks/${encodeURIComponent(id)}/submit`, payload),
  review: (id: string, payload: { decision: 'approve' | 'reject'; reviewNote: string }) =>
    api.post<TaskMutateResult>(`/api/tasks/${encodeURIComponent(id)}/review`, payload)
};

export const managerReportsApi = {
  overview: (date?: string) => {
    const query = date ? `?date=${encodeURIComponent(date)}` : '';
    return api.get<ManagerReportsOverview>(`/api/manager-reports/overview${query}`);
  }
};

export const tvApi = {
  snapshot: () => api.get<TvSnapshotLite>('/api/tv/snapshot'),
  listDevices: () => api.get<TvDevicesResponse>('/api/tv/devices'),
  createDevice: (label: string) => api.post<TvCreateDeviceResponse>('/api/tv/devices', { label }),
  revokeDevice: (id: string) => api.post<{ device: TvDeviceItem }>(`/api/tv/devices/${encodeURIComponent(id)}/revoke`),
  emitTestCelebration: (payload: {
    dept: '会籍部' | '泳训部';
    staffName: string;
    productName: string;
    category: '会籍卡' | '泳训课';
    dealType: 'new' | 'renewal';
    amount: number;
  }) => api.post<TvTestCelebrationResponse>('/api/tv/test-celebration', payload)
};

export const performanceApi = {
  snapshot: (view: 'month' | 'year', range: 'month' | 'week' | 'yesterday') =>
    api.get<PerfSnapshot>(`/api/performance/snapshot?view=${view}&range=${range}`)
};

export const advisorApi = {
  latest: (kind: AdvisorBriefKind) => api.get<AdvisorLatestResponse>(`/api/advisor/briefs/latest?kind=${kind}`),
  ask: (payload: { question: string; context: AdvisorAskContext; idempotencyKey: string }) =>
    api.post<AdvisorAskResponse>('/api/advisor/ask', payload),
  job: (jobId: string) => api.get<AdvisorJobView>(`/api/advisor/jobs/${encodeURIComponent(jobId)}`)
};
