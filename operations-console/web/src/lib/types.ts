export type Role = 'admin' | 'coach' | 'manager' | 'marketing';

export interface AuthUser {
  id: string;
  name: string;
  role: Role;
  isAdmin: boolean;
  isManager?: boolean;
  isMarketing?: boolean;
  department?: string;
  departmentLabel?: string;
  phoneMask: string;
  isDefaultPassword: boolean;
  accountRole?: string;
  tasksViewer?: boolean;
  capabilities?: { crmPool: boolean; assessment: boolean; report?: boolean };
}

export interface MeResponse {
  authenticated: boolean;
  user: AuthUser | null;
}

export interface LevelStyle {
  code: string;
  text: string;
  bg: string;
  fg: string;
}

export interface ProjectMeta {
  code: string;
  name: string;
  unit: string | null;
  unitLabel: string;
  inputFormat: string;
  choiceOptions: string[] | null;
  instructions: string;
}

export interface ProjectGroup {
  key: string;
  label: string;
  projects: ProjectMeta[];
}

export interface BatchSummary {
  id: string;
  name: string;
  businessDate: string;
  projectIds: string[];
  studentCount: number;
  scope: { type: 'all' | 'coaches'; coachIds: string[] };
  ownerCoachId: string;
  ownerCoachName: string;
  status: string;
  createdAt: string;
}

export interface EntryRow {
  id: string;
  studentId: string;
  projectId: string;
  projectName: string;
  unitLabel: string;
  attemptNo: number;
  status: 'measured' | 'unable' | 'skipped';
  value: number | string | null;
  displayValue: string;
  note: string;
  measuredBy: string;
  updatedAt: string;
}

export interface StudentProgressRow {
  studentId: string;
  studentName: string;
  coachId: string;
  coachName: string;
  level: string;
  levelText: string;
  birthDate?: string;
  age?: number | null;
  totalProjects: number;
  measuredProjects: number;
  explainedProjects: number;
  pendingProjects: number;
  missingWithReason: boolean;
  status: 'complete' | 'partial' | 'explained' | 'untested';
  lastMeasuredAt: string | null;
}

export interface ProjectStat {
  projectId: string;
  projectName: string;
  unit: string | null;
  total: number;
  measured: number;
  explained: number;
  pending: number;
  progress: number;
}

export interface CoachStat {
  coachId: string;
  coachName: string;
  total: number;
  tested: number;
  complete: number;
  missingWithReason: number;
}

export interface BatchDetail {
  batch: {
    id: string;
    name: string;
    businessDate: string;
    projectIds: string[];
    studentIds: string[];
    studentCount: number;
    totalEntries: number;
    scope: { type: 'all' | 'coaches'; coachIds: string[] };
    ownerCoachId: string;
    ownerCoachName: string;
    status: string;
    createdAt: string;
    canDelete: boolean;
    isLegacy: boolean;
  };
  stats: {
    overview: {
      totalStudents: number;
      tested: number;
      complete: number;
      partial: number;
      untested: number;
      explainedOnly: number;
      missingWithReason: number;
      totalEntries: number;
    };
    byProject: ProjectStat[];
    byCoach: CoachStat[];
    students: StudentProgressRow[];
    latestEntries: EntryRow[];
    progressPercent: number;
  };
  projects: ProjectMeta[];
  includeCoachBreakdown: boolean;
}

export interface Overview {
  scope: 'venue' | 'coach';
  totalStudents: number;
  totalCoaches?: number;
  activeBatchCount: number;
  latestBatch: {
    id: string;
    name: string;
    businessDate: string;
    totalStudents: number;
    tested: number;
    complete: number;
    partial: number;
    untested: number;
    missingWithReason: number;
    progressPercent: number;
    byProject: ProjectStat[];
  } | null;
  recentEntries: (EntryRow & { studentName: string })[];
}

export interface RosterStudent {
  id: string;
  name: string;
  gender: string;
  age: number | null;
  birthDate?: string;
  level: string;
  levelText: string;
  levelStyle: LevelStyle;
  coachId: string;
  coachName: string;
  latestBatchProgress: { measured: number; total: number; status: string } | null;
}

export interface RosterResponse {
  items: RosterStudent[];
  total: number;
  page: number;
  pageSize: number;
  latestBatchName: string;
  coaches?: { id: string; name: string; role: Role; isAdmin: boolean }[];
}

export interface StudentDetail {
  student: {
    id: string;
    name: string;
    gender: string;
    age: number | null;
    birthDate: string;
    level: string;
    levelText: string;
    levelStyle: LevelStyle;
    coachName: string;
    enrollDate: string;
  };
  assessmentHistory: {
    batchId: string;
    batchName: string;
    businessDate: string;
    entries: { projectId: string; projectName: string; displayValue: string; unitLabel: string; status: string; note: string; updatedAt: string }[];
  }[];
}

