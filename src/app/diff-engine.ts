import {
  DatabaseSnapshot,
  DbObjectKind,
  SnapshotConstraint,
  SnapshotIndex,
  SnapshotIndexObject,
  SnapshotObject,
  SnapshotRoutine,
  SnapshotTable,
  SnapshotTriggerObject
} from './db-model';

export type DiffStatus = 'equal' | 'new' | 'deleted' | 'changed' | 'conflict';

export type MergeAction =
  | 'skip'
  | 'keep_source'
  | 'keep_target'
  | 'apply_source_to_target'
  | 'apply_target_to_source'
  | 'manual_merge';

export type DiffNode = {
  id: string;
  type: DbObjectKind;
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
  sourceValue?: string;
  targetValue?: string;
  selectedAction: MergeAction;
  canEditManually: boolean;
  children: DiffNode[];
  metadata?: Record<string, unknown>;
};

export type DiffSummary = {
  total: number;
  changed: number;
  newItems: number;
  deleted: number;
  conflicts: number;
  equal: number;
};

export type DiffTree = {
  nodes: DiffNode[];
  summary: DiffSummary;
};

export function buildTableSemanticText(table: SnapshotTable | null): string {
  if (!table) {
    return '';
  }

  const schema = table.schema || 'public';
  const name = table.name || '';
  if (!name) {
    return '';
  }

  const columns = [...(table.columns ?? [])].sort((left, right) => left.name.localeCompare(right.name));
  const constraints = [...(table.constraints ?? [])].sort((left, right) => {
    const kindOrder: Record<string, number> = {
      'PRIMARY KEY': 0,
      UNIQUE: 1,
      'FOREIGN KEY': 2,
      CHECK: 3
    };
    const leftKind = kindOrder[String(left.kind ?? '')] ?? 99;
    const rightKind = kindOrder[String(right.kind ?? '')] ?? 99;
    if (leftKind !== rightKind) {
      return leftKind - rightKind;
    }
    return left.name.localeCompare(right.name);
  });

  const columnLines = columns.map((column) => `  ${buildSemanticColumnLine(column)}`);
  const constraintLines = constraints
    .map((constraint) => `  ${buildSemanticConstraintLine(constraint)}`)
    .filter(Boolean);

  const body = [...columnLines, ...constraintLines].join(',\n');
  return normalizeText(
    [`CREATE TABLE "${schema}"."${name}" (`, body, ')']
      .filter(Boolean)
      .join('\n')
  );
}

export const STATUS_LABELS: Record<DiffStatus, string> = {
  equal: 'Equal',
  new: 'New',
  deleted: 'Deleted',
  changed: 'Changed',
  conflict: 'Conflict'
};

export const ACTION_LABELS: Record<MergeAction, string> = {
  skip: 'Skip',
  keep_source: 'Keep Current',
  keep_target: 'Keep Reference',
  apply_source_to_target: 'Current -> Reference',
  apply_target_to_source: 'Reference -> Current',
  manual_merge: 'Manual Merge'
};

type ObjectKindGroup = 'schema' | 'table' | 'view' | 'routine' | 'sequence' | 'index' | 'trigger';

type ObjectRef = {
  kind: ObjectKindGroup;
  schema: string;
  name: string;
  key: string;
  object: SnapshotObject;
};

