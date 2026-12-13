export type DashboardScope = 'all' | 'mine';

export type DashboardProject = { id: string; slug: string; name: string; color: string | null };

export type DashboardIssue = {
  id: string;
  issueKey: string | null;
  title: string;
  project: DashboardProject;
  status: string;
  dueDate: string | null;
  updatedAt: string;
};

export type WorkspaceIssueOverview = { kind: 'denied' | 'unavailable' } | {
  kind: 'ready';
  scope: DashboardScope;
  generatedAt: string;
  summary: {
    visibleProjects: number;
    projectsWithOpenWork: number;
    openIssues: number;
    overdueIssues: number;
    dueSoonIssues: number;
  };
  dueSoon?: DashboardIssue[];
  dormant?: { projects: number; overdueIssues: number };
  showingDormant?: boolean;
  attention: DashboardIssue[];
  recent: DashboardIssue[];
  projects: Array<DashboardProject & {
    openIssues: number;
    overdueIssues: number;
    dueSoonIssues: number;
    lastIssueUpdatedAt: string | null;
    finishedPerDay?: number[];
  }>;
  projectSearch: string;
  projectPage: number;
  projectPages: number;
  matchingProjects: number;
};

export type RepositoryOverview = { kind: 'denied' | 'unavailable' } | {
  kind: 'ready';
  connectionCount: number;
  neverRefreshedCount: number;
  items: Array<{
    id: string;
    project: DashboardProject;
    provider: string;
    repository: string;
    kind: 'pull_request' | 'release';
    title: string;
    url: string | null;
    state: string | null;
    date: string;
    refreshedAt: string | null;
    refreshIsAttempt: boolean;
  }>;
};

export type Panel<T> = { kind: 'denied' | 'unavailable' } | ({ kind: 'ready' } & T);

// The existing due filter groups personal assignments, including ones with no deadline.
export type NeedsYouFilter = 'question' | 'review' | 'failed' | 'due';
export type NeedsYouKind = NeedsYouFilter | 'own_issue' | 'stalled' | 'over_cap';

export type NeedsYouItem = {
  id: string; // `${kind}:${issueId}`
  kind: NeedsYouKind;
  issue: { id: string; issueKey: string | null; title: string; project: DashboardProject };
  seat: { id: string; name: string } | null;
  since: string; // Run end for questions and reviews, lease or start for failed runs, due date for due issues.
  text: string | null;
  question: string | null;
  waiters?: Array<{ id: string; issueKey: string | null; title: string }>;
  dueDate?: string | null; // For own_issue, since is when it was assigned.
  runComments?: string[]; // Only for undeclared asks. Seat comments in run order, empty when the seat wrote none.
  ask: 'here' | 'issue' | 'elsewhere' | 'none'; // 'issue': several questions, answered on the issue's own page.
  replyOn: { id: string; issueKey: string } | null;
  options: string[];
  suggested: string | null;
  pullRequestUrl: string | null;
  runId: string | null; // The finish a question or review row shows, or the failed run: an action from the row names it.
  canAct: boolean; // The viewer may comment on a seat row's issue from here (Continue, and an answer when `ask` is 'here'), or clear a failed run.
};

export type NeedsYouOverview = Panel<{
  generatedAt: string;
  oldestQuestion: { seatName: string; since: string } | null;
  items: NeedsYouItem[];
  prefixHash: string; // Ordered row identities through this page, for detecting changes on Show more.
  counts: Record<NeedsYouFilter, number>;
  byProject: Record<string, number>;
  waitingSeats: Array<{ seatId: string; issueKey: string | null }>;
}>;

export type SeatState = 'working' | 'waiting_on_person' | 'failed' | 'idle';

export type AgentsNowOverview = Panel<{
  seats: Array<{
    id: string;
    name: string;
    projectId: string;
    state: Exclude<SeatState, 'waiting_on_person'>;
    issueKey: string | null;
  }>;
}>;

export type ShippedOverview = Panel<{
  items: Array<{
    id: string;
    kind: 'merged' | 'released';
    title: string;
    project: DashboardProject;
    repository: string;
    url: string | null;
    at: string;
  }>;
  total: number;
  connectionCount: number;
  staleRepositories: number;
}>;