export interface CoachSummary {
  id: string;
  name: string;
  phoneMask: string;
  role: Role;
  isAdmin: boolean;
  studentCount: number;
  webStatus: 'never_logged_in' | 'default_password' | 'disabled' | 'active';
  isDefaultPassword: boolean;
  disabled: boolean;
  lastLoginAt: string | null;
}

export interface BootstrapResponse {
  actor: { id: string; name: string; role: Role; isAdmin: boolean };
  projects: ProjectMeta[];
  projectGroups: ProjectGroup[];
  coaches: { id: string; name: string; role: Role; isAdmin: boolean }[];
  batches: BatchSummary[];
}

export type TaskVisibility = 'team' | 'director_only';
export type TaskStatus = 'draft' | 'open' | 'pending_review' | 'done' | 'canceled' | 'discarded';
export type TaskSourceType = 'getnote' | 'local_whisper' | 'manual' | 'chat';

export interface TaskAssignee {
  userId: string;
  name: string;
  role: 'admin' | 'manager' | 'marketing';
}

export interface DirectorTaskItem {
  id: string;
  title: string;
  detail: string;
  assigneeUserId: string | null;
  assigneeName: string;
  assigneeRole: 'admin' | 'manager' | null;
  visibility: TaskVisibility;
  status: TaskStatus;
  dueDate: string | null;
  isOverdue: boolean;
  draftAgeHours: number | null;
  batchKey: string | null;
  sourceType: TaskSourceType;
  sourceNoteId: string | null;
  sourceTitle: string;
  submitNote: string;
  evidence: string;
  submittedBy: string | null;
  submittedAt: string | null;
  reviewNote: string;
  reviewedAt: string | null;
  closedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ManagerTaskItem {
  id: string;
  title: string;
  detail: string;
  assigneeUserId: string | null;
  assigneeName: string;
  visibility: 'team';
  status: 'open' | 'pending_review' | 'done';
  dueDate: string | null;
  isMine: boolean;
  isOverdue: boolean;
  sourceType: TaskSourceType;
  sourceNoteId?: string | null;
  sourceTitle: string;
  submitNote: string;
  evidence: string;
  submittedAt: string | null;
  reviewNote: string;
  reviewedAt: string | null;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DirectorTasksResponse {
  role: 'admin';
  today: string;
  assignees: TaskAssignee[];
  counts: {
    draft: number;
    overdue: number;
    pendingReview: number;
    open: number;
    done7d: number;
    staleDraft48h: number;
  };
  tasks: DirectorTaskItem[];
}

export interface ManagerTasksResponse {
  role: 'manager';
  today: string;
  actorId: string;
  counts: {
    myOverdue: number;
    myOpen: number;
    myPendingReview: number;
    teamOpen: number;
  };
  tasks: ManagerTaskItem[];
}

export type TasksResponse = DirectorTasksResponse | ManagerTasksResponse;

/* ------------------------------ 会议纪要与白板配图 ------------------------------ */
export type MeetingVisibility = 'team' | 'director_only';
export type MeetingTriageStatus = 'auto_team' | 'sensitive' | 'external' | 'unclear';

export interface MeetingNoteAssetMeta {
  assetId: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  byteSize: number;
  altText: string;
  sortOrder: number;
  url: string;
}

export interface MeetingRecordingInfo {
  recordedAtText?: string;
  durationText?: string;
  participantsText?: string;
  contentTypeText?: string;
}

export interface MeetingChapter {
  startMs: number;
  timeText: string;
  title: string;
}

export interface MeetingQuote {
  text: string;
  tag: string;
}

export interface MeetingTaskStats {
  myOpen: number;
  myPendingReview: number;
  myDone: number;
  teamOpen: number;
  teamTotal: number;
}

export interface MeetingNoteItem {
  noteId: string;
  title: string;
  noteUrl: string;
  noteType: string;
  recordedAt: string | null;
  durationSeconds: number | null;
  durationText: string;
  participantsText: string;
  contentTypeText: string;
  recordingInfo: MeetingRecordingInfo;
  summaryMd: string;
  transcriptChars: number;
  transcriptAvailable: boolean;
  chapters: MeetingChapter[];
  quotes: MeetingQuote[];
  visibility: MeetingVisibility;
  version?: string;
  contentHash?: string;
  triageStatus?: MeetingTriageStatus;
  triageReason?: string;
  visibilityLockedByDirector?: boolean;
  visibilityLockedAt?: string | null;
  sourceUpdatedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  assets: MeetingNoteAssetMeta[];
  taskStats?: MeetingTaskStats;
}

export interface MeetingNoteDetail extends MeetingNoteItem {
  transcriptText: string;
}

export interface MeetingCounts {
  all: number;
  team: number;
  director_only: number;
}

export interface MeetingsResponse {
  role: 'admin' | 'manager';
  today: string;
  actorId?: string;
  counts: MeetingCounts | { team: number };
  meetings: MeetingNoteItem[];
}

export interface MeetingDetailResponse {
  role: 'admin' | 'manager';
  meeting: MeetingNoteDetail;
}

export interface MeetingVisibilityResult {
  ok: boolean;
  noteId: string;
  visibility: MeetingVisibility;
  visibilityLockedByDirector: boolean;
  updatedAt: string;
  version?: string;
  contentHash?: string;
}

export interface TaskMutateResult {
  ok: boolean;
  affectedIds: string[];
  count: number;
}

export interface TaskSubmitResult {
  ok: boolean;
  id: string;
  status: 'pending_review';
}

export type TvDeviceStatus = 'pending' | 'paired' | 'expired' | 'revoked';

export interface TvDeviceItem {
  id: string;
  label: string;
  paired_at: string | null;
  pair_expires_at: string | null;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  status: TvDeviceStatus;
}

export interface TvDevicesResponse {
  devices: TvDeviceItem[];
}

export interface TvCreateDeviceResponse {
  device: TvDeviceItem;
  pairCode: string;
  pairExpiresAt: string;
}

export interface TvTestCelebrationResponse {
  seq: number;
  event_id: string;
  created_at: string;
}

export interface TvSnapshotLite {
  staff: { id: string; name: string; role: string; active: boolean; is_test: boolean }[];
  tv: { latest_seq: number };
}

export type ManagerReportSourceKey = 'snapshot' | 'managerReports' | 'reportDeals' | 'tasks';
export type ManagerReportSourceHealth = 'fresh' | 'stale' | 'degraded';

export interface ManagerReportSourceStatus {
  status: ManagerReportSourceHealth;
  latestDate: string | null;
  syncedAt: string | null;
}

export interface ManagerReportRedBanner {
  id: string;
  kind: 'daily_diff' | 'mtd_diff' | 'target_diff' | 'cross_day_shift' | 'report_unmatched' | 'daily_variance';
  severity: 'danger' | 'warning';
  date: string;
  dept: string;
  managerName: string;
  headline: string;
  diffAmount: string | null;
  details: {
    managerReported?: string | null;
    systemCalculated?: string | null;
    dealClues: string[];
    crossDayDates: string[];
  };
}

export interface ManagerTdlSlot {
  key: 'weekly_focus' | 'daily_method' | 'daily_summary' | 'tomorrow_plan' | 'max_three_items';
  label: string;
  status: 'green' | 'yellow' | 'red';
  hit: boolean;
  reason: string;
}

export interface ManagerCardItem {
  sourceHealth?: { status: 'fresh' | 'stale' | 'degraded' | 'not_configured' | 'unknown'; syncedAt: string | null };
  dept: string;
  managerName: string;
  salesReconciled: boolean;
  submission: {
    submittedYesterday: boolean;
    reportedToday: boolean;
    latestReportDate: string | null;
    missingRecent5d: string[];
  };
  workTypes3d: { label: string; count: number }[];
  tdlFiveGrid: {
    slots: ManagerTdlSlot[];
  };
  anchoredPlan: {
    targetDate: string | null;
    isToday: boolean;
    anchorLabel: string;
    summary: string;
    fullText: string;
  };
  effort: {
    hoursFilled: boolean;
    estimatedHours: string | null;
    saturationFilled: boolean;
    saturation: string | null;
  };
  latestTodayWork: string;
  selfReportSummary: {
    reportDate: string;
    dailyReported: string;
    dailySystem: string;
    dailyDiff: string | null;
    mtdReported: string;
    mtdSystem: string;
    mtdDiff: string | null;
  } | null;
  frontlineAlerts: {
    missedYesterday: string[];
    zeroDealStreak3d: { name: string; days: number; lastDealDate: string | null }[];
    highActivityLowSales: { name: string; mtdSales: string; mtdSalesDisplay: string; highlightMetric: string }[];
  };
  topAlertText: string;
  topAlertTone: 'danger' | 'warning' | 'ok';
  primaryBannerId: string | null;
  copyablePrompt: string;
}

export interface ManagerReportsTaskItem {
  id: string;
  category: 'overdue' | 'due_today' | 'pending_review';
  title: string;
  assigneeName: string;
  dueDate: string | null;
}

export interface ManagerReportsOverview {
  asOfDate: string;
  generatedAt: string;
  freshness: {
    overall: 'ok' | 'needs_review' | 'degraded';
    sources: Record<ManagerReportSourceKey, ManagerReportSourceStatus>;
  };
  referenceTargets: {
    period?: string;
    locked100: string;
    locked140: string;
    directorRef140: string;
    byDept?: Record<string, { locked100: string; locked130: string; locked140: string; directorRef140: string }>;
  } | null;
  reconciliation: {
    discrepancyCount: number;
    redBanners: ManagerReportRedBanner[];
    unreconciledCount: number;
    excludedDeposits: {
      count: number;
      totalAmount: string;
    };
  };
  managers: ManagerCardItem[];
  tasks28deg: {
    degraded: boolean;
    excludedNon28degCount: number;
    counts: {
      dueToday: number;
      overdue: number;
      pendingReview: number;
      urgentDrafts: number;
    };
    items: ManagerReportsTaskItem[];
  };
}

/* ------------------------------ S4 经营参谋（Sales 28 · 仅总监） ------------------------------ */
export type AdvisorBriefKind = 'morning' | 'weekly';
export type AdvisorJobStatus = 'queued' | 'leased' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'canceled';

export interface AdvisorSnapshotRef {
  asOfDate: string;
  generatedAt: string;
  schemaVersion: string;
  overallStatus: '正常' | '需核对' | '待补数';
  isGreen: boolean;
  managerSyncStatus: string;
  sourceErrors: string[];
  needsVerification: boolean;
}

export interface AdvisorEvidenceRef {
  id?: string;
  kind: 'audit' | 'staff' | 'dept' | 'day' | 'product' | 'tier' | 'nodays';
  label: string;
  name?: string;
  dept?: string;
  day?: string;
  date?: string;
  product?: string;
  pct?: number;
}

export interface AdvisorPreviewAction {
  id?: string;
  suggestedDraftKey: string;
  title: string;
  detail: string;
  department?: string;
  assignee?: string;
  visibility?: TaskVisibility;
  dueDate?: string | null;
  evidenceRef?: AdvisorEvidenceRef | null;
}

export interface AdvisorBriefBullet {
  tag: string;
  tone: 'ok' | 'warn' | 'info' | 'danger';
  text: string;
  evidence: AdvisorEvidenceRef;
}

export interface AdvisorBrief {
  id: string;
  briefKind: AdvisorBriefKind;
  runKey: string;
  automationId: string;
  headline: string;
  bullets: AdvisorBriefBullet[];
  evidenceRefs: AdvisorEvidenceRef[];
  previewActions: AdvisorPreviewAction[];
  previewMode: 'read_only';
  snapshotRef: AdvisorSnapshotRef;
  needsVerification: boolean;
  isGreen: boolean;
  overallStatus: string;
  storedAt?: string | null;
}

export interface AdvisorEffectTracking {
  id: string | null;
  taskId: string | null;
  title: string;
  department: string;
  issuedDate: string;
  windowDays: number;
  before: { amount: string; count: number };
  after: { amount: string; count: number };
  delta: { amount: string; count: number };
  caveat: string;
  evidenceRef: AdvisorEvidenceRef | null;
}

export interface AdvisorLatestResponse {
  configured: boolean;
  kind: AdvisorBriefKind;
  brief: AdvisorBrief | null;
  effectTracking: AdvisorEffectTracking[];
  automation: { id: string; label: string } | null;
  generatedAt: string;
}

export interface AdvisorAskContext {
  view: 'month' | 'year';
  range: 'month' | 'week' | 'yesterday';
  deptFilter: 'all' | '泳训部' | '会籍部';
  periodLabel: string;
  deptLabel: string;
  snapshot: Omit<AdvisorSnapshotRef, 'needsVerification'> & { needsVerification?: boolean };
}

export interface AdvisorAskResponse {
  jobId: string;
  status: AdvisorJobStatus;
  idempotentReplay: boolean;
  needsVerification: boolean;
  expiresAt: string;
}

export interface AdvisorJobView {
  id: string;
  status: AdvisorJobStatus;
  question: string;
  context: { view: string; range: string; deptFilter: string; periodLabel: string; deptLabel: string };
  snapshotRef: AdvisorSnapshotRef;
  needsVerification: boolean;
  idempotentReplay: boolean;
  attempt: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  answer?: string;
  evidenceRefs?: AdvisorEvidenceRef[];
  previewActions?: AdvisorPreviewAction[];
  isGreen?: boolean;
  completedAt?: string | null;
  error?: string;
  retryable?: boolean;
}

/* ------------------------------ 营销增长中心（S7 · P1 MVP） ------------------------------ */
export type MarketingBusinessLine = 'huiji' | 'yongxun' | 'general';
export type MarketingLowFanStatus = 'low_fan_verified' | 'pending_verify' | 'not_qualified';
export type MarketingTaskStatus = 'draft' | 'open' | 'pending_review' | 'done' | 'canceled' | 'discarded';

export interface MarketingThresholds {
  fansMax: number;
  fansPreferredMax: number;
  likesMin: number;
  withinDays: number;
}

export interface MarketingWeights {
  replicability: number;
  businessRelevance: number;
  leadValue: number;
  contentPerformance: number;
  productionEase: number;
  timeliness: number;
}

export interface MarketingScoreDimension {
  key: string;
  label: string;
  weight: number;
  score?: number;
  weighted?: number;
}

export interface MarketingScoreBreakdown {
  scores: Record<string, number>;
  weights: Partial<MarketingWeights>;
  weighted: Record<string, number>;
  total: number;
  weightLabel: string;
  dimensions: MarketingScoreDimension[];
}

export interface MarketingScoringConfig {
  thresholds: MarketingThresholds;
  weights: MarketingWeights;
  weightLabel: string;
  dimensions: MarketingScoreDimension[];
  updatedAt: string;
  updatedBy: string;
}

export interface MarketingOption {
  value: string;
  label: string;
}

export interface MarketingMeta {
  weightLabel: string;
  defaultThresholds: MarketingThresholds;
  defaultWeights: MarketingWeights;
  businessLines: MarketingOption[];
  platforms: MarketingOption[];
  templatePlatforms: MarketingOption[];
  templateFormats: string[];
  knowledgeCategories: string[];
  topicSourceTypes: string[];
  topicStatuses: MarketingOption[];
  benchmarkSources: string[];
  scoreDimensions: MarketingScoreDimension[];
  topicVisibilities?: MarketingOption[];
}

export interface MarketingActor {
  id: string;
  name: string;
  role: Role;
  roleLabel: string;
  isAdmin: boolean;
  isManager: boolean;
  isMarketing: boolean;
  department: MarketingBusinessLine;
  departmentLabel: string;
  canEdit: boolean;
  canManageConfig: boolean;
  canReview: boolean;
  canAiBreakdown: boolean;
}

export interface MarketingCountHistory {
  captured_at: string;
  captured_by: string;
  captured_by_name?: string;
  author_fans: number | string | null;
  likes: number | string | null;
  collects: number | string | null;
  comments_count: number | string | null;
  evidence_note: string;
}

export interface MarketingTopic {
  id: string;
  title: string;
  source_type: string;
  platform: string;
  platform_item_id: string;
  source_url: string;
  author_name: string;
  author_fans: number | string | null;
  likes: number | string | null;
  collects: number | string | null;
  comments_count: number | string | null;
  publish_date: string;
  captured_at: string;
  captured_by: string;
  captured_by_name: string;
  evidence_note: string;
  notes: string;
  business_line: MarketingBusinessLine;
  status: string;
  scores?: Record<string, number> | null;
  score_total: number;
  score_breakdown: MarketingScoreBreakdown | null;
  weight_label: string;
  fans_status: 'verified' | 'pending_verify' | 'missing';
  low_fan_status: MarketingLowFanStatus;
  low_fan_verified: boolean;
  low_fan_label: string;
  low_fan_reasons: string[];
  low_fan_ratio: number | null;
  is_preferred: boolean;
  is_zero_fans: boolean;
  days_since_publish: number | null;
  count_history: MarketingCountHistory[];
  created_by: string;
  created_by_name: string;
  created_at: string;
  updated_at: string;
  visibility?: 'private' | 'team';
  owner_id?: string;
  owner_name?: string;
  is_owner?: boolean;
  can_share?: boolean;
  visibility_label?: string;
  shared_by?: string;
  shared_at?: string | null;
}

export interface MarketingBenchmark {
  id: string;
  platform: string;
  account_name: string;
  account_id: string;
  url: string;
  followers: number | string | null;
  likes_total: number | string | null;
  followers_status: 'verified' | 'pending_verify' | 'missing';
  followers_label: string;
  category: string;
  business_line: MarketingBusinessLine;
  notes: string;
  source: string;
  last_checked_at: string;
  evidence_url: string;
  captured_by: string;
  captured_by_name: string;
  captured_at: string;
  created_at: string;
  updated_at: string;
}

export interface MarketingTemplate {
  id: string;
  name: string;
  platform: string;
  format: string;
  business_line: MarketingBusinessLine;
  status: string;
  structure: Record<string, unknown>;
  body_md: string;
  source_asset: string;
  updated_by: string;
  updated_at: string;
  created_at?: string;
  visibility?: 'private' | 'team';
  owner_id?: string;
  is_private?: boolean;
  visibility_label?: string;
}

export interface MarketingAiStoryboardShot {
  shot: string;
  visual: string;
  voiceover: string;
  subtitle: string;
}

export interface MarketingAiDouyinScript {
  title: string;
  oralScript: string;
  storyboard: MarketingAiStoryboardShot[];
  cta: string;
}

export interface MarketingAiBreakdown {
  hook3s: string[];
  structure: string[];
  whyItWorks: string[];
  copyablePoints: string[];
  fit28du: string;
  complianceNotes: string[];
  xhsRewrite: string;
  pyqCopy: string;
}

export interface MarketingSourceMaterial {
  mode: 'audio_asr' | 'meta_caption' | 'manual' | 'title_only';
  transcript: string;
  transcriptTruncated?: boolean;
  officialCaption: string;
  durationSeconds: number | null;
  elapsedMs?: number | null;
}

export interface MarketingShootSpec {
  durationSeconds: number | null;
  persona: string;
  setting: string;
  coverText: string;
  hashtags: string[];
  props: string[];
  avoidFilming: string[];
  permissions: string[];
}

export interface MarketingAiBreakdownMeta {
  mode: 'ai' | 'template_fallback' | string;
  degraded: boolean;
  degradedLabel?: string;
  provider?: string;
  model?: string;
  elapsedMs?: number | null;
  topicId?: string;
  topicTitle?: string;
  targetBusinessLine?: MarketingBusinessLine;
  referenceTemplateId?: string;
  referenceTemplateName?: string;
  generatedAt?: string;
  generatedBy?: string;
  generatedByName?: string;
}

export interface MarketingAiBreakdownResponse {
  template: MarketingTemplate;
  breakdown: MarketingAiBreakdown;
  script: MarketingAiDouyinScript;
  meta: MarketingAiBreakdownMeta;
  sourceMaterial?: MarketingSourceMaterial;
  shootSpec?: MarketingShootSpec;
  complianceChecklist?: string[];
  updated: boolean;
  degraded: boolean;
  warning?: string;
}

export interface MarketingTaskDraftResponse {
  task: MarketingTask;
}

export interface MarketingKnowledge {
  id: string;
  category: string;
  title: string;
  content: string;
  source: string;
  business_line: MarketingBusinessLine;
  status: string;
  updated_by: string;
  updated_at: string;
}

export interface MarketingChannel {
  code: string;
  campaign: string;
  platform: string;
  department: MarketingBusinessLine;
  active: boolean;
  task_id: string;
  notes: string;
  created_at: string;
  updated_at: string;
}

export interface MarketingTask {
  id: string;
  title: string;
  detail: string;
  status: MarketingTaskStatus;
  visibility: 'team' | 'director_only';
  due_date: string | null;
  department: MarketingBusinessLine;
  department_label: string;
  topic_id: string;
  topic_title: string;
  template_id: string;
  template_name: string;
  channel_code: string;
  channel_campaign: string;
  assignee_user_id: string;
  source_type: 'marketing';
  source_title: string;
  submit_note: string;
  evidence: string;
  submitted_by: string | null;
  submitted_by_name: string;
  submitted_at: string | null;
  review_note: string;
  reviewed_by: string | null;
  reviewed_by_name: string;
  reviewed_at: string | null;
  closed_at: string | null;
  created_by: string;
  created_by_name: string;
  created_at: string;
  updated_at: string;
  is_overdue: boolean;
  isOverdue: boolean;
}

export interface MarketingComment {
  id: string;
  target_type: 'topic' | 'task' | 'template' | 'benchmark';
  target_id: string;
  author_id: string;
  author_name: string;
  author_role: Role;
  department: MarketingBusinessLine;
  body: string;
  created_at: string;
}

export interface MarketingTaskCounts {
  draft: number;
  open: number;
  pendingReview: number;
  done: number;
  canceled: number;
  overdue: number;
  total: number;
}

export interface MarketingOverview {
  counts: {
    topics: number;
    lowFanVerified: number;
    pendingVerify: number;
    preferred: number;
    notQualified: number;
    benchmarks: number;
    templates: number;
    knowledge: number;
    comments: number;
  } & MarketingTaskCounts;
  recommended: MarketingTopic[];
  pendingVerifyTopics: MarketingTopic[];
  pendingReviewTasks: MarketingTask[];
  openTasks: MarketingTask[];
}

export interface MarketingBootstrap {
  actor: MarketingActor;
  config: MarketingScoringConfig;
  meta: MarketingMeta;
  topics: MarketingTopic[];
  benchmarks: MarketingBenchmark[];
  templates: MarketingTemplate[];
  tasks: MarketingTask[];
  knowledge: MarketingKnowledge[];
  comments: MarketingComment[];
  channels: MarketingChannel[];
  overview: MarketingOverview;
  taskCounts: MarketingTaskCounts;
}

export interface MarketingCommentListResponse {
  items: MarketingComment[];
}

/** 我的抖音收藏（手动绑定/同步，S7） */
export interface MarketingDouyinStatus {
  mapped: boolean;
  slot: string | null;
  bridgeAvailable: boolean;
  bound: boolean;
  status: 'bound' | 'unbound' | 'expired' | 'unavailable' | 'unmapped';
  credentialStatus?: string;
  autoRenewable?: boolean;
  scopeInsufficient?: boolean;
  expiresAt: string | null;
  reauthorizationRequired?: boolean;
}

export interface MarketingDouyinBindBegin {
  slot: string;
  status: 'pending';
  qrImageDataUrl: string;
  verificationUrl: string;
  expiresAt: string | null;
  retryAfterSeconds: number;
}

export interface MarketingDouyinBindComplete {
  slot: string;
  status: 'pending' | 'success' | 'expired';
  expiresAt: string | null;
  message: string;
}

export interface MarketingDouyinSyncItem {
  itemId: string;
  title: string;
  action: 'imported' | 'existing';
  topicId: string;
  lowFanStatus: MarketingLowFanStatus;
  lowFanLabel: string;
  visibility?: 'private' | 'team';
}

export interface MarketingDouyinSyncResult {
  imported: number;
  existing: number;
  pendingVerify: number;
  total: number;
  fetchedAt: string;
  expiresAt?: string | null;
  items: MarketingDouyinSyncItem[];
}

/* ------------------------------ 模块 4 · CRM 客户公海 ------------------------------ */
export type CrmPoolStatus = 'pool' | 'claimed' | 'converted' | 'invalid_stopped';

export interface CrmPoolActor {
  id: string;
  name: string;
  role: Role;
  roleLabel: string;
  isAdmin: boolean;
  isManager: boolean;
  canManage: boolean;
  canImport: boolean;
  department: string;
  departmentLabel: string;
}

export interface CrmPoolLimits {
  capacity: number;
  globalCooldownDays: number;
  originalClaimerDays: number;
  firstFollowupHours: number;
  staleFollowupDays: number;
}

export interface CrmPoolDialPolicy {
  mode: 'simulated' | 'tel';
  syntheticOnly: boolean;
}

export interface CrmPoolLeadPoolItem {
  id: string;
  pool_status: 'pool';
  name_masked: string;
  phone_masked: string;
  source_channel: string;
  order_count: number;
  last_visit_at: string | null;
  ticket_types: string[];
  cooldown_until: string | null;
  cooldown_active: boolean;
  original_claimer_blocked: boolean;
  reason: string;
  is_synthetic: boolean;
  claimable: boolean;
  claim_block_reason: string;
  claim_block_message: string;
}

export interface CrmPoolFollowup {
  id: string;
  lead_id: string;
  kind: 'followup' | 'appointment';
  result: string;
  result_label: string;
  intent_level: string;
  intent_label: string;
  note: string;
  next_followup_at: string | null;
  appointment_at: string | null;
  appointment_note: string;
  actor_id: string;
  actor_name: string;
  created_at: string;
}

export interface CrmPoolLeadOwned {
  last_followup_note?: string;
  last_followup_result?: string;
  last_followup_result_label?: string;
  last_followup_kind?: string;
  id: string;
  pool_status: CrmPoolStatus;
  pool_status_label: string;
  name: string;
  name_masked: string;
  phone: string;
  phone_masked: string;
  source_channel: string;
  owner_id: string;
  owner_name: string;
  department?: string;
  claimed_at: string | null;
  first_followup_at: string | null;
  last_followup_at: string | null;
  next_followup_at: string | null;
  appointment_at: string | null;
  appointment_note: string;
  intent_level: string;
  intent_label: string;
  order_count: number;
  last_visit_at: string | null;
  ticket_types: string[];
  frozen_reason: string;
  unfreeze_at: string | null;
  cooldown_until: string | null;
  last_pool_reason: string;
  import_batch_id: string;
  is_synthetic?: boolean;
  overdue: boolean;
  overdue_kind: string;
  created_at: string | null;
  updated_at: string | null;
  followups?: CrmPoolFollowup[];
}

export interface CrmPoolBootstrap {
  actor: CrmPoolActor;
  today: string;
  serverNow: string;
  dialPolicy: CrmPoolDialPolicy;
  limits: CrmPoolLimits;
  capacity: { held: number; limit: number; remaining: number };
  overdue: { noFirst: number; noFollowup: number; total: number; blocked: boolean };
  pool: CrmPoolLeadPoolItem[];
  poolPaging: { page: number; pageSize: number; total: number; hasMore: boolean; source: string; search: string };
  myLeads: CrmPoolLeadOwned[];
  myHistory?: CrmPoolLeadOwned[];
  myHistoryPaging?: { page: number; pageSize: number; total: number; hasMore: boolean };
  todayFollowupIds: string[];
  todayAppointmentIds: string[];
  overdueLeadIds: string[];
  dictionaries: {
    returnReasons: string[];
    stopReasons: string[];
    intentLevels: { value: string; label: string }[];
    followupResults: { value: string; label: string }[];
    poolStatusLabels: Record<string, string>;
  };
}

export interface CrmPoolLeadDetail {
  lead: CrmPoolLeadPoolItem | CrmPoolLeadOwned;
  masked: boolean;
  followups: CrmPoolFollowup[];
  followups_total?: number;
  followups_has_more?: boolean;
  logs?: Record<string, unknown>[];
  logs_total?: number;
  logs_has_more?: boolean;
  dialPolicy?: CrmPoolDialPolicy;
  permissions: {
    is_owner: boolean;
    can_view_phone: boolean;
    can_followup: boolean;
    can_convert: boolean;
    can_manage_lead: boolean;
    can_claim: boolean;
    claim_block_reason?: string;
    claim_block_message?: string;
  };
}

export interface CrmPoolPageResponse {
  today: string;
  serverNow: string;
  dialPolicy: CrmPoolDialPolicy;
  limits: CrmPoolLimits;
  capacity: { held: number; limit: number; remaining: number };
  overdue: { noFirst: number; noFollowup: number; total: number; blocked: boolean };
  items: CrmPoolLeadPoolItem[] | CrmPoolLeadOwned[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
  filters: { status: string; source: string; search: string };
}

export interface CrmPoolOwnerStat {
  owner_id: string;
  owner_name: string;
  claimed_total: number;
  first_followup_24h: number;
  intent_total: number;
  appointment_total: number;
  converted_total: number;
  converted_events?: number;
  returned_total: number;
  recycled_total?: number;
  admin_returned_total?: number;
  transferred_out_total?: number;
  overdue_total: number;
  holding: number;
}

export interface CrmPoolBatchSummary {
  batch_id: string;
  action: 'import_batch' | 'rollback_batch' | string;
  actor_name: string;
  detail: { leads?: number; orders?: number; source?: string };
  created_at: string;
}

export interface CrmPoolActiveLead {
  id: string;
  name: string;
  name_masked: string;
  phone_masked: string;
  pool_status: CrmPoolStatus;
  pool_status_label: string;
  owner_id: string;
  owner_name: string;
  department?: string;
  claimed_at: string | null;
  next_followup_at: string | null;
  appointment_at: string | null;
  intent_level: string;
  overdue: boolean;
  frozen_reason: string;
  order_count: number;
}

export interface CrmPoolFunnel {
  current_cycle: { held: number; first_followup_24h: number; intent: number; appointment: number; converted: number; overdue: number };
  cumulative: {
    claimed_total: number; returned_total: number; recycled_total: number; admin_returned_total: number;
    transferred_total: number; converted_events: number; followups_total: number;
  };
}

export interface CrmPoolAdminOverview {
  actor: CrmPoolActor;
  today: string;
  serverNow: string;
  limits: CrmPoolLimits;
  generated_at: string;
  totals: {
    leads_total: number;
    pool_remaining: number;
    pool_cooldown: number;
    held: number;
    converted: number;
    invalid_stopped: number;
    overdue: number;
    appointment: number;
    intent: number;
    claimed_total: number;
    returned_total: number;
    recycled_total?: number;
    admin_returned_total?: number;
    transferred_total?: number;
    converted_events?: number;
    first_followup_24h: number;
    followups_total: number;
  };
  funnel: CrmPoolFunnel;
  owners: CrmPoolOwnerStat[];
  staff: { id: string; name: string; department?: string; role?: string }[];
  batches: CrmPoolBatchSummary[];
  activeLeads: CrmPoolActiveLead[];
  activeTotal?: number;
  scope?: { department: string; departmentLabel: string; staff_count: number; active_total: number };
}

export interface CrmPoolImportBatchPayload {
  batchId: string;
  fixtureId?: string;
  sourceName?: string;
  rows?: Record<string, unknown>[];
}

export interface CrmPoolImportReport {
  batchId: string;
  sourceName: string;
  batchStatus: 'new' | 'already_imported' | 'rolled_back';
  totalRows: number;
  usedScheduleRows: number;
  validFormatRows: number;
  invalidFormatRows: number;
  excluded: { existing_member: number; has_owner: number; do_not_contact: number; authorization_unverified: number };
  excludedTotal: number;
  eligibleRows: number;
  mergedLeadCount: number;
  mergedOrderCount: number;
  duplicatePhoneRows: number;
  existingPoolLeadsSkipped: number;
  existingOrdersSkipped: number;
  fingerprint?: string;
  tableCounts: { leads: number; orders: number };
}

export interface CrmPoolImportCommitResult {
  batchId: string;
  idempotent: boolean;
  insertedLeads: number;
  insertedOrders: number;
  report: CrmPoolImportReport;
  before: { leads: number; orders: number };
  after: { leads: number; orders: number };
  reconcile: {
    ok: boolean; idempotent: boolean; expectedLeads: number; expectedOrders: number;
    batchCounts?: { leads: number; orders: number };
    recordedCounts?: { leads: number; orders: number };
  };
  summary: { leads?: number; orders?: number; source?: string; fixtureId?: string };
  fingerprint?: string;
}

export interface CrmPoolImportRollbackResult {
  batchId: string;
  idempotent: boolean;
  alreadyRolledBack: boolean;
  removedLeads: number;
  removedOrders: number;
  before: { leads: number; orders: number };
  after: { leads: number; orders: number };
  reconcile: { ok: boolean };
}