export function buildDiffTree(source: DatabaseSnapshot | null, target: DatabaseSnapshot | null): DiffTree {
  const rootMap = new Map<string, DiffNode>();
  const typeMaps = new Map<string, Map<string, DiffNode>>();
  const sourceObjects = indexSnapshotObjects(source);
  const targetObjects = indexSnapshotObjects(target);
  const allKeys = new Set<string>([...sourceObjects.keys(), ...targetObjects.keys()]);

  for (const key of [...allKeys].sort((left, right) => left.localeCompare(right))) {
    const sourceRef = sourceObjects.get(key) ?? null;
    const targetRef = targetObjects.get(key) ?? null;
    const node = buildObjectNode(sourceRef, targetRef);
    const schemaKey = node.path.split('.')[0] || 'public';
    const typeKey = groupKeyForNode(node);
    const schemaNode = ensureSchemaNode(rootMap, schemaKey);
    const typeNode = ensureTypeNode(schemaNode, typeMaps, schemaKey, typeKey);
    typeNode.children.push(node);
  }

  const nodes = [...rootMap.values()]
    .map((schemaNode) => {
      for (const typeNode of schemaNode.children) {
        typeNode.children.sort((left, right) => compareByStatusThenObjectAndName(left, right));
        const objectStatuses = typeNode.children.map((child) => child.status);
        if (objectStatuses.length > 0) {
          typeNode.status = aggregateStatus(objectStatuses);
          typeNode.sourceExists = typeNode.children.some((child) => child.sourceExists);
          typeNode.targetExists = typeNode.children.some((child) => child.targetExists);
          typeNode.sourceLabel = `${typeNode.children.filter((child) => child.sourceExists).length} objects`;
          typeNode.targetLabel = `${typeNode.children.filter((child) => child.targetExists).length} objects`;
        }
      }

      const childStatuses = schemaNode.children.map((child) => child.status);
      if (childStatuses.length > 0) {
        schemaNode.status = aggregateStatus(childStatuses);
        schemaNode.sourceExists = schemaNode.children.some((child) => child.sourceExists);
        schemaNode.targetExists = schemaNode.children.some((child) => child.targetExists);
        schemaNode.sourceLabel = `${schemaNode.children.filter((child) => child.sourceExists).length} groups`;
        schemaNode.targetLabel = `${schemaNode.children.filter((child) => child.targetExists).length} groups`;
      }
      schemaNode.children.sort((left, right) => compareByStatusThenGroupAndName(left, right));
      return schemaNode;
    })
    .sort((left, right) => compareByStatusThenName(left, right));

  const summary = summarize(nodes);
  return { nodes, summary };
}

export function extractFlattenedNodes(nodes: DiffNode[]): DiffNode[] {
  const result: DiffNode[] = [];
  const visit = (node: DiffNode): void => {
    result.push(node);
    for (const child of node.children ?? []) {
      visit(child);
    }
  };
  for (const node of nodes) {
    visit(node);
  }
  return result;
}

export function mapDiffNodes(nodes: DiffNode[], mapper: (node: DiffNode) => DiffNode): DiffNode[] {
  return nodes.map((node) => {
    const mapped = mapper(node);
    return {
      ...mapped,
      children: mapDiffNodes(mapped.children ?? [], mapper)
    };
  });
}

