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

export function apiUrl(path: string): string {
  const base = new URL('/assessment/', window.location.origin);
  return new URL(path.replace(/^\//, ''), base).toString();
}

type RequestOptions = { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown; silent401?: boolean; signal?: AbortSignal };

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, silent401 = false, signal } = options;
  let response: Response;
  try {
    response = await fetch(apiUrl(path), {
      method,
      credentials: 'same-origin',
      // P0-1：GET 一律 no-store，防止长驻标签页/回前台命中旧缓存（沿用既有签名与错误透传逻辑）
      ...(method === 'GET' ? { cache: 'no-store' as RequestCache } : {}),
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(signal ? { signal } : {})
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
  ManagerReportsOverview, MarketingBenchmark, MarketingBootstrap, MarketingComment, MarketingCommentListResponse,
  MarketingAiBreakdownResponse, MarketingKnowledge, MarketingScoringConfig, MarketingTask, MarketingTaskDraftResponse, MarketingTemplate, MarketingTopic,
  MeetingDetailResponse, MeetingVisibility, MeetingVisibilityResult, MeetingsResponse,
  TaskMutateResult, TasksResponse, TaskSubmitResult, TaskVisibility,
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
    api.post<TaskMutateResult>(`/api/tasks/${encodeURIComponent(id)}/review`, payload),
  meetings: (filter?: 'all' | 'team' | 'director_only') => {
    const query = filter ? `?filter=${encodeURIComponent(filter)}` : '';
    return api.get<MeetingsResponse>(`/api/tasks/meetings${query}`);
  },
  meetingDetail: (noteId: string) =>
    api.get<MeetingDetailResponse>(`/api/tasks/meetings/${encodeURIComponent(noteId)}`),
  setMeetingVisibility: (noteId: string, visibility: MeetingVisibility, version?: string) =>
    api.patch<MeetingVisibilityResult>(`/api/tasks/meetings/${encodeURIComponent(noteId)}`, {
      action: 'set_visibility',
      visibility,
      ...(version ? { version } : {})
    })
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

export const marketingApi = {
  bootstrap: () => api.get<MarketingBootstrap>('/api/marketing/bootstrap'),
  createTopic: (payload: Record<string, unknown>) => api.post<{ topic: MarketingTopic; deduped: boolean }>('/api/marketing/topics', payload),
  updateTopic: (id: string, payload: Record<string, unknown>) => api.patch<{ topic: MarketingTopic }>(`/api/marketing/topics/${encodeURIComponent(id)}`, payload),
  shareTopic: (id: string, shared: boolean) =>
    api.post<{ topic: MarketingTopic; shared: boolean; templateIds: string[]; templatesUpdated: number }>(`/api/marketing/topics/${encodeURIComponent(id)}/share`, { shared }),
  aiBreakdown: (topicId: string, payload: { fallback?: boolean; regenerate?: boolean; manualTranscript?: string; targetBusinessLine?: import('./types').MarketingBusinessLine } = {}) =>
    api.post<MarketingAiBreakdownResponse>(`/api/marketing/topics/${encodeURIComponent(topicId)}/ai-breakdown`, payload),
  generateTaskDraft: (topicId: string, payload: { department: string; due_date?: string; channel_code: string; template_id?: string; request_id?: string }) =>
    api.post<MarketingTaskDraftResponse>(`/api/marketing/topics/${encodeURIComponent(topicId)}/generate-task-draft`, payload),
  createBenchmark: (payload: Record<string, unknown>) => api.post<{ benchmark: MarketingBenchmark }>('/api/marketing/benchmarks', payload),
  updateBenchmark: (id: string, payload: Record<string, unknown>) => api.patch<{ benchmark: MarketingBenchmark }>(`/api/marketing/benchmarks/${encodeURIComponent(id)}`, payload),
  createTemplate: (payload: Record<string, unknown>) => api.post<{ template: MarketingTemplate }>('/api/marketing/templates', payload),
  updateTemplate: (id: string, payload: Record<string, unknown>) => api.patch<{ template: MarketingTemplate }>(`/api/marketing/templates/${encodeURIComponent(id)}`, payload),
  createKnowledge: (payload: Record<string, unknown>) => api.post<{ knowledge: MarketingKnowledge }>('/api/marketing/knowledge', payload),
  updateKnowledge: (id: string, payload: Record<string, unknown>) => api.patch<{ knowledge: MarketingKnowledge }>(`/api/marketing/knowledge/${encodeURIComponent(id)}`, payload),
  createTask: (payload: Record<string, unknown>) => api.post<{ task: MarketingTask }>('/api/marketing/tasks', payload),
  updateTask: (id: string, payload: Record<string, unknown>) => api.patch<{ task: MarketingTask }>(`/api/marketing/tasks/${encodeURIComponent(id)}`, payload),
  submitTask: (id: string, payload: { submitNote: string; evidence: string }) => api.post<{ ok: boolean; task: MarketingTask }>(`/api/marketing/tasks/${encodeURIComponent(id)}/submit`, payload),
  reviewTask: (id: string, payload: { decision: 'approve' | 'reject'; reviewNote: string }) => api.post<{ ok: boolean; task: MarketingTask }>(`/api/marketing/tasks/${encodeURIComponent(id)}/review`, payload),
  addComment: (payload: { target_type: string; target_id: string; body: string }) => api.post<{ comment: MarketingComment }>('/api/marketing/comments', payload),
  listComments: (targetType: string, targetId: string) =>
    api.get<MarketingCommentListResponse>(`/api/marketing/comments?target_type=${encodeURIComponent(targetType)}&target_id=${encodeURIComponent(targetId)}`),
  updateScoringConfig: (payload: Record<string, unknown>) => api.patch<{ config: MarketingScoringConfig }>('/api/marketing/scoring-config', payload),
  createChannel: (payload: Record<string, unknown>) => api.post<{ channel: import('./types').MarketingChannel }>('/api/marketing/channels', payload),
  updateChannel: (code: string, payload: Record<string, unknown>) => api.patch<{ channel: import('./types').MarketingChannel }>(`/api/marketing/channels/${encodeURIComponent(code)}`, payload),
  exportUrl: (resource: string, format: 'csv' | 'json') =>
    apiUrl(`/api/marketing/export?resource=${encodeURIComponent(resource)}&format=${encodeURIComponent(format)}`)
};

/** 我的抖音收藏：仅操作当前登录人自己的 slot（服务端按 actor 手机号映射，不接受客户端指定他人 slot） */
export const douyinApi = {
  status: () => api.get<import('./types').MarketingDouyinStatus>('/api/marketing/douyin/status'),
  bindBegin: () => api.post<import('./types').MarketingDouyinBindBegin>('/api/marketing/douyin/bind/begin', {}),
  bindComplete: () => api.post<import('./types').MarketingDouyinBindComplete>('/api/marketing/douyin/bind/complete', {}),
  syncFavorites: () => api.post<import('./types').MarketingDouyinSyncResult>('/api/marketing/douyin/favorites/sync', {})
};

/** 模块 4 · CRM 客户公海（员工端 / 管理看板 / 合成批次导入；服务端强制硬脱敏与权限隔离） */
export const crmPoolApi = {
  bootstrap: () => api.get<import('./types').CrmPoolBootstrap>('/api/crm-pool/bootstrap'),
  pool: (query: { page?: number; pageSize?: number; source?: string; search?: string; status?: string } = {}) => {
    const params = new URLSearchParams();
    if (query.page) params.set('page', String(query.page));
    if (query.pageSize) params.set('pageSize', String(query.pageSize));
    if (query.source) params.set('source', query.source);
    if (query.search) params.set('search', query.search);
    if (query.status) params.set('status', query.status);
    const suffix = params.toString();
    return api.get<import('./types').CrmPoolPageResponse>(`/api/crm-pool/pool${suffix ? `?${suffix}` : ''}`);
  },
  lead: (id: string, query: { followupsPage?: number; followupLimit?: number; followupOffset?: number; signal?: AbortSignal } = {}) => {
    const params = new URLSearchParams();
    if (query.followupsPage !== undefined) params.set('followupsPage', String(query.followupsPage));
    if (query.followupLimit !== undefined) params.set('followupLimit', String(query.followupLimit));
    if (query.followupOffset !== undefined) params.set('followupOffset', String(query.followupOffset));
    const suffix = params.toString();
    return api.get<import('./types').CrmPoolLeadDetail>(
      `/api/crm-pool/leads/${encodeURIComponent(id)}${suffix ? `?${suffix}` : ''}`,
      query.signal ? { signal: query.signal } : {}
    );
  },
  claim: (id: string) => api.post<import('./types').CrmPoolLeadDetail>(`/api/crm-pool/leads/${encodeURIComponent(id)}/claim`, {}),
  followup: (id: string, payload: Record<string, unknown> & { expectedUpdatedAt?: string | null }) =>
    api.post<{ lead: { updated_at: string | null }; followupId: string; kind: 'followup' | 'appointment' }>(`/api/crm-pool/leads/${encodeURIComponent(id)}/followups`, payload),
  appointment: (id: string, payload: Record<string, unknown> & { expectedUpdatedAt?: string | null }) =>
    api.post<{ lead: { updated_at: string | null }; followupId: string; kind: 'followup' | 'appointment' }>(`/api/crm-pool/leads/${encodeURIComponent(id)}/appointment`, payload),
  returnLead: (id: string, reason: string) =>
    api.post<import('./types').CrmPoolLeadDetail>(`/api/crm-pool/leads/${encodeURIComponent(id)}/return`, { reason }),
  stopLead: (id: string, reason: string) =>
    api.post<import('./types').CrmPoolLeadDetail>(`/api/crm-pool/leads/${encodeURIComponent(id)}/stop`, { reason }),
  convertLead: (id: string, note = '') =>
    api.post<import('./types').CrmPoolLeadDetail>(`/api/crm-pool/leads/${encodeURIComponent(id)}/convert`, { note }),
  transferLead: (id: string, payload: { toOwnerId: string; toOwnerName?: string; note?: string }) =>
    api.post<import('./types').CrmPoolLeadDetail>(`/api/crm-pool/leads/${encodeURIComponent(id)}/transfer`, payload),
  adminReturnLead: (id: string, note = '') =>
    api.post<import('./types').CrmPoolLeadDetail>(`/api/crm-pool/leads/${encodeURIComponent(id)}/admin-return`, { note }),
  adminOverview: () => api.get<import('./types').CrmPoolAdminOverview>('/api/crm-pool/admin/overview'),
  ownerReturnAll: (ownerId: string, note = '') =>
    api.post<{ owner_id: string; affected: number; leadIds: string[]; action: string }>(`/api/crm-pool/admin/owners/${encodeURIComponent(ownerId)}/return-all`, { note }),
  ownerTransferAll: (ownerId: string, payload: { toOwnerId: string; toOwnerName?: string; note?: string }) =>
    api.post<{ from_owner_id: string; to_owner_id: string; to_owner_name: string; affected: number; leadIds: string[]; action: string }>(`/api/crm-pool/admin/owners/${encodeURIComponent(ownerId)}/transfer-all`, payload),
  recycle: () => api.post<{ recycled: number; leadIds: string[] }>('/api/crm-pool/admin/recycle', {}),
  syntheticFixture: () => api.get<{ batchId: string; sourceName: string; rows: Record<string, unknown>[] }>('/api/crm-pool/admin/import/synthetic-fixture'),
  importPrecheck: (payload: import('./types').CrmPoolImportBatchPayload) =>
    api.post<import('./types').CrmPoolImportReport>('/api/crm-pool/import/precheck', payload),
  importCommit: (payload: import('./types').CrmPoolImportBatchPayload) =>
    api.post<import('./types').CrmPoolImportCommitResult>('/api/crm-pool/import/commit', payload),
  importRollback: (batchId: string) =>
    api.post<import('./types').CrmPoolImportRollbackResult>('/api/crm-pool/import/rollback', { batchId })
};
