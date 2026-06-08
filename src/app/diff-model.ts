export type DbSide = 'source' | 'target';

export type DiffStatus = 'equal' | 'new' | 'deleted' | 'changed' | 'conflict';

export type MergeAction =
  | 'skip'
  | 'keep_source'
  | 'keep_target'
  | 'apply_source_to_target'
  | 'apply_target_to_source'
  | 'manual_merge';

export type DiffNodeType =
  | 'schema'
  | 'table'
  | 'view'
  | 'procedure'
  | 'function'
  | 'sequence'
  | 'index'
  | 'constraint'
  | 'trigger'
  | 'column'
  | 'routine_body'
  | 'ddl'
  | 'property';

export type DiffNode = {
  id: string;
  type: DiffNodeType;
  name: string;
  parentId?: string;
  path: string;
  status: DiffStatus;
  sourceExists: boolean;
  targetExists: boolean;
  sourceHash?: string;
  targetHash?: string;
  sourceLabel?: string;
  targetLabel?: string;
  selectedAction: MergeAction;
  canEditManually: boolean;
  children: DiffNode[];
  metadata?: Record<string, unknown>;
};

export type ConnectionDraft = {
  label: string;
  host: string;
  port: string;
  database: string;
  username: string;
  password: string;
};

export type DiffSummary = {
  total: number;
  changed: number;
  newItems: number;
  deleted: number;
  conflicts: number;
  equal: number;
};

export const DEFAULT_SOURCE: ConnectionDraft = {
  label: 'Source',
  host: 'localhost',
  port: '5432',
  database: 'source_db',
  username: 'postgres',
  password: ''
};

export const DEFAULT_TARGET: ConnectionDraft = {
  label: 'Target',
  host: 'localhost',
  port: '5432',
  database: 'target_db',
  username: 'postgres',
  password: ''
};

export const DEMO_DIFFS: DiffNode[] = [
  {
    id: 'schema-public',
    type: 'schema',
    name: 'public',
    path: 'public',
    status: 'changed',
    sourceExists: true,
    targetExists: true,
    sourceHash: 'a12f',
    targetHash: 'b31d',
    sourceLabel: 'Source schema',
    targetLabel: 'Target schema',
    selectedAction: 'skip',
    canEditManually: false,
    children: [
      {
        id: 'table-customer',
        type: 'table',
        name: 'customer',
        parentId: 'schema-public',
        path: 'public.customer',
        status: 'changed',
        sourceExists: true,
        targetExists: true,
        sourceHash: 't1',
        targetHash: 't2',
        sourceLabel: '12 columns',
        targetLabel: '13 columns',
        selectedAction: 'manual_merge',
        canEditManually: true,
        children: [
          {
            id: 'column-customer-email',
            type: 'column',
            name: 'email',
            parentId: 'table-customer',
            path: 'public.customer.email',
            status: 'changed',
            sourceExists: true,
            targetExists: true,
            sourceHash: 'varchar(255)|not null',
            targetHash: 'varchar(320)|not null',
            sourceLabel: 'varchar(255)',
            targetLabel: 'varchar(320)',
            selectedAction: 'apply_source_to_target',
            canEditManually: true,
            children: []
          },
          {
            id: 'column-customer-status',
            type: 'column',
            name: 'status',
            parentId: 'table-customer',
            path: 'public.customer.status',
            status: 'new',
            sourceExists: false,
            targetExists: true,
            targetHash: 'enum(active,inactive)',
            targetLabel: 'enum(active,inactive)',
            selectedAction: 'keep_target',
            canEditManually: true,
            children: []
          }
        ]
      },
      {
        id: 'view-active-customers',
        type: 'view',
        name: 'active_customers',
        parentId: 'schema-public',
        path: 'public.active_customers',
        status: 'deleted',
        sourceExists: true,
        targetExists: false,
        sourceHash: 'view-v1',
        sourceLabel: 'source only',
        selectedAction: 'apply_source_to_target',
        canEditManually: false,
        children: []
      },
      {
        id: 'function-recalc',
        type: 'function',
        name: 'recalculate_totals',
        parentId: 'schema-public',
        path: 'public.recalculate_totals()',
        status: 'conflict',
        sourceExists: true,
        targetExists: true,
        sourceHash: 'fn-a',
        targetHash: 'fn-b',
        sourceLabel: 'source body changed',
        targetLabel: 'target body changed',
        selectedAction: 'manual_merge',
        canEditManually: true,
        children: []
      }
    ]
  },
  {
    id: 'schema-ops',
    type: 'schema',
    name: 'ops',
    path: 'ops',
    status: 'new',
    sourceExists: false,
    targetExists: true,
    targetHash: 'ops-1',
    targetLabel: 'new schema in target',
    selectedAction: 'keep_target',
    canEditManually: false,
    children: []
  }
];

export const STATUS_LABELS: Record<DiffStatus, string> = {
  equal: 'Equal',
  new: 'New',
  deleted: 'Deleted',
  changed: 'Changed',
  conflict: 'Conflict'
};

export const ACTION_LABELS: Record<MergeAction, string> = {
  skip: 'Skip',
  keep_source: 'Keep Source',
  keep_target: 'Keep Target',
  apply_source_to_target: 'Source -> Target',
  apply_target_to_source: 'Target -> Source',
  manual_merge: 'Manual Merge'
};