export function normalizeText(value: string): string {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function ensureSchemaNode(rootMap: Map<string, DiffNode>, schema: string): DiffNode {
  const schemaKey = schema || 'public';
  const existing = rootMap.get(schemaKey);
  if (existing) {
    return existing;
  }

  const schemaNode: DiffNode = {
    id: `schema:${schemaKey}`,
    type: 'schema',
    name: schemaKey,
    path: schemaKey,
    status: 'equal',
    sourceExists: true,
    targetExists: true,
    selectedAction: 'skip',
    canEditManually: false,
    children: []
  };
  rootMap.set(schemaKey, schemaNode);
  return schemaNode;
}

function ensureTypeNode(
  schemaNode: DiffNode,
  typeMaps: Map<string, Map<string, DiffNode>>,
  schemaKey: string,
  typeKey: string
): DiffNode {
  const schemaTypes = typeMaps.get(schemaKey) ?? new Map<string, DiffNode>();
  if (!typeMaps.has(schemaKey)) {
    typeMaps.set(schemaKey, schemaTypes);
  }

  const existing = schemaTypes.get(typeKey);
  if (existing) {
    return existing;
  }

  const typeNode: DiffNode = {
    id: `schema:${schemaKey}|group:${typeKey}`,
    type: 'group',
    name: labelForType(typeKey),
    path: `${schemaKey}.${typeKey}`,
    status: 'equal',
    sourceExists: true,
    targetExists: true,
    selectedAction: 'skip',
    canEditManually: false,
    sourceLabel: '0 objects',
    targetLabel: '0 objects',
    metadata: {
      groupKey: typeKey
    },
    children: []
  };
  schemaTypes.set(typeKey, typeNode);
  schemaNode.children.push(typeNode);
  return typeNode;
}

function summarize(nodes: DiffNode[]): DiffSummary {
  const flattened = extractFlattenedNodes(nodes);
  return {
    total: flattened.filter((node) => node.type !== 'schema' && node.type !== 'group').length,
    changed: flattened.filter((node) => node.type !== 'schema' && node.type !== 'group' && node.status === 'changed').length,
    newItems: flattened.filter((node) => node.type !== 'schema' && node.type !== 'group' && node.status === 'new').length,
    deleted: flattened.filter((node) => node.type !== 'schema' && node.type !== 'group' && node.status === 'deleted').length,
    conflicts: flattened.filter((node) => node.type !== 'schema' && node.type !== 'group' && node.status === 'conflict').length,
    equal: flattened.filter((node) => node.type !== 'schema' && node.type !== 'group' && node.status === 'equal').length
  };
}

function indexSnapshotObjects(snapshot: DatabaseSnapshot | null): Map<string, ObjectRef> {
  const map = new Map<string, ObjectRef>();
  if (!snapshot) {
    return map;
  }

  for (const table of snapshot.tables ?? []) {
    map.set(`table|${table.schema}|${table.name}`, {
      kind: 'table',
      schema: table.schema,
      name: table.name,
      key: `table|${table.schema}|${table.name}`,
      object: table
    });
  }

  for (const view of snapshot.views ?? []) {
    map.set(`view|${view.schema}|${view.name}`, {
      kind: 'view',
      schema: view.schema,
      name: view.name,
      key: `view|${view.schema}|${view.name}`,
      object: view
    });
  }

  for (const routine of snapshot.routines ?? []) {
    const routineSignature = String(routine.specificName ?? '').trim();
    map.set(`routine|${routine.kind}|${routine.schema}|${routine.name}|${routineSignature}`, {
      kind: 'routine',
      schema: routine.schema,
      name: routine.name,
      key: `routine|${routine.kind}|${routine.schema}|${routine.name}|${routineSignature}`,
      object: routine
    });
  }

  for (const sequence of snapshot.sequences ?? []) {
    map.set(`sequence|${sequence.schema}|${sequence.name}`, {
      kind: 'sequence',
      schema: sequence.schema,
      name: sequence.name,
      key: `sequence|${sequence.schema}|${sequence.name}`,
      object: sequence
    });
  }

  for (const index of snapshot.indexes ?? []) {
    map.set(`index|${index.schema}|${index.name}|${index.tableName}`, {
      kind: 'index',
      schema: index.schema,
      name: index.name,
      key: `index|${index.schema}|${index.name}|${index.tableName}`,
      object: index
    });
  }

  for (const trigger of snapshot.triggers ?? []) {
    map.set(`trigger|${trigger.schema}|${trigger.name}|${trigger.tableName}`, {
      kind: 'trigger',
      schema: trigger.schema,
      name: trigger.name,
      key: `trigger|${trigger.schema}|${trigger.name}|${trigger.tableName}`,
      object: trigger
    });
  }

  return map;
}

function compareByTypeAndName(left: DiffNode, right: DiffNode): number {
  const typeOrder: Record<string, number> = {
    group: 0,
    table: 0,
    view: 1,
    routine: 2,
    sequence: 3,
    index: 4,
    trigger: 5
  };
  const leftType = typeOrder[left.type] ?? 99;
  const rightType = typeOrder[right.type] ?? 99;
  if (leftType !== rightType) {
    return leftType - rightType;
  }
  return left.name.localeCompare(right.name);
}

function compareByStatusThenName(left: DiffNode, right: DiffNode): number {
  const statusOrder = diffStatusOrder(left.status) - diffStatusOrder(right.status);
  if (statusOrder !== 0) {
    return statusOrder;
  }
  return left.name.localeCompare(right.name);
}

function compareByStatusThenGroupAndName(left: DiffNode, right: DiffNode): number {
  const typeOrder: Record<string, number> = {
    table: 0,
    view: 1,
    function: 2,
    procedure: 3,
    sequence: 4,
    index: 5,
    trigger: 6
  };
  const statusOrder = diffStatusOrder(left.status) - diffStatusOrder(right.status);
  if (statusOrder !== 0) {
    return statusOrder;
  }
  const leftType = typeOrder[String(left.metadata?.['groupKey'] ?? '')] ?? 99;
  const rightType = typeOrder[String(right.metadata?.['groupKey'] ?? '')] ?? 99;
  if (leftType !== rightType) {
    return leftType - rightType;
  }
  return left.name.localeCompare(right.name);
}

function compareByStatusThenObjectAndName(left: DiffNode, right: DiffNode): number {
  const statusOrder = diffStatusOrder(left.status) - diffStatusOrder(right.status);
  if (statusOrder !== 0) {
    return statusOrder;
  }
  return left.name.localeCompare(right.name);
}

function diffStatusOrder(status: DiffStatus): number {
  switch (status) {
    case 'new':
      return 0;
    case 'changed':
      return 1;
    case 'conflict':
      return 2;
    case 'deleted':
      return 3;
    case 'equal':
    default:
      return 4;
  }
}

function groupKeyForNode(node: DiffNode): string {
  switch (node.type) {
    case 'table':
    case 'view':
    case 'sequence':
    case 'index':
    case 'trigger':
      return node.type;
    case 'function':
      return 'function';
    case 'procedure':
      return 'procedure';
    default:
      return node.type;
  }
}

function aggregateStatus(statuses: DiffStatus[]): DiffStatus {
  if (!statuses.length) {
    return 'equal';
  }
  if (statuses.every((status) => status === 'equal')) {
    return 'equal';
  }
  if (statuses.some((status) => status === 'conflict')) {
    return 'conflict';
  }
  if (statuses.some((status) => status === 'changed')) {
    return 'changed';
  }
  if (statuses.some((status) => status === 'new')) {
    return 'new';
  }
  return 'deleted';
}

function labelForType(typeKey: string): string {
  switch (typeKey) {
    case 'table':
      return 'Tables';
    case 'view':
      return 'Views';
    case 'function':
      return 'Functions';
    case 'procedure':
      return 'Procedures';
    case 'sequence':
      return 'Sequences';
    case 'index':
      return 'Indexes';
    case 'trigger':
      return 'Triggers';
    default:
      return typeKey;
  }
}

function buildObjectNode(sourceRef: ObjectRef | null, targetRef: ObjectRef | null): DiffNode {
  const object = sourceRef?.object ?? targetRef?.object;
  if (!object) {
    throw new Error('Cannot build diff node without object reference.');
  }

  switch (object.kind) {
    case 'TABLE':
      return buildTableNode(sourceRef, targetRef);
    case 'VIEW':
      return buildObjectLeafNode(sourceRef, targetRef, 'view');
    case 'SEQUENCE':
      return buildObjectLeafNode(sourceRef, targetRef, 'sequence');
    case 'INDEX':
      return buildIndexNode(sourceRef, targetRef);
    case 'TRIGGER':
      return buildTriggerNode(sourceRef, targetRef);
    default:
      return buildRoutineNode(sourceRef, targetRef);
  }
}

function buildIndexNode(sourceRef: ObjectRef | null, targetRef: ObjectRef | null): DiffNode {
  const object = sourceRef?.object ?? targetRef?.object;
  if (!object || !('definition' in object)) {
    throw new Error('Index snapshot is missing.');
  }
  const sourceIndex = sourceRef?.object ?? null;
  const targetIndex = targetRef?.object ?? null;
  const sourceDefinition = sourceIndex && 'definition' in sourceIndex ? sourceIndex.definition : undefined;
  const targetDefinition = targetIndex && 'definition' in targetIndex ? targetIndex.definition : undefined;
  const sourceExists = Boolean(sourceIndex);
  const targetExists = Boolean(targetIndex);
  const status = resolveStatus(sourceExists, targetExists, sourceDefinition, targetDefinition);
  return {
    id: `index|${object.schema}|${object.name}`,
    type: 'index',
    name: object.name,
    path: `${object.schema}.${object.name}`,
    status,
    sourceExists,
    targetExists,
    sourceHash: sourceDefinition ? tableSignature(sourceDefinition) : undefined,
    targetHash: targetDefinition ? tableSignature(targetDefinition) : undefined,
    sourceLabel: sourceDefinition ? 'definition available' : undefined,
    targetLabel: targetDefinition ? 'definition available' : undefined,
    sourceValue: sourceDefinition,
    targetValue: targetDefinition,
    selectedAction: defaultAction(sourceExists, targetExists, status),
    canEditManually: true,
    metadata: {
      tableName: (object as SnapshotIndexObject).tableName,
      constraintName: (object as SnapshotIndexObject & { constraintName?: string | null }).constraintName ?? null,
      constraintKind: (object as SnapshotIndexObject & { constraintKind?: string | null }).constraintKind ?? null
    },
    children: []
  };
}

function buildTriggerNode(sourceRef: ObjectRef | null, targetRef: ObjectRef | null): DiffNode {
  const object = sourceRef?.object ?? targetRef?.object;
  if (!object || !('definition' in object)) {
    throw new Error('Trigger snapshot is missing.');
  }
  const sourceTrigger = sourceRef?.object ?? null;
  const targetTrigger = targetRef?.object ?? null;
  const sourceDefinition = sourceTrigger && 'definition' in sourceTrigger ? sourceTrigger.definition : undefined;
  const targetDefinition = targetTrigger && 'definition' in targetTrigger ? targetTrigger.definition : undefined;
  const sourceExists = Boolean(sourceTrigger);
  const targetExists = Boolean(targetTrigger);
  const status = resolveStatus(sourceExists, targetExists, sourceDefinition, targetDefinition);
  return {
    id: `trigger|${object.schema}|${object.name}`,
    type: 'trigger',
    name: object.name,
    path: `${object.schema}.${object.name}`,
    status,
    sourceExists,
    targetExists,
    sourceHash: sourceDefinition ? tableSignature(sourceDefinition) : undefined,
    targetHash: targetDefinition ? tableSignature(targetDefinition) : undefined,
    sourceLabel: sourceDefinition ? 'definition available' : undefined,
    targetLabel: targetDefinition ? 'definition available' : undefined,
    sourceValue: sourceDefinition,
    targetValue: targetDefinition,
    selectedAction: defaultAction(sourceExists, targetExists, status),
    canEditManually: true,
    metadata: {
      tableName: (object as SnapshotTriggerObject).tableName
    },
    children: []
  };
}

function buildTableNode(sourceRef: ObjectRef | null, targetRef: ObjectRef | null): DiffNode {
  const sourceTable = sourceRef?.object && 'columns' in sourceRef.object ? sourceRef.object : null;
  const targetTable = targetRef?.object && 'columns' in targetRef.object ? targetRef.object : null;
  const table = sourceTable ?? targetTable;
  if (!table || !('columns' in table)) {
    throw new Error('Table snapshot is missing.');
  }

  const sourceExists = Boolean(sourceTable);
  const targetExists = Boolean(targetTable);
  const sourceHash = sourceTable ? tableSignature(buildTableSemanticText(sourceTable)) : undefined;
  const targetHash = targetTable ? tableSignature(buildTableSemanticText(targetTable)) : undefined;
  const status = resolveStatus(sourceExists, targetExists, sourceHash, targetHash);
  const node: DiffNode = {
    id: `table|${table.schema}|${table.name}`,
    type: 'table',
    name: table.name,
    path: `${table.schema}.${table.name}`,
    status,
    sourceExists,
    targetExists,
    sourceHash,
    targetHash,
    sourceLabel: sourceTable ? `${sourceTable.columns.length} columns` : undefined,
    targetLabel: targetTable ? `${targetTable.columns.length} columns` : undefined,
    sourceValue: sourceTable ? buildTableSemanticText(sourceTable) : undefined,
    targetValue: targetTable ? buildTableSemanticText(targetTable) : undefined,
    selectedAction: defaultAction(sourceExists, targetExists, status),
    canEditManually: true,
    metadata: {
      kind: 'table',
      schema: table.schema,
      tableName: table.name,
      sourceTable,
      targetTable
    },
    children: []
  };

  node.children = buildTableChildren(node, sourceTable, targetTable);
  return node;
}

function buildTableChildren(
  parent: DiffNode,
  sourceTable: SnapshotObject | null,
  targetTable: SnapshotObject | null
): DiffNode[] {
  const children: DiffNode[] = [];
  const sourceColumns = sourceTable && 'columns' in sourceTable ? sourceTable.columns : [];
  const targetColumns = targetTable && 'columns' in targetTable ? targetTable.columns : [];
  const columnMap = new Map<string, { source?: typeof sourceColumns[number]; target?: typeof targetColumns[number] }>();

  for (const column of sourceColumns ?? []) {
    const bucket = columnMap.get(column.name) ?? {};
    bucket.source = column;
    columnMap.set(column.name, bucket);
  }
  for (const column of targetColumns ?? []) {
    const bucket = columnMap.get(column.name) ?? {};
    bucket.target = column;
    columnMap.set(column.name, bucket);
  }

  for (const [name, bucket] of [...columnMap.entries()].sort((left, right) =>
    left[0].localeCompare(right[0])
  )) {
    const source = bucket.source;
    const target = bucket.target;
    const sourceHash = source ? tableSignature(JSON.stringify(source)) : undefined;
    const targetHash = target ? tableSignature(JSON.stringify(target)) : undefined;
    const status = resolveStatus(Boolean(source), Boolean(target), sourceHash, targetHash);
    children.push({
      id: `${parent.id}|column|${name}`,
      type: 'column',
      name,
      parentId: parent.id,
      path: `${parent.path}.${name}`,
      status,
      sourceExists: Boolean(source),
      targetExists: Boolean(target),
      sourceHash,
      targetHash,
      sourceLabel: source ? describeColumn(source) : undefined,
      targetLabel: target ? describeColumn(target) : undefined,
      sourceValue: source ? JSON.stringify(source, null, 2) : undefined,
      targetValue: target ? JSON.stringify(target, null, 2) : undefined,
      selectedAction: defaultAction(Boolean(source), Boolean(target), status),
      canEditManually: true,
      metadata: {
        kind: 'column',
        tableSchema: parent.metadata?.['schema'] ?? parent.path.split('.')[0],
        tableName: parent.metadata?.['tableName'] ?? parent.path.split('.')[1] ?? parent.name,
        sourceColumn: source,
        targetColumn: target
      },
      children: []
    });
  }

  const sourceConstraints = sourceTable && 'constraints' in sourceTable ? sourceTable.constraints : [];
  const targetConstraints = targetTable && 'constraints' in targetTable ? targetTable.constraints : [];
  appendNamedChildren(parent, 'constraint', sourceConstraints, targetConstraints, children);

  const sourceIndexes = sourceTable && 'indexes' in sourceTable ? sourceTable.indexes : [];
  const targetIndexes = targetTable && 'indexes' in targetTable ? targetTable.indexes : [];
  appendNamedChildren(parent, 'index', sourceIndexes, targetIndexes, children);

  const sourceTriggers = sourceTable && 'triggers' in sourceTable ? sourceTable.triggers : [];
  const targetTriggers = targetTable && 'triggers' in targetTable ? targetTable.triggers : [];
  appendNamedChildren(parent, 'trigger', sourceTriggers, targetTriggers, children);

  return children;
}

function appendNamedChildren<T extends { name: string; definition: string }>(
  parent: DiffNode,
  type: 'constraint' | 'index' | 'trigger',
  sourceItems: T[],
  targetItems: T[],
  children: DiffNode[]
): void {
  const map = new Map<string, { source?: T; target?: T }>();
  for (const item of sourceItems ?? []) {
    const bucket = map.get(item.name) ?? {};
    bucket.source = item;
    map.set(item.name, bucket);
  }
  for (const item of targetItems ?? []) {
    const bucket = map.get(item.name) ?? {};
    bucket.target = item;
    map.set(item.name, bucket);
  }

  for (const [name, bucket] of [...map.entries()].sort((left, right) => left[0].localeCompare(right[0]))) {
    const source = bucket.source;
    const target = bucket.target;
    const sourceSignature = constraintSignature(type, source?.definition);
    const targetSignature = constraintSignature(type, target?.definition);
    const status = resolveStatus(Boolean(source), Boolean(target), sourceSignature, targetSignature);
    children.push({
      id: `${parent.id}|${type}|${name}`,
      type,
      name,
      parentId: parent.id,
      path: `${parent.path}.${name}`,
      status,
      sourceExists: Boolean(source),
      targetExists: Boolean(target),
      sourceHash: sourceSignature,
      targetHash: targetSignature,
      sourceLabel: source?.definition,
      targetLabel: target?.definition,
      sourceValue: source?.definition,
      targetValue: target?.definition,
      selectedAction: defaultAction(Boolean(source), Boolean(target), status),
      canEditManually: true,
      metadata: {
        kind: type,
        tableSchema: parent.metadata?.['schema'] ?? parent.path.split('.')[0],
        tableName: parent.metadata?.['tableName'] ?? parent.path.split('.')[1] ?? parent.name,
        sourceObject: source,
        targetObject: target,
        constraintName:
          type === 'index'
            ? String((source as SnapshotIndex | undefined)?.constraintName ?? (target as SnapshotIndex | undefined)?.constraintName ?? '').trim() || null
            : null,
        constraintKind:
          type === 'index'
            ? ((source as SnapshotIndex | undefined)?.constraintKind ?? (target as SnapshotIndex | undefined)?.constraintKind ?? null)
            : null
      },
      children: []
    });
  }
}

function buildObjectLeafNode(sourceRef: ObjectRef | null, targetRef: ObjectRef | null, type: 'view' | 'sequence'): DiffNode {
  const object = sourceRef?.object ?? targetRef?.object;
  if (!object) {
    throw new Error('Leaf object is missing.');
  }
  const sourceObject = sourceRef?.object ?? null;
  const targetObject = targetRef?.object ?? null;
  const sourceDefinition = sourceObject && 'definition' in sourceObject ? sourceObject.definition : undefined;
  const targetDefinition = targetObject && 'definition' in targetObject ? targetObject.definition : undefined;
  const sourceExists = Boolean(sourceObject);
  const targetExists = Boolean(targetObject);
  const status = resolveStatus(sourceExists, targetExists, sourceDefinition, targetDefinition);

  return {
    id: `${type}|${object.schema}|${object.name}`,
    type,
    name: object.name,
    path: `${object.schema}.${object.name}`,
    status,
    sourceExists,
    targetExists,
    sourceHash: sourceDefinition ? tableSignature(sourceDefinition) : undefined,
    targetHash: targetDefinition ? tableSignature(targetDefinition) : undefined,
    sourceLabel: sourceDefinition ? 'definition available' : undefined,
    targetLabel: targetDefinition ? 'definition available' : undefined,
    sourceValue: sourceDefinition,
    targetValue: targetDefinition,
    selectedAction: defaultAction(sourceExists, targetExists, status),
    canEditManually: true,
    metadata: {
      kind: type,
      schema: object.schema,
      sourceObject: sourceObject,
      targetObject: targetObject
    },
    children: []
  };
}

function buildRoutineNode(sourceRef: ObjectRef | null, targetRef: ObjectRef | null): DiffNode {
  const object = sourceRef?.object ?? targetRef?.object;
  if (!object || !('definition' in object)) {
    throw new Error('Routine snapshot is missing.');
  }
  const sourceRoutine = sourceRef?.object ?? null;
  const targetRoutine = targetRef?.object ?? null;
  const sourceDefinition = sourceRoutine && 'definition' in sourceRoutine ? sourceRoutine.definition : undefined;
  const targetDefinition = targetRoutine && 'definition' in targetRoutine ? targetRoutine.definition : undefined;
  const sourceExists = Boolean(sourceRoutine);
  const targetExists = Boolean(targetRoutine);
  const status = resolveStatus(sourceExists, targetExists, sourceDefinition, targetDefinition);
  const children: DiffNode[] = [];

  const sourceSignature = sourceRoutine && 'specificName' in sourceRoutine ? sourceRoutine.specificName : undefined;
  const targetSignature = targetRoutine && 'specificName' in targetRoutine ? targetRoutine.specificName : undefined;

  return {
    id: `${object.kind.toLowerCase()}|${object.schema}|${object.name}|${sourceSignature ?? targetSignature ?? ''}`,
    type: object.kind === 'FUNCTION' ? 'function' : 'procedure',
    name: object.name,
    path: `${object.schema}.${object.name}(${sourceSignature ?? targetSignature ?? ''})`,
    status,
    sourceExists,
    targetExists,
    sourceHash: sourceDefinition ? tableSignature(sourceDefinition) : undefined,
    targetHash: targetDefinition ? tableSignature(targetDefinition) : undefined,
    sourceLabel: sourceDefinition ? 'definition available' : undefined,
    targetLabel: targetDefinition ? 'definition available' : undefined,
    sourceValue: sourceDefinition,
    targetValue: targetDefinition,
    selectedAction: defaultAction(sourceExists, targetExists, status),
    canEditManually: true,
    metadata: {
      kind: object.kind.toLowerCase(),
      schema: object.schema,
      sourceRoutine,
      targetRoutine,
      sourceReturns: sourceRoutine && 'returns' in sourceRoutine ? sourceRoutine.returns ?? '' : '',
      targetReturns: targetRoutine && 'returns' in targetRoutine ? targetRoutine.returns ?? '' : ''
    },
    children
  };
}

function resolveStatus(
  sourceExists: boolean,
  targetExists: boolean,
  sourceValue?: string,
  targetValue?: string
): DiffStatus {
  if (sourceExists && targetExists) {
    const left = normalizeText(String(sourceValue ?? ''));
    const right = normalizeText(String(targetValue ?? ''));
    if (left === right) {
      return 'equal';
    }
    return 'changed';
  }
  if (sourceExists && !targetExists) {
    return 'new';
  }
  if (!sourceExists && targetExists) {
    return 'deleted';
  }
  return 'conflict';
}

function defaultAction(sourceExists: boolean, targetExists: boolean, status: DiffStatus): MergeAction {
  if (status === 'equal') {
    return 'skip';
  }
  if (sourceExists && !targetExists) {
    return 'apply_source_to_target';
  }
  if (!sourceExists && targetExists) {
    return 'apply_target_to_source';
  }
  if (status === 'changed') {
    return 'manual_merge';
  }
  return 'skip';
}

function describeColumn(column: { dataType: string; nullable: boolean; defaultValue: string }): string {
  const nullLabel = column.nullable ? 'nullable' : 'not null';
  const defaultLabel = column.defaultValue ? ` default ${column.defaultValue}` : '';
  return `${column.dataType} ${nullLabel}${defaultLabel}`.trim();
}

function tableSignature(value: string): string {
  return normalizeText(value)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*\)\s*/g, ')');
}

