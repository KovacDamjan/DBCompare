export type DbSide = 'source' | 'target';

export type DbObjectKind =
  | 'schema'
  | 'group'
  | 'table'
  | 'view'
  | 'procedure'
  | 'function'
  | 'sequence'
  | 'index'
  | 'trigger'
  | 'constraint'
  | 'column'
  | 'parameter'
  | 'ddl'
  | 'property';

export type ConnectionDraft = {
  label: string;
  host: string;
  port: string;
  database: string;
  username: string;
  password: string;
};

export type ConnectionState = ConnectionDraft & {
  testStatus: 'idle' | 'loading' | 'ok' | 'error';
  testMessage: string;
  snapshotStatus: 'idle' | 'loading' | 'ready' | 'error';
  snapshotMessage: string;
};

export type SnapshotColumn = {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string;
  ordinalPosition: number;
  characterMaximumLength?: number | null;
  numericPrecision?: number | null;
  numericScale?: number | null;
  identity?: boolean;
  generated?: boolean;
};

export type SnapshotConstraint = {
  name: string;
  kind: 'PRIMARY KEY' | 'UNIQUE' | 'FOREIGN KEY' | 'CHECK';
  columns: string[];
  reference?: string;
  definition: string;
};

export type SnapshotIndex = {
  name: string;
  definition: string;
  unique: boolean;
  method: string;
  constraintName?: string | null;
  constraintKind?: 'PRIMARY KEY' | 'UNIQUE' | null;
};

export type SnapshotTrigger = {
  name: string;
  timing: string;
  events: string;
  definition: string;
};

export type SnapshotIndexObject = SnapshotIndex & {
  schema: string;
  tableName: string;
  kind: 'INDEX';
};

export type SnapshotTriggerObject = SnapshotTrigger & {
  schema: string;
  tableName: string;
  kind: 'TRIGGER';
};

export type SnapshotRoutine = {
  schema: string;
  name: string;
  kind: 'FUNCTION' | 'PROCEDURE';
  specificName: string;
  parameters: Array<{
    name: string;
    mode: string;
    dataType: string;
    ordinalPosition: number;
  }>;
  returns: string;
  definition: string;
};

export type SnapshotTable = {
  schema: string;
  name: string;
  kind: 'TABLE';
  columns: SnapshotColumn[];
  constraints: SnapshotConstraint[];
  indexes: SnapshotIndex[];
  triggers: SnapshotTrigger[];
  definition: string;
};

export type SnapshotView = {
  schema: string;
  name: string;
  kind: 'VIEW';
  definition: string;
};

export type SnapshotSequence = {
  schema: string;
  name: string;
  kind: 'SEQUENCE';
  definition: string;
};

export type SnapshotObject =
  | SnapshotTable
  | SnapshotView
  | SnapshotRoutine
  | SnapshotSequence
  | SnapshotIndexObject
  | SnapshotTriggerObject;

export type DatabaseSnapshot = {
  side: DbSide;
  connection: Pick<ConnectionDraft, 'label' | 'host' | 'port' | 'database' | 'username'>;
  serverVersion: string;
  schemas: string[];
  tables: SnapshotTable[];
  views: SnapshotView[];
  routines: SnapshotRoutine[];
  sequences: SnapshotSequence[];
  indexes: SnapshotIndexObject[];
  triggers: SnapshotTriggerObject[];
  generatedAt: string;
};

export type SnapshotSummary = {
  schemas: number;
  tables: number;
  views: number;
  routines: number;
  sequences: number;
  totalObjects: number;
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
