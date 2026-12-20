export type Role = 'admin' | 'coach' | 'manager';

export interface AuthUser {
  id: string;
  name: string;
  role: Role;
  isAdmin: boolean;
  isManager?: boolean;
  phoneMask: string;
  isDefaultPassword: boolean;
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
  role: 'admin' | 'manager';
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