function normalizeTableDefinition(definition: string): string {
  const lines = String(definition ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n');

  const normalized = lines.map((line) => {
    const trimmed = String(line ?? '').trim();
    if (!trimmed || !/check\s*\(/i.test(trimmed)) {
      return trimmed;
    }

    const trailingComma = /,\s*$/.test(trimmed) ? ',' : '';
    const content = trimmed.replace(/,\s*$/, '');
    const canonical = canonicalizeCheckConstraintDefinition(content);
    return `${canonical}${trailingComma}`;
  });

  return normalized.join('\n');
}

function buildSemanticColumnLine(column: {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string;
  identity?: boolean;
  generated?: boolean;
}): string {
  const parts = [`"${column.name}"`, column.dataType];
  if (column.identity) {
    parts.push('generated by default as identity');
  }
  if (column.generated) {
    parts.push('generated always');
  }
  if (column.defaultValue) {
    parts.push(`default ${column.defaultValue}`);
  }
  if (!column.nullable) {
    parts.push('not null');
  }
  return parts.join(' ').trim();
}

function buildSemanticConstraintLine(constraint: SnapshotConstraint): string {
  const text = String(constraint.definition ?? '').trim();
  if (text) {
    return canonicalizeConstraintDefinition(text);
  }

  const columns = (constraint.columns ?? []).map((value) => `"${String(value ?? '').trim()}"`).filter(Boolean);
  switch (constraint.kind) {
    case 'PRIMARY KEY':
      return `constraint "${constraint.name}" primary key (${columns.join(', ')})`;
    case 'UNIQUE':
      return `constraint "${constraint.name}" unique (${columns.join(', ')})`;
    case 'FOREIGN KEY':
      return `constraint "${constraint.name}" foreign key (${columns.join(', ')})`;
    case 'CHECK':
    default:
      return `constraint "${constraint.name}" check ()`;
  }
}

function constraintSignature(type: 'constraint' | 'index' | 'trigger', definition?: string): string | undefined {
  const text = normalizeText(String(definition ?? ''));
  if (!text) {
    return undefined;
  }

  if (type === 'constraint') {
    return tableSignature(canonicalizeConstraintDefinition(text));
  }

  return tableSignature(text);
}

function canonicalizeConstraintDefinition(definition: string): string {
  const text = String(definition ?? '').trim();
  if (!text) {
    return '';
  }

  if (/^\s*CHECK\s*\(/i.test(text) || /\bCHECK\s*\(/i.test(text)) {
    return canonicalizeCheckConstraintDefinition(text);
  }

  return text
    .replace(/\s+/g, ' ')
    .replace(/::character varying::text/gi, '::character varying')
    .replace(/::varchar::text/gi, '::varchar')
    .replace(/::text\[\]/gi, '')
    .replace(/\bANY\s*\(\s*ARRAY\s*\[/gi, 'ANY(ARRAY[')
    .replace(/\s*\]\s*\)/g, '])')
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*\)\s*/g, ')')
    .trim()
    .toLowerCase();
}

function canonicalizeCheckConstraintDefinition(definition: string): string {
  let text = String(definition ?? '')
    .replace(/^\s*CONSTRAINT\s+"?[^"]+"?\s+/i, '')
    .replace(/^\s*CHECK\s*\(/i, '(')
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s*,\s*/g, ',')
    .replace(/\bANY\s*\(\s*ARRAY\s*\[/gi, 'ANY(ARRAY[')
    .replace(/\s*\]\s*\)/g, '])')
    .trim();

  const castPattern = /::\s*(?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_"]*(?:\s+[a-zA-Z_][a-zA-Z0-9_"]*)*)(?:\s*\[[^\]]*\])?(?:\s*\([^)]*\))?/g;
  let previous = '';
  while (text !== previous) {
    previous = text;
    text = text.replace(castPattern, '');
  }

  return text
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s*,\s*/g, ',')
    .replace(/\bANY\s*\(\s*ARRAY\s*\[/gi, 'ANY(ARRAY[')
    .replace(/\s*\]\s*\)/g, '])')
    .trim()
    .toLowerCase();
}

type SnapshotRoutineParameter = {
  name: string;
  mode: string;
  dataType: string;
  ordinalPosition: number;
};
