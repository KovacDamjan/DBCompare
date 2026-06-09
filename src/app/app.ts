import { CommonModule } from '@angular/common';
import { Component, ElementRef, HostListener, OnDestroy, OnInit, ViewChild, computed, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ACTION_LABELS,
  DiffNode,
  DiffSummary,
  DiffStatus,
  MergeAction,
  STATUS_LABELS,
  buildDiffTree,
  extractFlattenedNodes,
  mapDiffNodes
} from './diff-engine';
import {
  ConnectionDraft,
  ConnectionState,
  DatabaseSnapshot,
  DEFAULT_SOURCE,
  DEFAULT_TARGET,
  SnapshotTable,
  SnapshotSummary
} from './db-model';

type UiSide = 'source' | 'target';
type AppInfo = { name: string; version: string; platform: string };
type PatchPreviewScope = 'selected' | 'batch';
type WorkspaceProfile = {
  id: string;
  name: string;
  source: ConnectionDraft;
  target: ConnectionDraft;
  compareDirection: 'source-to-target' | 'target-to-source';
  savedAt: number;
};
type UpdateState = {
  supported: boolean;
  checking: boolean;
  available: boolean;
  downloading: boolean;
  downloaded: boolean;
  installing: boolean;
  version: string;
  progress: number;
  lastChecked: string;
  message: string;
  error: string;
};

type PersistedWorkspaceState = {
  source?: ConnectionDraft;
  target?: ConnectionDraft;
  compareDirection?: 'source-to-target' | 'target-to-source';
  selectedProfileId?: string;
  profileNameDraft?: string;
};

type PersistedDbCompareState = {
  workspace?: PersistedWorkspaceState;
  profiles?: WorkspaceProfile[];
};

type DdlDiffStatus = 'equal' | 'changed' | 'source-only' | 'target-only';
type DdlDiffRow = {
  leftLine: number | null;
  rightLine: number | null;
  leftText: string;
  rightText: string;
  leftHtml: string;
  rightHtml: string;
  status: DdlDiffStatus;
};

type InlineDiffKind = 'equal' | 'changed' | 'source-only' | 'target-only';

type PatchPreviewLine = {
  text: string;
  html: string;
  kind: 'comment' | 'statement' | 'keyword' | 'blank';
};

type DependencyWarningSeverity = 'info' | 'warning' | 'error';

type DependencyWarning = {
  severity: DependencyWarningSeverity;
  path: string;
  message: string;
};

type ExecutionLogLevel = 'info' | 'success' | 'warning' | 'error';

type ExecutionLogEntry = {
  id: string;
  timestamp: number;
  level: ExecutionLogLevel;
  title: string;
  message: string;
  sql?: string;
  path?: string;
  direction?: string;
};

function createConnectionState(draft: ConnectionDraft): ConnectionState {
  return {
    ...draft,
    testStatus: 'idle',
    testMessage: '',
    snapshotStatus: 'idle',
    snapshotMessage: ''
  };
}

function summarizeSnapshot(snapshot: DatabaseSnapshot | null): SnapshotSummary {
  if (!snapshot) {
    return {
      schemas: 0,
      tables: 0,
      views: 0,
      routines: 0,
      sequences: 0,
      totalObjects: 0
    };
  }

  return {
    schemas: snapshot.schemas.length,
    tables: snapshot.tables.length,
    views: snapshot.views.length,
    routines: snapshot.routines.length,
    sequences: snapshot.sequences.length,
    totalObjects:
      snapshot.tables.length +
      snapshot.views.length +
      snapshot.routines.length +
      snapshot.sequences.length +
      snapshot.indexes.length +
      snapshot.triggers.length
  };
}

function emptySummary(): DiffSummary {
  return {
    total: 0,
    changed: 0,
    newItems: 0,
    deleted: 0,
    conflicts: 0,
    equal: 0
  };
}

@Component({
  selector: 'app-root',
  imports: [CommonModule, FormsModule],
  templateUrl: './app.html',
  styleUrl: './app.scss'
})
export class App implements OnInit, OnDestroy {
  @ViewChild('profileImportInput') private profileImportInput?: ElementRef<HTMLInputElement>;
  protected readonly appTitle = signal('DBCompare');
  protected readonly appInfo = signal<AppInfo | null>(null);
  protected readonly updateStatus = signal<UpdateState | null>(null);
  protected readonly source = signal<ConnectionState>(createConnectionState({ ...DEFAULT_SOURCE }));
  protected readonly target = signal<ConnectionState>(createConnectionState({ ...DEFAULT_TARGET }));
  protected readonly workspaceProfiles = signal<WorkspaceProfile[]>([]);
  protected readonly selectedProfileId = signal<string>('');
  protected readonly profileNameDraft = signal<string>('Default');
  protected readonly compareDirection = signal<'source-to-target' | 'target-to-source'>(
    'source-to-target'
  );
  protected readonly compareNotice = signal<string>('');
  protected readonly selectedNodeId = signal<string>('table|public|customer');
  protected readonly sourceSnapshot = signal<DatabaseSnapshot | null>(null);
  protected readonly targetSnapshot = signal<DatabaseSnapshot | null>(null);
  protected readonly diffTree = signal<DiffNode[]>([]);
  protected readonly expandedNodeIds = signal<string[]>([]);
  protected readonly patchPreview = signal<string>('');
  protected readonly patchPreviewScope = signal<PatchPreviewScope>('selected');
  protected readonly executionLog = signal<ExecutionLogEntry[]>([]);
  protected readonly explorerWidth = signal<number>(540);
  protected readonly isResizingExplorer = signal<boolean>(false);
  protected readonly showEqualNodes = signal<boolean>(false);
  private updateStatusUnsubscribe: (() => void) | null = null;
  protected readonly snapshotSummary = computed(() => ({
    source: summarizeSnapshot(this.sourceSnapshot()),
    target: summarizeSnapshot(this.targetSnapshot())
  }));

  protected readonly summary = computed<DiffSummary>(() => {
    const nodes = extractFlattenedNodes(this.diffTree());
    const meaningful = nodes.filter((node) => node.type !== 'schema' && node.type !== 'group');
    if (!meaningful.length) {
      return emptySummary();
    }

    return {
      total: meaningful.length,
      changed: meaningful.filter((node) => node.status === 'changed').length,
      newItems: meaningful.filter((node) => node.status === 'new').length,
      deleted: meaningful.filter((node) => node.status === 'deleted').length,
      conflicts: meaningful.filter((node) => node.status === 'conflict').length,
      equal: meaningful.filter((node) => node.status === 'equal').length
    };
  });

  protected readonly selectedNode = computed(() => {
    if (this.pendingActions() === 0) {
      return null;
    }
    return this.selectedNodeRecord();
  });

  protected readonly selectedNodeRecord = computed(() => {
    const nodeId = this.selectedNodeId();
    if (!nodeId) {
      return null;
    }
    return extractFlattenedNodes(this.diffTree()).find((node) => node.id === nodeId) ?? null;
  });

  protected readonly ddlDiffRows = computed(() => {
    this.compareDirection();
    return this.buildDdlDiffRows(this.selectedNode());
  });

  protected readonly pendingActions = computed(() =>
    extractFlattenedNodes(this.visibleDiffTree()).filter(
      (node) => node.type !== 'schema' && node.type !== 'group' && node.status !== 'equal'
    ).length
  );

  protected readonly workbenchColumns = computed(() => `${this.explorerWidth()}px 8px minmax(0, 1fr)`);

  protected readonly visibleDiffTree = computed(() => this.filterVisibleDiffNodes(this.diffTree()));
  protected readonly patchPreviewLines = computed(() => this.buildPatchPreviewLines(this.patchPreview()));
  protected readonly patchPreviewScopeLabel = computed(() =>
    this.patchPreviewScope() === 'selected' ? 'Selected object' : 'All selected'
  );
  protected readonly selectedDependencyWarnings = computed(() =>
    this.buildDependencyWarningsForNodes(this.currentSelectionNodes(this.selectedNodeRecord()))
  );

  protected readonly directionLabel = computed(() =>
    this.compareDirection() === 'source-to-target'
      ? 'Current state -> Reference'
      : 'Reference -> Current state'
  );

  protected readonly currentSideLabel = computed(() => 'Current state');

  protected readonly referenceSideLabel = computed(() => 'Reference');

  protected readonly statusLegend: DiffStatus[] = ['new', 'deleted', 'changed', 'conflict', 'equal'];
  protected readonly actionLegend: MergeAction[] = [
    'skip',
    'keep_source',
    'keep_target',
    'apply_source_to_target',
    'apply_target_to_source',
    'manual_merge'
  ];

  protected readonly ACTION_LABELS = ACTION_LABELS;
  protected readonly STATUS_LABELS = STATUS_LABELS;

  async ngOnInit(): Promise<void> {
    await this.loadWorkspaceState();
    const api = this.api();
    if (!api) {
      return;
    }

    try {
      this.updateStatus.set(await api.getUpdateStatus());
    } catch {
      // Update status is optional in dev/browser mode.
    }
    this.updateStatusUnsubscribe = api.onUpdateStatus((state) => {
      this.updateStatus.set(state);
    });
    try {
      const info = await api.getAppInfo();
      this.appInfo.set(info);
      this.appTitle.set(info.name || 'DBCompare');
    } catch {
      // App info is optional.
    }
  }

  protected trackById(_: number, node: DiffNode): string {
    return node.id;
  }

  protected setCompareDirection(direction: 'source-to-target' | 'target-to-source'): void {
    if (this.compareDirection() !== direction) {
      this.diffTree.set(
        mapDiffNodes(this.diffTree(), (node) => ({
          ...node,
          selectedAction: this.mirrorActionForDirection(node.selectedAction)
        }))
      );
    }
    this.compareDirection.set(direction);
    this.persistWorkspaceState();
    this.refreshPatchPreviewForCurrentScope();
  }

  protected saveWorkspaceProfile(): void {
    const name = this.profileNameDraft().trim() || 'Workspace profile';
    const profile: WorkspaceProfile = {
      id: crypto.randomUUID(),
      name,
      source: this.pickDraft(this.source()),
      target: this.pickDraft(this.target()),
      compareDirection: this.compareDirection(),
      savedAt: Date.now()
    };
    this.workspaceProfiles.set([profile, ...this.workspaceProfiles()]);
    this.selectedProfileId.set(profile.id);
    this.persistWorkspaceProfiles();
  }

  protected loadWorkspaceProfile(profileId: string): void {
    const profile = this.workspaceProfiles().find((item) => item.id === profileId) ?? null;
    if (!profile) {
      return;
    }
    this.source.set(createConnectionState(profile.source));
    this.target.set(createConnectionState(profile.target));
    this.compareDirection.set(profile.compareDirection);
    this.selectedProfileId.set(profile.id);
    this.profileNameDraft.set(profile.name);
    this.sourceSnapshot.set(null);
    this.targetSnapshot.set(null);
    this.diffTree.set([]);
    this.expandedNodeIds.set([]);
    this.patchPreview.set('');
    this.compareNotice.set('');
    this.showEqualNodes.set(false);
    this.persistWorkspaceState();
  }

  protected deleteWorkspaceProfile(profileId: string): void {
    const next = this.workspaceProfiles().filter((item) => item.id !== profileId);
    this.workspaceProfiles.set(next);
    if (this.selectedProfileId() === profileId) {
      this.selectedProfileId.set(next[0]?.id ?? '');
    }
    this.persistWorkspaceProfiles();
  }

  protected openProfileImportDialog(): void {
    this.profileImportInput?.nativeElement.click();
  }

  protected async importWorkspaceProfilesFromFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0] ?? null;
    if (!file) {
      return;
    }

    try {
      const raw = await file.text();
      const parsed = JSON.parse(raw) as unknown;
      const imported = this.normalizeImportedProfiles(parsed);
      if (!imported.length) {
        this.patchPreview.set('Import skipped: no valid profiles found in the file.');
        return;
      }
      const merged = this.mergeProfiles(imported, this.workspaceProfiles());
      this.workspaceProfiles.set(merged);
      this.selectedProfileId.set(merged[0]?.id ?? '');
      this.profileNameDraft.set(merged[0]?.name ?? this.profileNameDraft());
      this.persistWorkspaceProfiles();
      this.patchPreview.set(`Imported ${imported.length} profile(s).`);
    } catch (error) {
      this.patchPreview.set(`Import failed: ${this.errorMessage(error)}`);
    } finally {
      if (input) {
        input.value = '';
      }
    }
  }

  protected exportWorkspaceProfiles(): void {
    const payload = JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        version: 1,
        profiles: this.workspaceProfiles()
      },
      null,
      2
    );
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `DBCompare-profiles-${new Date().toISOString().slice(0, 10)}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  protected async testSideConnection(side: UiSide): Promise<void> {
    const api = this.requireApi();
    if (!api) {
      this.setSideTestState(side, 'error', 'Electron bridge is unavailable in browser mode.');
      return;
    }

    this.setSideTestState(side, 'loading', 'Testing connection...');
    try {
      const connection = this.sideState(side);
      const result = await api.testConnection(connection);
      this.setSideTestState(side, result.ok ? 'ok' : 'error', result.message);
    } catch (error) {
      this.setSideTestState(side, 'error', this.errorMessage(error));
    }
  }

  protected async loadSideSnapshot(side: UiSide, compareAfterLoad = true): Promise<boolean> {
    const api = this.requireApi();
    if (!api) {
      this.setSideSnapshotState(side, 'error', 'Electron bridge is unavailable in browser mode.');
      return false;
    }

    this.setSideSnapshotState(side, 'loading', 'Loading snapshot...');
    try {
      const connection = this.sideState(side);
      const snapshot = await api.loadSnapshot(side, connection);
      if (side === 'source') {
        this.sourceSnapshot.set(snapshot);
      } else {
        this.targetSnapshot.set(snapshot);
      }
      this.setSideSnapshotState(
        side,
        'ready',
        `Loaded ${summarizeSnapshot(snapshot).totalObjects} object(s).`
      );
      if (compareAfterLoad) {
        await this.compareNow();
      }
      return true;
    } catch (error) {
      this.setSideSnapshotState(side, 'error', this.errorMessage(error));
      return false;
    }
  }

  protected async compareNow(): Promise<void> {
    if (!this.hasComparableConnection('source') || !this.hasComparableConnection('target')) {
      this.compareNotice.set('Both Current state and Reference databases are required to refresh and compare.');
      return;
    }

    this.compareNotice.set('Refreshing both databases...');
    const [sourceOk, targetOk] = await Promise.all([
      this.loadSideSnapshot('source', false),
      this.loadSideSnapshot('target', false)
    ]);
    if (!sourceOk || !targetOk) {
      this.compareNotice.set('Refresh failed. Both databases must be reachable to compare.');
      return;
    }

    this.compareNotice.set('');
    this.rebuildDiffTree();
  }

  protected generatePatchPreview(): void {
    this.patchPreviewScope.set('selected');
    this.patchPreview.set(this.buildPatchTextForSelection());
  }

  protected generateBatchPatchPreview(): void {
    this.patchPreviewScope.set('batch');
    this.patchPreview.set(this.buildPatchTextForBatch());
  }

  protected async exportPatchPreview(): Promise<void> {
    await this.exportPatchText(this.buildPatchTextForSelection());
  }

  protected async exportBatchPatchPreview(): Promise<void> {
    await this.exportPatchText(this.buildPatchTextForBatch());
  }

  protected swapSides(): void {
    const source = this.source();
    const target = this.target();
    const sourceSnapshot = this.sourceSnapshot();
    const targetSnapshot = this.targetSnapshot();

    this.source.set({
      ...target,
      label: 'Current state'
    });
    this.target.set({
      ...source,
      label: 'Reference'
    });
    this.sourceSnapshot.set(targetSnapshot);
    this.targetSnapshot.set(sourceSnapshot);
    this.diffTree.set(
      mapDiffNodes(this.diffTree(), (node) => ({
        ...node,
        selectedAction: this.mirrorActionForDirection(node.selectedAction)
      }))
    );
    this.compareDirection.set(
      this.compareDirection() === 'source-to-target' ? 'target-to-source' : 'source-to-target'
    );
    this.persistWorkspaceState();
    this.rebuildDiffTree();
  }

  protected selectNode(nodeId: string): void {
    this.selectedNodeId.set(nodeId);
    this.expandAncestorsFor(nodeId);
  }

  protected toggleNodeExpansion(nodeId: string): void {
    const current = this.expandedNodeIds();
    if (current.includes(nodeId)) {
      this.expandedNodeIds.set(current.filter((id) => id !== nodeId));
      return;
    }
    this.expandedNodeIds.set([...current, nodeId]);
  }

  protected isExpanded(nodeId: string): boolean {
    return this.expandedNodeIds().includes(nodeId);
  }

  protected updateConnection(side: UiSide, key: keyof ConnectionDraft, value: string): void {
    const current = this.sideState(side);
    const nextValue = key === 'password' ? String(value ?? '') : value;
    const next = { ...current, [key]: nextValue } as ConnectionState;
    this.setSideState(side, next);
    this.persistWorkspaceState();
  }

  protected updateAction(nodeId: string, action: MergeAction): void {
    const nextTree = mapDiffNodes(this.diffTree(), (node) =>
      node.id === nodeId ? { ...node, selectedAction: action } : node
    );
    this.diffTree.set(nextTree);
    this.syncSelectionWithVisibility();
  }

  protected setActionForChildren(nodeId: string, action: MergeAction): void {
    const nextTree = this.updateNodeSubtree(this.diffTree(), nodeId, (node, isDescendant) =>
      node.id === nodeId || isDescendant ? { ...node, selectedAction: action } : node
    );
    this.diffTree.set(nextTree);
  }

  protected setActionForSelectedNode(action: MergeAction): void {
    const selected = this.selectedNode();
    if (!selected) {
      return;
    }
    this.updateAction(selected.id, action);
  }

  protected setActionForSelectedSubtree(action: MergeAction): void {
    const selected = this.selectedNode();
    if (!selected) {
      return;
    }
    this.setActionForChildren(selected.id, action);
  }

  protected actionClass(action: MergeAction): string {
    return `action-${action}`;
  }

  protected statusClass(status: DiffStatus): string {
    return `status-${status}`;
  }

  protected displayStatus(status: DiffStatus): DiffStatus {
    if (status === 'new' || status === 'deleted') {
      return this.compareDirection() === 'source-to-target'
        ? status
        : status === 'new'
          ? 'deleted'
          : 'new';
    }

    return status;
  }

  protected nodeIndent(node: DiffNode): string {
    return `${Math.min(Math.max(node.path.split('.').length - 1, 0), 4) * 18}px`;
  }

  protected summaryLine(node: DiffNode): string {
    const source = node.sourceLabel || (node.sourceExists ? 'exists' : 'missing');
    const target = node.targetLabel || (node.targetExists ? 'exists' : 'missing');
    return `${source} | ${target}`;
  }

  protected sourcePresenceLabel(node: DiffNode): string {
    return node.sourceExists ? 'C' : 'C-';
  }

  protected targetPresenceLabel(node: DiffNode): string {
    return node.targetExists ? 'R' : 'R-';
  }

  protected formatConnectionLabel(connection: ConnectionState): string {
    return `${connection.host}:${connection.port}/${connection.database}`;
  }

  protected flatChildren(node: DiffNode): DiffNode[] {
    return node.children ?? [];
  }

  protected ddlRowClass(status: DdlDiffStatus): string {
    return `ddl-${this.displayDdlStatus(status)}`;
  }

  protected displayDdlStatus(status: DdlDiffStatus): DdlDiffStatus {
    if (status === 'source-only' || status === 'target-only') {
      return this.compareDirection() === 'source-to-target'
        ? status
        : status === 'source-only'
          ? 'target-only'
          : 'source-only';
    }

    return status;
  }

  protected treeRowClass(status: DiffStatus, action: MergeAction = 'skip'): string {
    return `tree-${this.displayStatus(status)}`;
  }

  protected nodeIcon(node: DiffNode): string {
    switch (this.nodeIconKey(node)) {
      case 'schema':
        return 'SC';
      case 'table':
        return 'TB';
      case 'view':
        return 'VW';
      case 'function':
        return 'FN';
      case 'procedure':
        return 'PR';
      case 'sequence':
        return 'SQ';
      case 'index':
        return 'IX';
      case 'trigger':
        return 'TR';
      case 'column':
        return 'CL';
      default:
        return 'DB';
    }
  }

  protected patchPreviewHtml(): PatchPreviewLine[] {
    return this.patchPreviewLines();
  }

  protected warningClass(severity: DependencyWarningSeverity): string {
    return `warning-${severity}`;
  }

  protected toggleEqualNodesVisibility(): void {
    this.showEqualNodes.update((value) => !value);
    this.syncSelectionWithVisibility();
  }

  protected expandAllNodes(): void {
    const next = extractFlattenedNodes(this.diffTree())
      .filter((node) => node.children.length > 0)
      .map((node) => node.id);
    this.expandedNodeIds.set([...new Set(next)]);
  }

  protected collapseAllNodes(): void {
    this.expandedNodeIds.set([]);
    this.syncSelectionWithVisibility();
  }

  private collectTransferNodes(node: DiffNode): DiffNode[] {
    const visit = (current: DiffNode): DiffNode[] => {
      const descendants = (current.children ?? []).flatMap((child) => visit(child));
      if (current.type === 'schema' || current.type === 'group') {
        return descendants;
      }
      return [current, ...descendants];
    };

    const items = visit(node);
    return items.length > 0 ? items : [node];
  }

  private transferPriority(node: DiffNode): number {
    if (node.type === 'schema' || node.type === 'group') {
      return 99;
    }

    if (node.type === 'constraint') {
      const kind = String(
        (node.metadata?.['sourceObject'] as Record<string, unknown> | null)?.['kind'] ??
          (node.metadata?.['targetObject'] as Record<string, unknown> | null)?.['kind'] ??
          ''
      ).trim();
      return kind === 'FOREIGN KEY' ? 3 : 1;
    }

    if (node.type === 'column') {
      return 1;
    }

    if (node.type === 'index' || node.type === 'trigger') {
      return 2;
    }

    return 0;
  }

  protected visibleObjectCount(): number {
    return extractFlattenedNodes(this.visibleDiffTree()).filter(
      (node) => node.type !== 'schema' && node.type !== 'group'
    ).length;
  }

  protected clearExecutionLog(): void {
    this.executionLog.set([]);
  }

  private appendExecutionLog(entry: Omit<ExecutionLogEntry, 'id' | 'timestamp'>): void {
    const nextEntry: ExecutionLogEntry = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      ...entry
    };
    const current = this.executionLog();
    const next = [...current, nextEntry].slice(-80);
    this.executionLog.set(next);
  }

  protected selectProfileDraftName(name: string): void {
    this.profileNameDraft.set(name);
  }

  protected sourceSummaryLabel(): string {
    const summary = this.snapshotSummary().source;
    return `${summary.totalObjects} objects, ${summary.schemas} schemas`;
  }

  protected targetSummaryLabel(): string {
    const summary = this.snapshotSummary().target;
    return `${summary.totalObjects} objects, ${summary.schemas} schemas`;
  }

  protected appInfoLabel(): string {
    const info = this.appInfo();
    if (!info) {
      return 'Browser preview mode';
    }
    return `${info.name} v${info.version} on ${info.platform}`;
  }

  protected appVersionLabel(): string {
    const info = this.appInfo();
    return `v${info?.version || 'unknown'}`;
  }

  protected formatUpdateTimestamp(value?: string | null): string {
    const text = String(value ?? '').trim();
    if (!text) {
      return '';
    }
    const date = new Date(text);
    if (Number.isNaN(date.getTime())) {
      return text;
    }
    return new Intl.DateTimeFormat('sl-SI', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }).format(date);
  }

  protected updateLabel(): string {
    const state = this.updateStatus();
    const currentVersion = this.appInfo()?.version?.trim() || 'unknown';
    const lastChecked = this.formatUpdateTimestamp(state?.lastChecked);
    if (!state) {
      return 'Updates are unavailable in this mode.';
    }
    if (state.error) {
      return lastChecked ? `${state.error} · Last checked ${lastChecked}` : state.error;
    }
    if (state.message) {
      return lastChecked ? `${state.message} · Last checked ${lastChecked}` : state.message;
    }
    if (!state.supported) {
      const versionLabel = state.version || currentVersion;
      const base = versionLabel && versionLabel !== 'unknown'
        ? `You are on the latest version · v${versionLabel}`
        : 'You are on the latest version.';
      return lastChecked ? `${base} · Last checked ${lastChecked}` : base;
    }
    const base = 'Update system ready.';
    return lastChecked ? `${base} · Last checked ${lastChecked}` : base;
  }

  protected updateLastCheckedLabel(): string {
    const state = this.updateStatus();
    const lastChecked = this.formatUpdateTimestamp(state?.lastChecked);
    return lastChecked ? `Last checked ${lastChecked}` : '';
  }

  protected isMacPlatform(): boolean {
    return this.appInfo()?.platform === 'darwin';
  }

  protected showManualDmgDownloadButton(): boolean {
    if (!this.appInfo() || !this.isMacPlatform()) {
      return false;
    }
    const state = this.updateStatus();
    if (!state || state.supported || !state.available) {
      return false;
    }
    const issueText = `${state.error || ''} ${state.message || ''}`;
    return /code signature|did not pass validation|developer id signed app|requires a valid signing identity/i.test(
      issueText
    );
  }

  protected updateBadgeClass(): string {
    const state = this.updateStatus();
    if (!state || !state.supported) {
      return 'update-unknown';
    }
    if (state.error) {
      return 'update-error';
    }
    if (state.downloaded) {
      return 'update-ready';
    }
    if (state.available) {
      return 'update-available';
    }
    if (state.checking || state.downloading || state.installing) {
      return 'update-active';
    }
    return 'update-idle';
  }

  protected updateBannerTitle(): string {
    const state = this.updateStatus();
    if (!state) {
      return 'Update';
    }
    if (state.error) {
      return 'Update error';
    }
    if (state.downloaded) {
      return 'Update downloaded';
    }
    if (state.available) {
      return 'New version available';
    }
    if (state.downloading) {
      return 'Downloading update';
    }
    if (state.checking) {
      return 'Checking updates';
    }
    return state.supported ? 'Update system ready' : 'Updates unavailable';
  }

  protected updateTopbarLabel(): string {
    const state = this.updateStatus();
    const currentVersion = this.appInfo()?.version?.trim() || 'unknown';
    const lastChecked = this.formatUpdateTimestamp(state?.lastChecked);
    if (!state) {
      return `v${currentVersion}`;
    }
    if (state.error) {
      return lastChecked
        ? `Update error · v${currentVersion} · Checked ${lastChecked}`
        : `Update error · v${currentVersion}`;
    }
    if (state.checking) {
      return `Checking updates · v${currentVersion}`;
    }
    if (state.downloading) {
      return `Downloading update · v${currentVersion}`;
    }
    if (state.downloaded) {
      return lastChecked
        ? `Update ready · v${currentVersion} -> v${state.version || 'unknown'} · Checked ${lastChecked}`
        : `Update ready · v${currentVersion} -> v${state.version || 'unknown'}`;
    }
    if (state.available) {
      return lastChecked
        ? `Update available · v${currentVersion} -> v${state.version || 'unknown'} · Checked ${lastChecked}`
        : `Update available · v${currentVersion} -> v${state.version || 'unknown'}`;
    }
    if (!state.supported) {
      const versionLabel = state.version || currentVersion;
      return lastChecked
        ? `You are on the latest version · v${versionLabel} · Checked ${lastChecked}`
        : `You are on the latest version · v${versionLabel}`;
    }
    return lastChecked ? `v${currentVersion} · Checked ${lastChecked}` : `v${currentVersion}`;
  }

  protected updateVersionComparisonLabel(): string {
    const info = this.appInfo();
    const state = this.updateStatus();
    const currentVersion = String(info?.version ?? '').trim();
    const availableVersion = String(state?.version ?? '').trim();
    if (!currentVersion || !availableVersion) {
      return '';
    }
    if (state && !state.available && !state.downloaded && !state.downloading) {
      return `v${currentVersion}`;
    }
    return `v${currentVersion} -> v${availableVersion}`;
  }

  protected showUpdateBanner(): boolean {
    const state = this.updateStatus();
    if (!state || !state.supported) {
      return false;
    }
    return state.available || state.downloaded || state.downloading || state.checking || Boolean(state.error);
  }

  protected async checkForUpdates(): Promise<void> {
    const api = this.requireApi();
    if (!api) {
      return;
    }
    this.updateStatus.update((current) => ({
      supported: current?.supported ?? false,
      checking: true,
      available: current?.available ?? false,
      downloading: false,
      downloaded: current?.downloaded ?? false,
      installing: false,
      version: current?.version ?? '',
      progress: current?.progress ?? 0,
      lastChecked: current?.lastChecked ?? '',
      message: 'Checking for updates...',
      error: ''
    }));
    this.updateStatus.set(await api.checkForUpdates());
  }

  protected async downloadUpdate(): Promise<void> {
    const api = this.requireApi();
    if (!api) {
      return;
    }
    this.updateStatus.set(await api.downloadUpdate());
  }

  protected async installUpdate(): Promise<void> {
    const api = this.requireApi();
    if (!api) {
      return;
    }
    this.updateStatus.set(await api.installUpdate());
  }

  protected async downloadLatestDmg(): Promise<void> {
    const api = this.requireApi();
    if (!api) {
      return;
    }
    const response = await api.downloadLatestDmg();
    if (response?.status) {
      this.updateStatus.set(response.status);
    }
    if (response?.message) {
      this.compareNotice.set(response.message);
    }
  }

  protected async deploySelectedToTarget(): Promise<void> {
    this.setActionForSelectedSubtree('apply_source_to_target');
    this.generatePatchPreview();
    await this.executeSelectedTransfer('apply_source_to_target');
  }

  protected async deploySelectedToSource(): Promise<void> {
    this.setActionForSelectedSubtree('apply_target_to_source');
    this.generatePatchPreview();
    await this.executeSelectedTransfer('apply_target_to_source');
  }

  protected async applySelectedChanges(): Promise<void> {
    const api = this.requireApi();
    if (!api) {
      return;
    }

    try {
      const targetStatements: string[] = [];
      const sourceStatements: string[] = [];
      const skipped: string[] = [];
      const nodes = extractFlattenedNodes(this.diffTree());
      const lookup = new Map(nodes.map((node) => [node.id, node]));
      for (const node of nodes) {
        if (node.type === 'schema' || node.type === 'group') {
          continue;
        }
        if (this.isCoveredByAncestor(node, lookup)) {
          continue;
        }
        const statement = this.buildExecutableStatement(node);
        if (!statement) {
          if (
            node.selectedAction === 'apply_source_to_target' ||
            node.selectedAction === 'apply_target_to_source'
          ) {
            skipped.push(node.path);
          }
          continue;
        }

        if (node.selectedAction === 'apply_source_to_target') {
          targetStatements.push(statement);
        } else if (node.selectedAction === 'apply_target_to_source') {
          sourceStatements.push(statement);
        }
      }

      const summaries: string[] = [];
      if (targetStatements.length > 0) {
        const targetSql = targetStatements.map((statement) => this.ensureSqlTerminated(statement)).join('\n\n');
        const result = await api.executeSql(
          this.target(),
          targetSql
        );
        this.appendExecutionLog({
          level: 'success',
          title: 'Apply batch',
          message: `Reference: ${result.message}`,
          sql: targetSql,
          path: 'Reference',
          direction: 'Current state -> Reference'
        });
        summaries.push(`Reference: ${result.message}`);
      }
      if (sourceStatements.length > 0) {
        const sourceSql = sourceStatements.map((statement) => this.ensureSqlTerminated(statement)).join('\n\n');
        const result = await api.executeSql(
          this.source(),
          sourceSql
        );
        this.appendExecutionLog({
          level: 'success',
          title: 'Apply batch',
          message: `Current state: ${result.message}`,
          sql: sourceSql,
          path: 'Current state',
          direction: 'Reference -> Current state'
        });
        summaries.push(`Current state: ${result.message}`);
      }
      if (skipped.length > 0) {
        summaries.push(`Skipped unsupported item(s): ${skipped.length}`);
      }

      this.patchPreview.set(summaries.join(' | ') || 'No executable changes selected.');
      await this.loadAfterApply();
    } catch (error) {
      this.appendExecutionLog({
        level: 'error',
        title: 'Apply batch',
        message: this.errorMessage(error),
        path: 'Batch',
        direction: this.directionLabel()
      });
      this.patchPreview.set(`Apply failed: ${this.formatDeploymentError(error)}`);
    }
  }

  private async executeSelectedTransfer(
    action: 'apply_source_to_target' | 'apply_target_to_source'
  ): Promise<void> {
    const api = this.requireApi();
    if (!api) {
      return;
    }

    const selected = this.selectedNode();
    if (!selected) {
      return;
    }

    const transferNodes = this.collectTransferNodes(selected).sort((left, right) => {
      const orderDelta = this.transferPriority(left) - this.transferPriority(right);
      if (orderDelta !== 0) {
        return orderDelta;
      }
      return left.path.localeCompare(right.path);
    });
    const lookup = new Map(transferNodes.map((node) => [node.id, node]));
    const successes: string[] = [];
    const skipped: string[] = [];
    const failed: string[] = [];

    if (!transferNodes.length) {
      this.patchPreview.set(`Nothing to deploy for ${selected.path}.`);
      return;
    }

    const heading = action === 'apply_source_to_target' ? 'Reference' : 'Current state';
    for (const node of transferNodes) {
      const executableNode: DiffNode = { ...node, selectedAction: action };
      if (this.isCoveredByAncestor(executableNode, lookup)) {
        continue;
      }

      const statement = this.buildExecutableStatement(executableNode);
      if (!statement) {
        skipped.push(node.path);
        continue;
      }

      try {
        const directionLabel =
          action === 'apply_source_to_target' ? 'Current state -> Reference' : 'Reference -> Current state';
        const sqlText = this.ensureSqlTerminated(statement);
        const result = await api.executeSql(
          action === 'apply_source_to_target' ? this.target() : this.source(),
          sqlText
        );
        successes.push(node.path);
        this.appendExecutionLog({
          level: 'success',
          title: 'Deploy item',
          message: `${node.path}: ${result.message}`,
          sql: sqlText,
          path: node.path,
          direction: directionLabel
        });
        this.patchPreview.set(`${heading}: ${node.path} -> ${result.message}`);
      } catch (error) {
        this.appendExecutionLog({
          level: 'error',
          title: 'Deploy item',
          message: this.formatDeploymentError(error, node, action),
          sql: this.ensureSqlTerminated(statement),
          path: node.path,
          direction: heading
        });
        failed.push(this.formatDeploymentError(error, node, action));
      }
    }

    const summary: string[] = [];
    if (successes.length > 0) {
      summary.push(`${heading} applied: ${successes.length}`);
    }
    if (failed.length > 0) {
      summary.push(`Failed: ${failed.length}`);
      summary.push(`First error: ${failed[0]}`);
    }
    if (skipped.length > 0) {
      summary.push(`Skipped: ${skipped.length}`);
    }
    this.patchPreview.set(summary.join(' | ') || 'Deployment completed.');
    await this.loadAfterApply();
  }

  protected startExplorerResize(event: MouseEvent): void {
    event.preventDefault();
    this.isResizingExplorer.set(true);
  }

  @HostListener('window:mousemove', ['$event'])
  protected onWindowMouseMove(event: MouseEvent): void {
    if (!this.isResizingExplorer()) {
      return;
    }

    const minWidth = 340;
    const maxWidth = Math.max(window.innerWidth - 420, minWidth);
    const nextWidth = Math.min(Math.max(event.clientX, minWidth), maxWidth);
    this.explorerWidth.set(nextWidth);
  }

  @HostListener('window:mouseup')
  protected onWindowMouseUp(): void {
    if (this.isResizingExplorer()) {
      this.isResizingExplorer.set(false);
    }
  }

  @HostListener('window:keydown', ['$event'])
  protected async onWindowKeydown(event: KeyboardEvent): Promise<void> {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }

    switch (event.key) {
      case 'F2':
        event.preventDefault();
        await this.compareNow();
        break;
      case 'F3':
        event.preventDefault();
        this.generatePatchPreview();
        break;
      case 'F10':
        event.preventDefault();
        this.generateBatchPatchPreview();
        break;
      case 'F4':
        event.preventDefault();
        this.setActionForSelectedNode('manual_merge');
        break;
      case 'F5':
        event.preventDefault();
        await this.deploySelectedToTarget();
        break;
      case 'F6':
        event.preventDefault();
        await this.deploySelectedToSource();
        break;
      case 'F7':
        event.preventDefault();
        this.expandAllNodes();
        break;
      case 'F8':
        event.preventDefault();
        this.collapseAllNodes();
        break;
      case 'F9':
        event.preventDefault();
        this.toggleEqualNodesVisibility();
        break;
      default:
        break;
    }
  }

  ngOnDestroy(): void {
    this.updateStatusUnsubscribe?.();
    this.updateStatusUnsubscribe = null;
  }

  private api(): NonNullable<typeof window.dbCompareApi> | null {
    return window.dbCompareApi ?? null;
  }

  private async loadWorkspaceState(): Promise<void> {
    const api = this.requireApi();
    if (!api) {
      return;
    }

    try {
      const persisted = (await api.loadState()) as PersistedDbCompareState | null;
      const workspace = persisted?.workspace ?? {};
      const profiles = Array.isArray(persisted?.profiles) ? persisted?.profiles : [];

      if (workspace.source) {
        this.source.set({ ...createConnectionState(workspace.source) });
      }
      if (workspace.target) {
        this.target.set({ ...createConnectionState(workspace.target) });
      }
      if (
        workspace.compareDirection === 'source-to-target' ||
        workspace.compareDirection === 'target-to-source'
      ) {
        this.compareDirection.set(workspace.compareDirection);
      }
      if (workspace.selectedProfileId) {
        this.selectedProfileId.set(String(workspace.selectedProfileId));
      }
      if (typeof workspace.profileNameDraft === 'string') {
        this.profileNameDraft.set(workspace.profileNameDraft);
      }

      const normalizedProfiles = profiles
        .filter((item) => item && typeof item === 'object' && item.id && item.name)
        .map((item) => ({
          id: String(item.id),
          name: String(item.name),
          source: createConnectionState(item.source ?? DEFAULT_SOURCE),
          target: createConnectionState(item.target ?? DEFAULT_TARGET),
          compareDirection: (
            item.compareDirection === 'target-to-source'
              ? 'target-to-source'
              : 'source-to-target'
          ) as 'source-to-target' | 'target-to-source',
          savedAt: Number(item.savedAt ?? Date.now())
        }));
      this.workspaceProfiles.set(normalizedProfiles);
      if (normalizedProfiles.length > 0 && !this.selectedProfileId()) {
        this.selectedProfileId.set(normalizedProfiles[0].id);
      }
      if (normalizedProfiles.length > 0 && !this.profileNameDraft().trim()) {
        this.profileNameDraft.set(normalizedProfiles[0].name);
      }
      return;
    } catch {
      // If bridge persistence is unavailable, keep defaults.
    }
  }

  private persistWorkspaceState(): void {
    const payload: PersistedDbCompareState = {
      workspace: {
        source: this.pickDraft(this.source()),
        target: this.pickDraft(this.target()),
        compareDirection: this.compareDirection(),
        selectedProfileId: this.selectedProfileId(),
        profileNameDraft: this.profileNameDraft()
      },
      profiles: this.workspaceProfiles()
    };

    void this.saveWorkspaceStateToBridge(payload);
  }

  private persistWorkspaceProfiles(): void {
    this.persistWorkspaceState();
  }

  private normalizeImportedProfiles(parsed: unknown): WorkspaceProfile[] {
    const container = parsed as
      | WorkspaceProfile[]
      | { profiles?: WorkspaceProfile[] }
      | Record<string, unknown>;
    const items = Array.isArray(container)
      ? container
      : Array.isArray(container?.profiles)
        ? container.profiles
        : [];

    return items
      .filter((item) => item && typeof item === 'object' && 'name' in item)
      .map((item) => ({
        id: String((item as WorkspaceProfile).id ?? crypto.randomUUID()),
        name: String((item as WorkspaceProfile).name ?? 'Imported profile').trim() || 'Imported profile',
        source: createConnectionState((item as WorkspaceProfile).source ?? DEFAULT_SOURCE),
        target: createConnectionState((item as WorkspaceProfile).target ?? DEFAULT_TARGET),
        compareDirection: (
          (item as WorkspaceProfile).compareDirection === 'target-to-source'
            ? 'target-to-source'
            : 'source-to-target'
        ) as 'source-to-target' | 'target-to-source',
        savedAt: Number((item as WorkspaceProfile).savedAt ?? Date.now())
      }));
  }

  private mergeProfiles(
    imported: WorkspaceProfile[],
    current: WorkspaceProfile[]
  ): WorkspaceProfile[] {
    const map = new Map<string, WorkspaceProfile>();
    for (const profile of [...imported, ...current]) {
      if (!map.has(profile.id)) {
        map.set(profile.id, profile);
      }
    }
    return [...map.values()].sort((left, right) => right.savedAt - left.savedAt);
  }

  private pickDraft(connection: ConnectionState): ConnectionDraft {
    return {
      label: connection.label,
      host: connection.host,
      port: connection.port,
      database: connection.database,
      username: connection.username,
      password: connection.password
    };
  }

  private requireApi(): NonNullable<typeof window.dbCompareApi> | null {
    return window.dbCompareApi ?? null;
  }

  private async saveWorkspaceStateToBridge(payload: PersistedDbCompareState): Promise<void> {
    const api = this.requireApi();
    if (!api) {
      return;
    }

    try {
      await api.saveState(payload);
    } catch {
      // Bridge persistence is optional.
    }
  }

  private setSideState(side: UiSide, state: ConnectionState): void {
    if (side === 'source') {
      this.source.set(state);
      return;
    }
    this.target.set(state);
  }

  private sideState(side: UiSide): ConnectionState {
    return side === 'source' ? this.source() : this.target();
  }

  private hasComparableConnection(side: UiSide): boolean {
    const connection = this.sideState(side);
    return Boolean(connection.host.trim() && connection.database.trim() && connection.username.trim());
  }

  private setSideTestState(side: UiSide, testStatus: ConnectionState['testStatus'], testMessage: string): void {
    const current = this.sideState(side);
    this.setSideState(side, { ...current, testStatus, testMessage });
  }

  private setSideSnapshotState(
    side: UiSide,
    snapshotStatus: ConnectionState['snapshotStatus'],
    snapshotMessage: string
  ): void {
    const current = this.sideState(side);
    this.setSideState(side, { ...current, snapshotStatus, snapshotMessage });
  }

  private rebuildDiffTree(): void {
    const { nodes } = buildDiffTree(this.sourceSnapshot(), this.targetSnapshot());
    const previousActions = new Map<string, MergeAction>();
    for (const node of extractFlattenedNodes(this.diffTree())) {
      previousActions.set(node.id, node.selectedAction);
    }

    const nextTree = mapDiffNodes(nodes, (node) => ({
      ...node,
      selectedAction:
        node.status === 'equal'
          ? 'skip'
          : previousActions.get(node.id) ?? node.selectedAction
    }));

    this.diffTree.set(nextTree);
    this.expandedNodeIds.set(this.collectDefaultExpandedNodeIds(nextTree));
    this.syncSelectionWithVisibility();
    const selectedId = this.selectedNodeId();
    if (selectedId) {
      this.expandAncestorsFor(selectedId);
    }
  }

  private filterVisibleDiffNodes(nodes: DiffNode[]): DiffNode[] {
    if (this.showEqualNodes()) {
      return nodes;
    }

    const visit = (node: DiffNode): DiffNode | null => {
      const children = (node.children ?? [])
        .map((child) => visit(child))
        .filter((child): child is DiffNode => Boolean(child));
      const isContainer = node.type === 'schema' || node.type === 'group';
      const isMeaningful = !isContainer && node.status !== 'equal';
      const shouldKeep = isMeaningful || (isContainer && children.length > 0);

      if (!shouldKeep) {
        return null;
      }

      return {
        ...node,
        children
      };
    };

    return nodes.map((node) => visit(node)).filter((node): node is DiffNode => Boolean(node));
  }

  private syncSelectionWithVisibility(): void {
    const visibleNodes = extractFlattenedNodes(this.visibleDiffTree());
    const visibleIds = new Set(visibleNodes.map((node) => node.id));
    if (!visibleIds.size) {
      if (!this.showEqualNodes()) {
        this.selectedNodeId.set('');
      }
      return;
    }

    if (!visibleIds.has(this.selectedNodeId())) {
      this.selectedNodeId.set('');
      return;
    }

    this.expandAncestorsFor(this.selectedNodeId());
  }

  private updateNodeSubtree(
    nodes: DiffNode[],
    rootId: string,
    mapper: (node: DiffNode, isDescendant: boolean) => DiffNode
  ): DiffNode[] {
    const visit = (node: DiffNode, isDescendant: boolean): DiffNode => {
      const mapped = mapper(node, isDescendant);
      return {
        ...mapped,
        children: (mapped.children ?? []).map((child) => visit(child, isDescendant || child.parentId === rootId || node.id === rootId))
      };
    };

    return nodes.map((node) => visit(node, false));
  }

  private isCoveredByAncestor(node: DiffNode, lookup: Map<string, DiffNode>): boolean {
    let currentParentId = node.parentId;
    while (currentParentId) {
      const parent = lookup.get(currentParentId);
      if (!parent) {
        break;
      }
      if (parent.selectedAction !== 'skip') {
        return true;
      }
      currentParentId = parent.parentId;
    }
    return false;
  }

  private expandAncestorsFor(nodeId: string): void {
    if (!nodeId) {
      return;
    }

    const nodes = extractFlattenedNodes(this.diffTree());
    const lookup = new Map(nodes.map((node) => [node.id, node]));
    const next = new Set(this.expandedNodeIds());
    let current = lookup.get(nodeId) ?? null;

    while (current?.parentId) {
      next.add(current.parentId);
      current = lookup.get(current.parentId) ?? null;
    }

    this.expandedNodeIds.set([...next]);
  }

  private collectDefaultExpandedNodeIds(nodes: DiffNode[]): string[] {
    return extractFlattenedNodes(nodes)
      .filter((node) => node.children.length > 0)
      .map((node) => node.id);
  }

  private nodeIconKey(node: DiffNode): string {
    if (node.type === 'schema') {
      return 'schema';
    }
    if (node.type === 'group') {
      return String(node.metadata?.['groupKey'] ?? 'group');
    }
    return node.type;
  }

  private async loadAfterApply(): Promise<void> {
    await this.compareNow();
  }

  private buildExecutableStatement(node: DiffNode): string {
    const isSourceToTarget = node.selectedAction === 'apply_source_to_target';
    const isTargetToSource = node.selectedAction === 'apply_target_to_source';
    if (!isSourceToTarget && !isTargetToSource) {
      return '';
    }
    if (node.status === 'equal' && node.type !== 'schema' && node.type !== 'group') {
      return '';
    }

    switch (node.type) {
      case 'column':
        return this.buildColumnStatement(node, isSourceToTarget);
      case 'constraint':
        return this.buildConstraintStatement(node, isSourceToTarget);
      case 'index':
        if (this.isImplicitConstraintIndex(node)) {
          return '';
        }
        return this.buildRecreateStatement(node, isSourceToTarget, 'index');
      case 'trigger':
        return this.buildTriggerStatement(node, isSourceToTarget);
      case 'table':
        return this.buildTableStatement(node, isSourceToTarget);
      case 'view':
        return this.buildViewStatement(node, isSourceToTarget);
      case 'function':
      case 'procedure':
        return this.buildRoutineStatement(node, isSourceToTarget);
      case 'sequence':
        return this.buildRecreateStatement(node, isSourceToTarget, 'sequence');
      case 'group':
      case 'schema':
        return '';
      default:
        return this.definitionOrEmpty(node, isSourceToTarget);
    }
  }

  private buildPatchTextForSelection(): string {
    const selected = this.selectedNode();
    if (!selected) {
      return '';
    }

    const statements: string[] = [];
    const nodes = this.orderPatchNodes(extractFlattenedNodes([selected]));
    const lookup = new Map(nodes.map((node) => [node.id, node]));
    for (const node of nodes) {
      if (node.type === 'schema' || node.type === 'group') {
        continue;
      }
      if (this.isCoveredByAncestor(node, lookup)) {
        continue;
      }

      const action = this.exportActionForNode(node);
      if (!action) {
        continue;
      }

      const executableNode: DiffNode = { ...node, selectedAction: action };
      const statement = this.buildExecutableStatement(executableNode);
      if (!statement) {
        continue;
      }

      statements.push(this.ensureSqlTerminated(statement));
    }

    return statements.join('\n\n').trim();
  }

  private buildPatchTextForBatch(): string {
    const statements: string[] = [];
    const nodes = this.orderPatchNodes(extractFlattenedNodes(this.diffTree()));
    const lookup = new Map(nodes.map((node) => [node.id, node]));

    for (const node of nodes) {
      if (node.type === 'schema' || node.type === 'group') {
        continue;
      }
      if (this.isCoveredByAncestor(node, lookup)) {
        continue;
      }

      const action = this.exportActionForNode(node);
      if (!action) {
        continue;
      }

      const executableNode: DiffNode = { ...node, selectedAction: action };
      const statement = this.buildExecutableStatement(executableNode);
      if (!statement) {
        continue;
      }

      statements.push(this.ensureSqlTerminated(statement));
    }

    return statements.join('\n\n').trim();
  }

  private refreshPatchPreviewForCurrentScope(): void {
    if (this.patchPreviewScope() === 'batch') {
      this.patchPreview.set(this.buildPatchTextForBatch());
      return;
    }
    this.patchPreview.set(this.buildPatchTextForSelection());
  }

  private previewActionForNode(node: DiffNode): MergeAction | null {
    if (node.type === 'schema' || node.type === 'group') {
      return null;
    }
    if (node.selectedAction !== 'skip' && this.isExecutableAction(node.selectedAction)) {
      return node.selectedAction;
    }
    return this.defaultActionForDirection(node);
  }

  private exportActionForNode(node: DiffNode): MergeAction | null {
    if (node.type === 'schema' || node.type === 'group') {
      return null;
    }
    if (node.selectedAction !== 'skip' && this.isExecutableAction(node.selectedAction)) {
      return node.selectedAction;
    }
    return this.defaultActionForDirection(node);
  }

  private defaultActionForDirection(node: DiffNode): MergeAction | null {
    if (node.status === 'equal') {
      return null;
    }
    return this.compareDirection() === 'source-to-target'
      ? 'apply_source_to_target'
      : 'apply_target_to_source';
  }

  private isExecutableAction(action: MergeAction): boolean {
    return action === 'apply_source_to_target' || action === 'apply_target_to_source';
  }

  private orderPatchNodes(nodes: DiffNode[]): DiffNode[] {
    return [...nodes].sort((left, right) => {
      const priorityDelta = this.patchNodePriority(left) - this.patchNodePriority(right);
      if (priorityDelta !== 0) {
        return priorityDelta;
      }
      return left.path.localeCompare(right.path);
    });
  }

  private patchNodePriority(node: DiffNode): number {
    switch (node.type) {
      case 'sequence':
        return 0;
      case 'table':
        return 1;
      case 'view':
        return 2;
      case 'function':
      case 'procedure':
        return 3;
      case 'column':
        return 4;
      case 'constraint':
        return 5;
      case 'index':
        return 6;
      case 'trigger':
        return 7;
      case 'schema':
      case 'group':
      default:
        return 99;
    }
  }

  private async exportPatchText(content: string): Promise<void> {
    const api = this.requireApi();
    if (!api) {
      this.patchPreview.set('Patch export is unavailable in browser mode.');
      return;
    }

    const result = await api.saveTextFile({
      defaultPath: `DBCompare-patch-${new Date().toISOString().slice(0, 10)}.sql`,
      content,
      filters: [{ name: 'SQL', extensions: ['sql'] }]
    });
    this.patchPreview.set(result.message);
  }

  private mirrorActionForDirection(action: MergeAction): MergeAction {
    switch (action) {
      case 'apply_source_to_target':
        return 'apply_target_to_source';
      case 'apply_target_to_source':
        return 'apply_source_to_target';
      case 'keep_source':
        return 'keep_target';
      case 'keep_target':
        return 'keep_source';
      default:
        return action;
    }
  }

  private buildDdlDiffRows(node: DiffNode | null): DdlDiffRow[] {
    if (!node) {
      return [];
    }

    const currentLines = this.splitDdlLines(node.sourceValue ?? node.sourceHash ?? '').map((line) =>
      this.normalizeDdlLine(line)
    );
    const referenceLines = this.splitDdlLines(node.targetValue ?? node.targetHash ?? '').map((line) =>
      this.normalizeDdlLine(line)
    );

    if (!currentLines.length && !referenceLines.length) {
      return [];
    }

    const rows: DdlDiffRow[] = [];
    const left = currentLines;
    const right = referenceLines;
    const dp = Array.from({ length: left.length + 1 }, () => Array<number>(right.length + 1).fill(0));

    for (let i = 1; i <= left.length; i += 1) {
      for (let j = 1; j <= right.length; j += 1) {
        dp[i][j] =
          left[i - 1] === right[j - 1]
            ? dp[i - 1][j - 1] + 1
            : Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }

    let i = left.length;
    let j = right.length;
    while (i > 0 || j > 0) {
      const leftText = i > 0 ? left[i - 1] : '';
      const rightText = j > 0 ? right[j - 1] : '';

      if (i > 0 && j > 0 && leftText === rightText) {
        rows.push({
          leftLine: i,
          rightLine: j,
          leftText,
          rightText,
          leftHtml: this.escapeHtml(leftText),
          rightHtml: this.escapeHtml(rightText),
          status: 'equal'
        });
        i -= 1;
        j -= 1;
        continue;
      }

      if (i > 0 && j > 0 && dp[i - 1][j] === dp[i][j - 1]) {
        rows.push({
          leftLine: i,
          rightLine: j,
          leftText,
          rightText,
          leftHtml: this.buildInlineDiffHtml(leftText, rightText, 'left'),
          rightHtml: this.buildInlineDiffHtml(leftText, rightText, 'right'),
          status: 'changed'
        });
        i -= 1;
        j -= 1;
        continue;
      }

      if (j === 0 || (i > 0 && dp[i - 1][j] >= dp[i][j - 1])) {
        rows.push({
          leftLine: i,
          rightLine: null,
          leftText,
          rightText: '',
          leftHtml: this.inlineDiffHtml(leftText, 'source-only'),
          rightHtml: '',
          status: 'source-only'
        });
        i -= 1;
        continue;
      }

      rows.push({
        leftLine: null,
        rightLine: j,
        leftText: '',
        rightText,
        leftHtml: '',
        rightHtml: this.inlineDiffHtml(rightText, 'target-only'),
        status: 'target-only'
      });
      j -= 1;
    }

    return rows.reverse();
  }

  private buildPatchPreviewLines(value: string): PatchPreviewLine[] {
    const lines = String(value ?? '')
      .replace(/\r\n/g, '\n')
      .split('\n');
    if (!lines.length || (lines.length === 1 && !lines[0].trim())) {
      return [];
    }

    return lines.map((line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return { text: line, html: '&nbsp;', kind: 'blank' };
      }
      if (trimmed.startsWith('--')) {
        return { text: line, html: this.escapeHtml(line), kind: 'comment' };
      }
      if (
        /^(BEGIN;|COMMIT;|ROLLBACK;|SET |SELECT |INSERT |UPDATE |DELETE |ALTER |CREATE |DROP |COMMENT |GRANT |REVOKE )/i.test(
          trimmed
        )
      ) {
        return { text: line, html: this.highlightSqlLine(line), kind: 'keyword' };
      }
      return { text: line, html: this.escapeHtml(line), kind: 'statement' };
    });
  }

  private currentSelectionNodes(selected: DiffNode | null = this.selectedNodeRecord()): DiffNode[] {
    if (!selected) {
      return [];
    }
    return this.orderPatchNodes(extractFlattenedNodes([selected]));
  }

  private currentPatchScopeNodes(): DiffNode[] {
    if (this.patchPreviewScope() === 'selected') {
      return this.currentSelectionNodes();
    }
    return this.orderPatchNodes(extractFlattenedNodes(this.diffTree()));
  }

  private buildDependencyWarningsForNodes(nodes: DiffNode[]): DependencyWarning[] {
    if (!nodes.length) {
      return [];
    }

    const lookup = new Map(nodes.map((node) => [node.id, node]));
    const warnings: DependencyWarning[] = [];
    const seen = new Set<string>();
    const push = (warning: DependencyWarning): void => {
      const key = `${warning.severity}|${warning.path}|${warning.message}`;
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      warnings.push(warning);
    };

    for (const tableNode of nodes.filter((node) => node.type === 'table')) {
      const foreignKeyChildren = this.collectConstraintChildren(tableNode, lookup).filter((node) =>
        this.isForeignKeyConstraintNode(node)
      );
      if (foreignKeyChildren.length) {
        const executableChildren = foreignKeyChildren.filter((node) => this.exportActionForNode(node));
        if (executableChildren.length) {
          push({
            severity: 'info',
            path: tableNode.path,
            message: `${foreignKeyChildren.length} foreign key constraint(s) will be deferred until after the table body.`
          });
        }
      }
    }

    for (const node of nodes) {
      const action = this.exportActionForNode(node);
      if (!action || node.type !== 'constraint' || !this.isForeignKeyConstraintNode(node)) {
        continue;
      }

      const warning = this.buildForeignKeyWarningForConstraintNode(node, lookup);
      if (warning) {
        push(warning);
      }
    }

    for (const node of nodes) {
      if (node.type !== 'index' || !this.isImplicitConstraintIndex(node)) {
        continue;
      }
      push({
        severity: 'info',
        path: node.path,
        message: 'This index is backed by a UNIQUE or PRIMARY KEY constraint and is skipped as a separate deployment step.'
      });
    }

    return warnings;
  }

  private buildForeignKeyWarningForConstraintNode(
    node: DiffNode,
    lookup: Map<string, DiffNode>
  ): DependencyWarning | null {
    const tableNode = this.findAncestorNode(node, lookup, 'table');
    if (!tableNode) {
      return {
        severity: 'warning',
        path: node.path,
        message: 'Foreign key dependency context is incomplete; table ancestry could not be resolved.'
      };
    }

    const sourceToTarget = this.compareDirection() === 'source-to-target';
    const desiredConstraint = sourceToTarget
      ? (node.metadata?.['sourceObject'] as Record<string, unknown> | null)
      : (node.metadata?.['targetObject'] as Record<string, unknown> | null);
    const sourceTable = (tableNode.metadata?.['sourceTable'] as SnapshotTable | null) ?? null;
    const targetTable = (tableNode.metadata?.['targetTable'] as SnapshotTable | null) ?? null;
    const referencingTable = sourceToTarget ? sourceTable : targetTable;
    const destinationSnapshot = sourceToTarget ? this.targetSnapshot() : this.sourceSnapshot();
    const destinationTables = this.indexSnapshotTables(destinationSnapshot);

    if (!referencingTable || !desiredConstraint) {
      return {
        severity: 'warning',
        path: node.path,
        message: 'Foreign key dependency context is incomplete; validation was skipped.'
      };
    }

    const definition = String(desiredConstraint['definition'] ?? '').trim();
    if (!definition) {
      return {
        severity: 'warning',
        path: node.path,
        message: 'Foreign key definition is empty and cannot be validated.'
      };
    }

    const constraintName = String(desiredConstraint['name'] ?? node.name).trim();
    const parsed = this.parseForeignKeyConstraintLine(`CONSTRAINT "${constraintName}" ${definition}`);
    if (!parsed) {
      return {
        severity: 'warning',
        path: node.path,
        message: `Foreign key ${constraintName || node.name} could not be parsed for validation; it will be deferred.`
      };
    }

    const validation = this.validateForeignKeyCompatibility(referencingTable, destinationTables, parsed);
    if (!validation.ok) {
      return {
        severity: 'error',
        path: node.path,
        message: `Foreign key ${parsed.name} cannot be applied yet: ${validation.reason}`
      };
    }

    return {
      severity: 'info',
      path: node.path,
      message: `Foreign key ${parsed.name} is valid and will be applied after the table body.`
    };
  }

  private collectConstraintChildren(parent: DiffNode, lookup: Map<string, DiffNode>): DiffNode[] {
    const descendants = extractFlattenedNodes([parent]).filter((node) => node.id !== parent.id);
    return descendants.filter((node) => this.isDescendantOf(node, parent.id, lookup) && node.type === 'constraint');
  }

  private findAncestorNode(
    node: DiffNode,
    lookup: Map<string, DiffNode>,
    type: DiffNode['type']
  ): DiffNode | null {
    let currentParentId = node.parentId;
    while (currentParentId) {
      const parent = lookup.get(currentParentId) ?? null;
      if (!parent) {
        return null;
      }
      if (parent.type === type) {
        return parent;
      }
      currentParentId = parent.parentId;
    }
    return null;
  }

  private isDescendantOf(node: DiffNode, ancestorId: string, lookup: Map<string, DiffNode>): boolean {
    let currentParentId = node.parentId;
    while (currentParentId) {
      if (currentParentId === ancestorId) {
        return true;
      }
      const parent = lookup.get(currentParentId) ?? null;
      currentParentId = parent?.parentId ?? '';
    }
    return false;
  }

  private isForeignKeyConstraintNode(node: DiffNode): boolean {
    if (node.type !== 'constraint') {
      return false;
    }

    const sourceConstraint = node.metadata?.['sourceObject'] as Record<string, unknown> | null;
    const targetConstraint = node.metadata?.['targetObject'] as Record<string, unknown> | null;
    const kind = String(sourceConstraint?.['kind'] ?? targetConstraint?.['kind'] ?? '').trim().toUpperCase();
    return kind === 'FOREIGN KEY';
  }

  private buildInlineDiffHtml(leftText: string, rightText: string, side: 'left' | 'right'): string {
    const left = String(leftText ?? '');
    const right = String(rightText ?? '');
    const leftTrimStart = left.match(/^\s*/)?.[0] ?? '';
    const leftTrimEnd = left.match(/\s*$/)?.[0] ?? '';
    const rightTrimStart = right.match(/^\s*/)?.[0] ?? '';
    const rightTrimEnd = right.match(/\s*$/)?.[0] ?? '';

    const leftCore = left.slice(leftTrimStart.length, left.length - leftTrimEnd.length);
    const rightCore = right.slice(rightTrimStart.length, right.length - rightTrimEnd.length);
    const prefixLength = this.commonPrefixLength(leftCore, rightCore);
    const suffixLength = this.commonSuffixLength(
      leftCore.slice(prefixLength),
      rightCore.slice(prefixLength)
    );

    const selected = side === 'left' ? left : right;
    const selectedTrimStart = side === 'left' ? leftTrimStart : rightTrimStart;
    const selectedTrimEnd = side === 'left' ? leftTrimEnd : rightTrimEnd;
    const selectedCore = side === 'left' ? leftCore : rightCore;

    if (!selected.trim()) {
      return '&nbsp;';
    }

    const prefix = selectedCore.slice(0, prefixLength);
    const middle = selectedCore.slice(prefixLength, selectedCore.length - suffixLength);
    const suffix = selectedCore.slice(selectedCore.length - suffixLength);
    const parts = [
      selectedTrimStart ? this.escapeHtml(selectedTrimStart) : '',
      prefix ? this.escapeHtml(prefix) : '',
      middle ? `<span class="ddl-inline-${side === 'left' ? 'source' : 'target'}">${this.escapeHtml(middle)}</span>` : '',
      suffix ? this.escapeHtml(suffix) : '',
      selectedTrimEnd ? this.escapeHtml(selectedTrimEnd) : ''
    ];

    return parts.filter(Boolean).join('') || this.escapeHtml(selected);
  }

  private inlineDiffHtml(text: string, kind: InlineDiffKind): string {
    const value = String(text ?? '');
    if (!value.trim()) {
      return '&nbsp;';
    }

    return `<span class="ddl-inline-${kind}">${this.escapeHtml(value)}</span>`;
  }

  private commonPrefixLength(left: string, right: string): number {
    const limit = Math.min(left.length, right.length);
    let index = 0;
    while (index < limit && left[index] === right[index]) {
      index += 1;
    }
    return index;
  }

  private commonSuffixLength(left: string, right: string): number {
    const limit = Math.min(left.length, right.length);
    let index = 0;
    while (index < limit && left[left.length - 1 - index] === right[right.length - 1 - index]) {
      index += 1;
    }
    return index;
  }

  private escapeHtml(value: string): string {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  private highlightSqlLine(value: string): string {
    const escaped = this.escapeHtml(value);
    return escaped
      .replace(
        /\\b(BEGIN|COMMIT|ROLLBACK|SELECT|INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|COMMENT|GRANT|REVOKE|SET)\\b/gi,
        '<span class="sql-keyword">$1</span>'
      )
      .replace(/(--.*$)/, '<span class="sql-comment">$1</span>');
  }

  private splitDdlLines(value: string): string[] {
    const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
    if (!text) {
      return [];
    }
    return text.split('\n');
  }

  private normalizeDdlLine(value: string): string {
    return String(value ?? '').replace(/[ \t]+$/g, '');
  }

  private normalizeText(value: string): string {
    return String(value ?? '')
      .replace(/\r\n/g, '\n')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private definitionOrEmpty(node: DiffNode, sourceToTarget: boolean): string {
    const definition = sourceToTarget ? node.sourceValue : node.targetValue;
    return definition ? definition.trim() : '';
  }

  private buildRecreateStatement(
    node: DiffNode,
    sourceToTarget: boolean,
    objectKind: 'table' | 'sequence' | 'index'
  ): string {
    const desiredDefinition = this.definitionOrEmpty(node, sourceToTarget);
    const currentDefinition = this.definitionOrEmpty(node, !sourceToTarget);
    const qualifiedPath = this.qualifiedPath(node.path);

    if (node.status === 'new') {
      if (sourceToTarget) {
        if (!desiredDefinition) {
          return '';
        }
        switch (objectKind) {
          case 'table':
            return this.buildTableReplaceStatement(node, sourceToTarget, desiredDefinition);
          case 'sequence':
            return desiredDefinition;
          case 'index':
            return desiredDefinition;
        }
      }

      if (!currentDefinition) {
        return '';
      }
      switch (objectKind) {
        case 'table':
          return `DROP TABLE IF EXISTS ${qualifiedPath};`;
        case 'sequence':
          return `DROP SEQUENCE IF EXISTS ${qualifiedPath};`;
        case 'index':
          return `DROP INDEX IF EXISTS ${qualifiedPath};`;
      }
    }

    if (node.status === 'deleted') {
      if (sourceToTarget) {
        if (!currentDefinition) {
          return '';
        }
        switch (objectKind) {
          case 'table':
            return `DROP TABLE IF EXISTS ${qualifiedPath};`;
          case 'sequence':
            return `DROP SEQUENCE IF EXISTS ${qualifiedPath};`;
          case 'index':
            return `DROP INDEX IF EXISTS ${qualifiedPath};`;
        }
      }

      if (!desiredDefinition) {
        return '';
      }
      switch (objectKind) {
        case 'table':
          return this.buildTableReplaceStatement(node, sourceToTarget, desiredDefinition);
        case 'sequence':
          return desiredDefinition;
        case 'index':
          return desiredDefinition;
      }
    }

    if (!desiredDefinition) {
      return '';
    }

    switch (objectKind) {
      case 'table':
        return this.buildTableReplaceStatement(node, sourceToTarget, desiredDefinition);
      case 'sequence':
        return this.wrapReplaceStatement(`DROP SEQUENCE IF EXISTS ${qualifiedPath};`, desiredDefinition);
      case 'index':
        return this.wrapReplaceStatement(`DROP INDEX IF EXISTS ${qualifiedPath};`, desiredDefinition);
    }
  }

  private buildTableStatement(node: DiffNode, sourceToTarget: boolean): string {
    const desiredExists = sourceToTarget ? node.sourceExists : node.targetExists;
    const currentExists = sourceToTarget ? node.targetExists : node.sourceExists;
    const definition = this.definitionOrEmpty(node, sourceToTarget);
    const qualifiedTable = this.qualifiedPath(node.path);

    if (desiredExists && !currentExists) {
      return this.buildTableCreateStatement(node, sourceToTarget, definition);
    }

    if (!desiredExists && currentExists) {
      return `DROP TABLE IF EXISTS ${qualifiedTable};`;
    }

    return this.buildTableAlterStatements(node, sourceToTarget);
  }

  private buildTableCreateStatement(node: DiffNode, sourceToTarget: boolean, definition: string): string {
    const qualifiedTable = this.qualifiedPath(node.path);
    const table = (sourceToTarget
      ? node.metadata?.['sourceTable']
      : node.metadata?.['targetTable']) as SnapshotTable | null;
    const split = this.splitCreateTableDefinition(definition);
    const baseDefinition = this.ensureSqlTerminated(split.baseDefinition || definition);
    const statements = [`DROP TABLE IF EXISTS ${qualifiedTable};`, baseDefinition];
    statements.push(...this.buildDeferredForeignKeyStatements(table, sourceToTarget ? this.targetSnapshot() : this.sourceSnapshot(), split.foreignKeys));
    return statements.filter(Boolean).join('\n\n');
  }

  private buildViewStatement(node: DiffNode, sourceToTarget: boolean): string {
    const desiredDefinition = this.definitionOrEmpty(node, sourceToTarget);
    const qualifiedPath = this.qualifiedPath(node.path);

    if (node.status === 'new') {
      if (sourceToTarget) {
        return desiredDefinition;
      }
      return `DROP VIEW IF EXISTS ${qualifiedPath};`;
    }

    if (node.status === 'deleted') {
      if (sourceToTarget) {
        return `DROP VIEW IF EXISTS ${qualifiedPath};`;
      }
      return desiredDefinition;
    }

    return desiredDefinition;
  }

  private buildTableAlterStatements(node: DiffNode, sourceToTarget: boolean): string {
    const action = sourceToTarget ? 'apply_source_to_target' : 'apply_target_to_source';
    const descendants = extractFlattenedNodes([node]).filter(
      (child) => child.id !== node.id && child.type !== 'schema' && child.type !== 'group' && child.status !== 'equal'
    );
    const priorities: Record<string, number> = {
      column: 0,
      constraint: 1,
      index: 2,
      trigger: 3
    };
    const statements: string[] = [];

    for (const child of descendants.sort((left, right) => {
      const order = (priorities[left.type] ?? 99) - (priorities[right.type] ?? 99);
      if (order !== 0) {
        return order;
      }
      return left.path.localeCompare(right.path);
    })) {
      if (child.type === 'index' && this.isImplicitConstraintIndex(child)) {
        continue;
      }
      const executableChild: DiffNode = { ...child, selectedAction: action };
      const statement = this.ensureSqlTerminated(this.buildExecutableStatement(executableChild));
      if (statement) {
        statements.push(statement);
      }
    }

    return statements.join('\n\n');
  }

  private buildTableReplaceStatement(node: DiffNode, sourceToTarget: boolean, definition: string): string {
    const qualifiedTable = this.qualifiedPath(node.path);
    const table = (sourceToTarget
      ? node.metadata?.['sourceTable']
      : node.metadata?.['targetTable']) as SnapshotTable | null;
    const destinationSnapshot = sourceToTarget ? this.targetSnapshot() : this.sourceSnapshot();
    const split = this.splitCreateTableDefinition(definition);
    const baseDefinition = this.ensureSqlTerminated(split.baseDefinition || definition);
    const statements = [
      `DROP TABLE IF EXISTS ${qualifiedTable};`,
      baseDefinition
    ];

    statements.push(...this.buildDeferredForeignKeyStatements(table, destinationSnapshot, split.foreignKeys));

    return statements.filter(Boolean).join('\n\n');
  }

  private splitCreateTableDefinition(definition: string): { baseDefinition: string; foreignKeys: string[] } {
    const lines = this.splitDdlLines(definition);
    if (lines.length < 3) {
      return { baseDefinition: definition.trim(), foreignKeys: [] };
    }

    const header = String(lines[0] ?? '').replace(/\s+$/, '');
    const footer = String(lines[lines.length - 1] ?? '').trim();
    const body = lines.slice(1, -1);
    const foreignKeys: string[] = [];
    const baseBody: string[] = [];

    for (const line of body) {
      const trimmed = String(line ?? '').trim();
      if (!trimmed) {
        continue;
      }
      if (/^\s*CONSTRAINT\b/i.test(trimmed) && /\bFOREIGN\s+KEY\b/i.test(trimmed)) {
        foreignKeys.push(trimmed.replace(/,\s*$/, ''));
        continue;
      }
      baseBody.push(trimmed.replace(/,\s*$/, ''));
    }

    const bodySql = baseBody.join(',\n');
    const baseDefinition = [header, bodySql, footer].filter(Boolean).join('\n').trim();

    return { baseDefinition, foreignKeys };
  }

  private buildDeferredForeignKeyStatements(
    table: SnapshotTable | null,
    destinationSnapshot: DatabaseSnapshot | null,
    foreignKeys: string[]
  ): string[] {
    if (!table || !foreignKeys.length) {
      return [];
    }

    const destinationTables = this.indexSnapshotTables(destinationSnapshot);
    const statements: string[] = [];

    for (const line of foreignKeys) {
      const parsed = this.parseForeignKeyConstraintLine(line);
      if (!parsed) {
        continue;
      }

      const validation = this.validateForeignKeyCompatibility(table, destinationTables, parsed);
      if (!validation.ok) {
        continue;
      }

      statements.push(`ALTER TABLE ${this.qualifiedNameFromPath(`${table.schema}.${table.name}`)} ADD ${line};`);
    }

    return statements;
  }

  private indexSnapshotTables(snapshot: DatabaseSnapshot | null): Map<string, SnapshotTable> {
    const tables = new Map<string, SnapshotTable>();
    if (!snapshot) {
      return tables;
    }

    for (const table of snapshot.tables ?? []) {
      tables.set(`${table.schema}.${table.name}`.toLowerCase(), table);
    }

    return tables;
  }

  private parseForeignKeyConstraintLine(
    line: string
  ): { name: string; referencingColumns: string[]; referencedTable: string; referencedColumns: string[] } | null {
    const text = String(line ?? '').trim().replace(/,\s*$/, '');
    const match = text.match(
      /^CONSTRAINT\s+(?:"([^"]+)"|([^\s]+))\s+FOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+((?:"[^"]+"|[A-Za-z0-9_]+)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z0-9_]+))?)\s*\(([^)]+)\)/i
    );
    if (!match) {
      return null;
    }

    const name = this.stripIdentifierQuotes(match[1] ?? match[2] ?? '').trim();
    const referencingColumns = String(match[3] ?? '')
      .split(',')
      .map((value) => this.stripIdentifierQuotes(value).trim())
      .filter(Boolean);
    const referencedTable = String(match[4] ?? '')
      .split('.')
      .map((value) => this.stripIdentifierQuotes(value).trim())
      .filter(Boolean)
      .join('.');
    const referencedColumns = String(match[5] ?? '')
      .split(',')
      .map((value) => this.stripIdentifierQuotes(value).trim())
      .filter(Boolean);

    if (!name || !referencingColumns.length || !referencedTable || !referencedColumns.length) {
      return null;
    }

    return {
      name,
      referencingColumns,
      referencedTable,
      referencedColumns
    };
  }

  private validateForeignKeyCompatibility(
    table: SnapshotTable,
    destinationTables: Map<string, SnapshotTable>,
    foreignKey: { name: string; referencingColumns: string[]; referencedTable: string; referencedColumns: string[] }
  ): { ok: boolean; reason: string } {
    const resolvedReferencedTable = this.resolveForeignKeyReferenceTable(table.schema, foreignKey.referencedTable);
    const destinationTable = destinationTables.get(resolvedReferencedTable.toLowerCase()) ?? null;
    if (!destinationTable) {
      return { ok: false, reason: `referenced table "${resolvedReferencedTable}" is missing on the destination` };
    }

    if (foreignKey.referencingColumns.length !== foreignKey.referencedColumns.length) {
      return {
        ok: false,
        reason: `column count mismatch (${foreignKey.referencingColumns.length} -> ${foreignKey.referencedColumns.length})`
      };
    }

    const sourceColumns = new Map(
      (table.columns ?? []).map((column) => [String(column.name ?? '').trim().toLowerCase(), column])
    );
    const destinationColumns = new Map(
      (destinationTable.columns ?? []).map((column) => [String(column.name ?? '').trim().toLowerCase(), column])
    );

    for (let index = 0; index < foreignKey.referencingColumns.length; index += 1) {
      const sourceColumnName = foreignKey.referencingColumns[index];
      const destinationColumnName = foreignKey.referencedColumns[index];
      const sourceColumn = sourceColumns.get(sourceColumnName.toLowerCase()) ?? null;
      const destinationColumn = destinationColumns.get(destinationColumnName.toLowerCase()) ?? null;
      if (!sourceColumn || !destinationColumn) {
        return {
          ok: false,
          reason: `missing column mapping for ${sourceColumnName} -> ${destinationColumnName}`
        };
      }

      const sourceType = this.normalizeColumnType(String(sourceColumn.dataType ?? '').trim()).toLowerCase();
      const destinationType = this.normalizeColumnType(String(destinationColumn.dataType ?? '').trim()).toLowerCase();
      if (sourceType !== destinationType) {
        return {
          ok: false,
          reason: `column type mismatch: ${sourceColumnName} is ${sourceType}, but ${destinationColumnName} is ${destinationType}`
        };
      }
    }

    return { ok: true, reason: '' };
  }

  private resolveForeignKeyReferenceTable(sourceSchema: string, reference: string): string {
    const text = String(reference ?? '').trim();
    if (!text) {
      return '';
    }

    if (text.includes('.')) {
      return text
        .split('.')
        .map((part) => this.stripIdentifierQuotes(part).trim())
        .filter(Boolean)
        .join('.');
    }

    return `${sourceSchema}.${this.stripIdentifierQuotes(text).trim()}`;
  }

  private stripIdentifierQuotes(value: string): string {
    return String(value ?? '')
      .trim()
      .replace(/^"(.*)"$/s, '$1')
      .replace(/""/g, '"');
  }

  private buildColumnStatement(node: DiffNode, sourceToTarget: boolean): string {
    const metadata = (node.metadata ?? {}) as Record<string, unknown>;
    const tableSchema = String(metadata['tableSchema'] ?? node.path.split('.')[0] ?? 'public').trim();
    const tableName = String(metadata['tableName'] ?? node.path.split('.')[1] ?? '').trim();
    const sourceColumn = (metadata['sourceColumn'] ?? null) as Record<string, unknown> | null;
    const targetColumn = (metadata['targetColumn'] ?? null) as Record<string, unknown> | null;
    const sourceTable = (metadata['sourceTable'] ?? null) as SnapshotTable | null;
    const targetTable = (metadata['targetTable'] ?? null) as SnapshotTable | null;
    const desiredTable = sourceToTarget ? sourceTable : targetTable;
    const currentTable = sourceToTarget ? targetTable : sourceTable;
    const createColumn = sourceToTarget ? sourceColumn : targetColumn;
    const dropColumn = sourceToTarget ? targetColumn : sourceColumn;

    if (!tableName) {
      return '';
    }
    const qualifiedTable = `${this.quotedName(tableSchema)}.${this.quotedName(tableName)}`;

    const statements: string[] = [];
    if (node.status === 'new') {
      if (sourceToTarget) {
        if (!createColumn) {
          return '';
        }
        const createType = this.normalizeColumnType(String(createColumn['dataType'] ?? '').trim());
        if (!createType) {
          return '';
        }
        const createName = String(createColumn['name'] ?? node.name).trim();
        const createNullable = Boolean(createColumn['nullable']);
        const createDefault = this.normalizeColumnDefault(String(createColumn['defaultValue'] ?? '').trim());
        const createIdentity = Boolean(createColumn['identity']);
        const createGenerated = Boolean(createColumn['generated']);
        if (createGenerated) {
          return '';
        }
        const qualifiedColumn = this.quotedName(createName);
        return `ALTER TABLE ${qualifiedTable} ADD COLUMN ${qualifiedColumn} ${this.buildColumnFragment(
          createType,
          createNullable,
          createDefault,
          createIdentity,
          false
        )};`;
      }
      if (!dropColumn) {
        return '';
      }
      const qualifiedColumn = this.quotedName(String(dropColumn['name'] ?? node.name).trim());
      return `ALTER TABLE ${qualifiedTable} DROP COLUMN IF EXISTS ${qualifiedColumn};`;
    }

    if (node.status === 'deleted') {
      if (sourceToTarget) {
        if (!dropColumn) {
          return '';
        }
        const qualifiedColumn = this.quotedName(String(dropColumn['name'] ?? node.name).trim());
        return `ALTER TABLE ${qualifiedTable} DROP COLUMN IF EXISTS ${qualifiedColumn};`;
      }
      if (!createColumn) {
        return '';
      }
      const createType = this.normalizeColumnType(String(createColumn['dataType'] ?? '').trim());
      if (!createType) {
        return '';
      }
      const createName = String(createColumn['name'] ?? node.name).trim();
      const createNullable = Boolean(createColumn['nullable']);
      const createDefault = this.normalizeColumnDefault(String(createColumn['defaultValue'] ?? '').trim());
      const createIdentity = Boolean(createColumn['identity']);
      const createGenerated = Boolean(createColumn['generated']);
      if (createGenerated) {
        return '';
      }
      const qualifiedColumn = this.quotedName(createName);
      return `ALTER TABLE ${qualifiedTable} ADD COLUMN ${qualifiedColumn} ${this.buildColumnFragment(
        createType,
        createNullable,
        createDefault,
        createIdentity,
        false
      )};`;
    }

    const desiredColumn = sourceToTarget ? sourceColumn : targetColumn;
    const currentColumn = sourceToTarget ? targetColumn : sourceColumn;
    if (!desiredColumn) {
      return '';
    }

    const columnName = String(desiredColumn['name'] ?? node.name).trim();
    const desiredType = this.normalizeColumnType(String(desiredColumn['dataType'] ?? '').trim());
    if (!desiredType) {
      return '';
    }
    const desiredNullable = Boolean(desiredColumn['nullable']);
    const desiredDefault = this.normalizeColumnDefault(String(desiredColumn['defaultValue'] ?? '').trim());
    const desiredIdentity = Boolean(desiredColumn['identity']);
    const desiredGenerated = Boolean(desiredColumn['generated']);
    const currentType = this.normalizeColumnType(String(currentColumn?.['dataType'] ?? '').trim());
    const currentNullable = currentColumn ? Boolean(currentColumn['nullable']) : undefined;
    const currentDefault = this.normalizeColumnDefault(String(currentColumn?.['defaultValue'] ?? '').trim());
    const currentIdentity = currentColumn ? Boolean(currentColumn['identity']) : undefined;
    const currentGenerated = currentColumn ? Boolean(currentColumn['generated']) : undefined;
    const qualifiedColumn = this.quotedName(columnName);
    if (desiredGenerated || currentGenerated) {
      return '';
    }

    if (currentType && currentType !== desiredType) {
      statements.push(
        ...this.buildColumnConstraintLifecycleStatements(currentTable, tableSchema, tableName, columnName, 'drop')
      );
    }

    if (currentType && currentType !== desiredType) {
      statements.push(
        `ALTER TABLE ${qualifiedTable} ALTER COLUMN ${qualifiedColumn} TYPE ${desiredType} USING ${qualifiedColumn}::${desiredType};`
      );
    }
    if (currentNullable !== undefined && currentNullable !== desiredNullable) {
      statements.push(
        desiredNullable
          ? `ALTER TABLE ${qualifiedTable} ALTER COLUMN ${qualifiedColumn} DROP NOT NULL;`
          : `ALTER TABLE ${qualifiedTable} ALTER COLUMN ${qualifiedColumn} SET NOT NULL;`
      );
    }
    if (currentDefault !== desiredDefault) {
      statements.push(
        desiredDefault
          ? `ALTER TABLE ${qualifiedTable} ALTER COLUMN ${qualifiedColumn} SET DEFAULT ${desiredDefault};`
          : `ALTER TABLE ${qualifiedTable} ALTER COLUMN ${qualifiedColumn} DROP DEFAULT;`
      );
    }
    if (currentIdentity !== undefined && currentIdentity !== desiredIdentity) {
      statements.push(
        desiredIdentity
          ? `ALTER TABLE ${qualifiedTable} ALTER COLUMN ${qualifiedColumn} ADD GENERATED BY DEFAULT AS IDENTITY;`
          : `ALTER TABLE ${qualifiedTable} ALTER COLUMN ${qualifiedColumn} DROP IDENTITY IF EXISTS;`
      );
    }

    if (currentType && currentType !== desiredType) {
      statements.push(
        ...this.buildColumnConstraintLifecycleStatements(desiredTable, tableSchema, tableName, columnName, 'add')
      );
    }

    return statements.join('\n');
  }

  private buildRoutineStatement(node: DiffNode, sourceToTarget: boolean): string {
    const metadata = (node.metadata ?? {}) as Record<string, unknown>;
    const sourceRoutine = metadata['sourceRoutine'] as
      | {
          kind?: string;
          schema?: string;
          name?: string;
          specificName?: string;
          definition?: string;
        }
      | null;
    const targetRoutine = metadata['targetRoutine'] as
      | {
          kind?: string;
          schema?: string;
          name?: string;
          specificName?: string;
          definition?: string;
        }
      | null;
    const desiredRoutine = sourceToTarget ? sourceRoutine : targetRoutine;
    const currentRoutine = sourceToTarget ? targetRoutine : sourceRoutine;

    const routineKind = String(
      (desiredRoutine?.kind ?? currentRoutine?.kind ?? (node.type === 'procedure' ? 'PROCEDURE' : 'FUNCTION'))
    )
      .trim()
      .toUpperCase();
    const targetRoutineForDrop = currentRoutine ?? desiredRoutine;
    const targetRoutineForCreate = desiredRoutine ?? currentRoutine;

    const dropStatement = (routine: typeof sourceRoutine | typeof targetRoutine | null): string => {
      const schema = String(routine?.schema ?? '').trim();
      const name = String(routine?.name ?? '').trim();
      const signature = String(routine?.specificName ?? '').trim();
      if (!schema || !name || !signature) {
        return '';
      }
      const qualifiedRoutine = `${this.quotedName(schema)}.${this.quotedName(name)}`;
      return `DROP ${routineKind} IF EXISTS ${qualifiedRoutine}(${signature});`;
    };

    const createStatement = (routine: typeof sourceRoutine | typeof targetRoutine | null): string => {
      const definition = String(routine?.definition ?? '').trim();
      return definition;
    };

    if (node.status === 'new') {
      if (sourceToTarget) {
        return createStatement(targetRoutineForCreate);
      }
      return dropStatement(targetRoutineForDrop);
    }

    if (node.status === 'deleted') {
      if (sourceToTarget) {
        return dropStatement(targetRoutineForDrop);
      }
      return createStatement(targetRoutineForCreate);
    }

    const desiredSignature = String(targetRoutineForCreate?.specificName ?? '').trim();
    const currentSignature = String(targetRoutineForDrop?.specificName ?? '').trim();
    const desiredReturns = String(metadata['targetReturns'] ?? '').trim();
    const currentReturns = String(metadata['sourceReturns'] ?? '').trim();
    const desiredDefinition = createStatement(targetRoutineForCreate);
    if (!desiredDefinition) {
      return '';
    }

    const returnTypeChanged =
      routineKind === 'FUNCTION' &&
      Boolean(currentReturns && desiredReturns) &&
      this.normalizeText(currentReturns) !== this.normalizeText(desiredReturns);

    if ((currentSignature && desiredSignature && currentSignature !== desiredSignature) || returnTypeChanged) {
      const drop = dropStatement(targetRoutineForDrop);
      if (!drop) {
        return this.ensureSqlTerminated(desiredDefinition);
      }
      return [this.ensureSqlTerminated(drop), this.ensureSqlTerminated(desiredDefinition)].join('\n\n');
    }

    return this.ensureSqlTerminated(desiredDefinition);
  }

  private buildConstraintStatement(node: DiffNode, sourceToTarget: boolean): string {
    const metadata = (node.metadata ?? {}) as Record<string, unknown>;
    const tableSchema = String(metadata['tableSchema'] ?? node.path.split('.')[0] ?? 'public').trim();
    const tableName = String(metadata['tableName'] ?? node.path.split('.')[1] ?? '').trim();
    const sourceObject = (metadata['sourceObject'] ?? null) as Record<string, unknown> | null;
    const targetObject = (metadata['targetObject'] ?? null) as Record<string, unknown> | null;
    const createConstraint = sourceToTarget ? sourceObject : targetObject;
    const dropConstraint = sourceToTarget ? targetObject : sourceObject;
    const desiredConstraint = sourceToTarget ? sourceObject : targetObject;
    const currentConstraint = sourceToTarget ? targetObject : sourceObject;
    if (!tableName) {
      return '';
    }

    const qualifiedTable = `${this.quotedName(tableSchema)}.${this.quotedName(tableName)}`;

    if (node.status === 'deleted') {
      if (sourceToTarget) {
        if (!dropConstraint) {
          return '';
        }
        const constraintName = this.quotedName(String(dropConstraint['name'] ?? node.name).trim());
        return `ALTER TABLE ${qualifiedTable} DROP CONSTRAINT IF EXISTS ${constraintName};`;
      }
      if (!createConstraint) {
        return '';
      }
      const definition = String(createConstraint['definition'] ?? '').trim();
      const constraintName = this.quotedName(String(createConstraint['name'] ?? node.name).trim());
      return `ALTER TABLE ${qualifiedTable} ADD CONSTRAINT ${constraintName} ${definition};`;
    }

    if (node.status === 'new') {
      if (sourceToTarget) {
        if (!createConstraint) {
          return '';
        }
        const definition = String(createConstraint['definition'] ?? '').trim();
        const constraintName = this.quotedName(String(createConstraint['name'] ?? node.name).trim());
        return `ALTER TABLE ${qualifiedTable} ADD CONSTRAINT ${constraintName} ${definition};`;
      }
      if (!dropConstraint) {
        return '';
      }
      const constraintName = this.quotedName(String(dropConstraint['name'] ?? node.name).trim());
      return `ALTER TABLE ${qualifiedTable} DROP CONSTRAINT IF EXISTS ${constraintName};`;
    }

    if (!desiredConstraint || !currentConstraint) {
      return '';
    }

    const definition = String(desiredConstraint['definition'] ?? '').trim();
    const constraintName = this.quotedName(String(desiredConstraint['name'] ?? node.name).trim());
    return [
      `ALTER TABLE ${qualifiedTable} DROP CONSTRAINT IF EXISTS ${constraintName};`,
      `ALTER TABLE ${qualifiedTable} ADD CONSTRAINT ${constraintName} ${definition};`
    ].join('\n');
  }

  private buildTriggerStatement(node: DiffNode, sourceToTarget: boolean): string {
    const metadata = (node.metadata ?? {}) as Record<string, unknown>;
    const tableSchema = String(metadata['schema'] ?? node.path.split('.')[0] ?? 'public').trim();
    const tableName = String(metadata['tableName'] ?? '').trim();
    const sourceObject = (metadata['sourceObject'] ?? null) as Record<string, unknown> | null;
    const targetObject = (metadata['targetObject'] ?? null) as Record<string, unknown> | null;
    const createTrigger = sourceToTarget ? sourceObject : targetObject;
    const dropTrigger = sourceToTarget ? targetObject : sourceObject;
    const desiredTrigger = sourceToTarget ? sourceObject : targetObject;
    const currentTrigger = sourceToTarget ? targetObject : sourceObject;
    if (!tableName) {
      return '';
    }

    const qualifiedTable = `${this.quotedName(tableSchema)}.${this.quotedName(tableName)}`;
    if (node.status === 'deleted') {
      if (sourceToTarget) {
        if (!dropTrigger) {
          return '';
        }
        const triggerName = this.quotedName(String(dropTrigger['name'] ?? node.name).trim());
        return `DROP TRIGGER IF EXISTS ${triggerName} ON ${qualifiedTable};`;
      }
      if (!createTrigger) {
        return '';
      }
      const definition = String(createTrigger['definition'] ?? '').trim();
      const triggerName = this.quotedName(String(createTrigger['name'] ?? node.name).trim());
      return this.wrapReplaceStatement(`DROP TRIGGER IF EXISTS ${triggerName} ON ${qualifiedTable};`, definition);
    }
    if (node.status === 'new') {
      if (sourceToTarget) {
        if (!createTrigger) {
          return '';
        }
        const definition = String(createTrigger['definition'] ?? '').trim();
        const triggerName = this.quotedName(String(createTrigger['name'] ?? node.name).trim());
        return this.wrapReplaceStatement(`DROP TRIGGER IF EXISTS ${triggerName} ON ${qualifiedTable};`, definition);
      }
      if (!dropTrigger) {
        return '';
      }
      const triggerName = this.quotedName(String(dropTrigger['name'] ?? node.name).trim());
      return `DROP TRIGGER IF EXISTS ${triggerName} ON ${qualifiedTable};`;
    }
    if (!desiredTrigger || !currentTrigger) {
      return '';
    }
    const definition = String(desiredTrigger['definition'] ?? '').trim();
    const triggerName = this.quotedName(String(desiredTrigger['name'] ?? node.name).trim());
    return this.wrapReplaceStatement(`DROP TRIGGER IF EXISTS ${triggerName} ON ${qualifiedTable};`, definition);
  }

  private buildColumnFragment(
    columnType: string,
    nullable: boolean,
    defaultValue: string,
    identity: boolean,
    generated: boolean
  ): string {
    const parts = [columnType];
    if (identity) {
      parts.push('GENERATED BY DEFAULT AS IDENTITY');
    }
    if (generated) {
      parts.push('GENERATED ALWAYS');
    }
    if (defaultValue) {
      parts.push(`DEFAULT ${defaultValue}`);
    }
    parts.push(nullable ? '' : 'NOT NULL');
    return parts.filter(Boolean).join(' ').trim();
  }

  private normalizeColumnDefault(defaultValue: string): string {
    const text = String(defaultValue ?? '').trim();
    return text.replace(/\s+/g, ' ');
  }

  private buildColumnConstraintLifecycleStatements(
    table: SnapshotTable | null,
    tableSchema: string,
    tableName: string,
    columnName: string,
    mode: 'drop' | 'add'
  ): string[] {
    if (!table) {
      return [];
    }

    const kindRank = (kind: string): number => {
      switch (kind) {
        case 'PRIMARY KEY':
          return 3;
        case 'UNIQUE':
          return 2;
        case 'FOREIGN KEY':
          return 1;
        default:
          return 0;
      }
    };

    const relevant = (table.constraints ?? [])
      .filter((constraint) =>
        Array.isArray(constraint.columns) &&
        constraint.columns.some((value) => String(value ?? '').trim() === columnName) &&
        ['PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY'].includes(String(constraint.kind ?? '').trim())
      )
      .sort((left, right) => kindRank(left.kind) - kindRank(right.kind));

    const qualifiedTable = `${this.quotedName(tableSchema)}.${this.quotedName(tableName)}`;
    const ordered = mode === 'drop' ? [...relevant].reverse() : relevant;

    return ordered
      .map((constraint) => {
        const constraintName = this.quotedName(String(constraint.name ?? '').trim());
        if (!constraintName) {
          return '';
        }
        if (mode === 'drop') {
          return `ALTER TABLE ${qualifiedTable} DROP CONSTRAINT IF EXISTS ${constraintName};`;
        }
        const definition = String(constraint.definition ?? '').trim();
        if (!definition) {
          return '';
        }
        return `ALTER TABLE ${qualifiedTable} ADD CONSTRAINT ${constraintName} ${definition};`;
      })
      .filter(Boolean);
  }

  private normalizeColumnType(dataType: string): string {
    return String(dataType ?? '').trim();
  }

  private wrapReplaceStatement(dropStatement: string, createStatement: string): string {
    return `${this.ensureSqlTerminated(dropStatement)}\n${this.ensureSqlTerminated(createStatement)}`.trim();
  }

  private ensureSqlTerminated(statement: string): string {
    const text = String(statement ?? '').trim();
    if (!text) {
      return text;
    }
    return text.endsWith(';') ? text : `${text};`;
  }

  private qualifiedPath(path: string): string {
    const parts = String(path ?? '').split('.');
    const schema = parts[0] || 'public';
    const name = parts.slice(1).join('.') || '';
    if (!name) {
      return this.quotedName(schema);
    }
    return `${this.quotedName(schema)}.${this.quotedName(name)}`;
  }

  private qualifiedNameFromPath(path: string, fallbackName?: string): string {
    const parts = String(path ?? '').split('.');
    const schema = parts[0] || 'public';
    const table = fallbackName || parts[1] || '';
    return `${this.quotedName(schema)}.${this.quotedName(table)}`;
  }

  private quotedName(value: string): string {
    return `"${String(value ?? '').replace(/"/g, '""')}"`;
  }

  private isImplicitConstraintIndex(node: DiffNode): boolean {
    if (node.type !== 'index') {
      return false;
    }
    const metadata = (node.metadata ?? {}) as Record<string, unknown>;
    const sourceObject = (metadata['sourceObject'] ?? null) as Record<string, unknown> | null;
    const targetObject = (metadata['targetObject'] ?? null) as Record<string, unknown> | null;
    const explicitConstraintName = String(metadata['constraintName'] ?? '').trim();
    const sourceConstraintName = String(sourceObject?.['constraintName'] ?? '').trim();
    const targetConstraintName = String(targetObject?.['constraintName'] ?? '').trim();
    return Boolean(explicitConstraintName || sourceConstraintName || targetConstraintName);
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.message;
    }
    return String(error ?? 'Unknown error');
  }

  private formatDeploymentError(
    error: unknown,
    node?: DiffNode,
    action?: 'apply_source_to_target' | 'apply_target_to_source'
  ): string {
    const rawMessage = this.errorMessage(error).trim();
    const nodeLabel = node ? `${node.path}` : '';
    const direction =
      action === 'apply_source_to_target'
        ? 'Current state -> Reference'
        : action === 'apply_target_to_source'
          ? 'Reference -> Current state'
          : '';
    const context = [direction, nodeLabel].filter(Boolean).join(' / ');

    const fkMatch = rawMessage.match(/foreign key constraint "([^"]+)" cannot be implemented/i);
    if (fkMatch) {
      const constraintName = fkMatch[1];
      const reason =
        'The referenced table or unique/primary key is not ready on the destination yet.';
      return context
        ? `${context}: foreign key constraint "${constraintName}" cannot be implemented. ${reason}`
        : `foreign key constraint "${constraintName}" cannot be implemented. ${reason}`;
    }

    const relationMatch = rawMessage.match(/relation "([^"]+)" does not exist/i);
    if (relationMatch) {
      const relationName = relationMatch[1];
      const reason = 'The target object is missing or was deployed out of order.';
      return context
        ? `${context}: relation "${relationName}" does not exist. ${reason}`
        : `relation "${relationName}" does not exist. ${reason}`;
    }

    return context ? `${context}: ${rawMessage}` : rawMessage;
  }
}
