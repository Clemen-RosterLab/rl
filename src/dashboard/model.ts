// Wire contract shared with the desktop view. IDs are scoped to snapshot.host.id.
export interface Observation {
  id: string;
  agentId?: string;
  role: string;
  state: string;
  lastReportedState?: string;
  phase?: string;
  attemptId?: string;
  sessionId?: string;
  parent?: string;
  harness?: string;
  model?: string;
  task?: string;
  worktree?: string;
  question?: string;
  result?: string;
  review?: string;
  startedAt?: string;
  endedAt?: string;
  observedAt?: string;
  activityAt?: string;
  history: { at: string; text: string }[];
}
export interface Group {
  id: string;
  workspaceId: string;
  title: string;
  objective?: string;
  repository: string;
  branch: string;
  worktree: string;
  workflow: string;
  runState?: string;
  outcome?: string;
  review?: string;
  updatedAt: string;
  note?: string;
  report?: string;
  agents: Observation[];
}
export interface Snapshot {
  schemaVersion: 1;
  host: { id: string; name: string };
  epoch: string;
  revision: number;
  observedAt: string;
  truncated: boolean;
  groups: Group[];
}
