import type { ConnectionDraft, DatabaseSnapshot } from './db-model';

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

declare global {
  interface Window {
    dbCompareApi?: {
      getAppInfo: () => Promise<{ name: string; version: string; platform: string }>;
      loadState: () => Promise<unknown>;
      saveState: (state: unknown) => Promise<{ ok: boolean }>;
      testConnection: (connection: ConnectionDraft) => Promise<{ ok: boolean; message: string }>;
      loadSnapshot: (side: 'source' | 'target', connection: ConnectionDraft) => Promise<DatabaseSnapshot>;
      executeSql: (
        connection: ConnectionDraft,
        sql: string
      ) => Promise<{ ok: boolean; message: string }>;
      saveTextFile: (options: {
        defaultPath: string;
        content: string;
        filters?: { name: string; extensions: string[] }[];
      }) => Promise<{ ok: boolean; canceled: boolean; path?: string; message: string }>;
      getUpdateStatus: () => Promise<UpdateState>;
      checkForUpdates: () => Promise<UpdateState>;
      downloadUpdate: () => Promise<UpdateState>;
      installUpdate: () => Promise<UpdateState>;
      downloadLatestDmg: () => Promise<{ ok: boolean; message: string; status: UpdateState }>;
      onUpdateStatus: (callback: (state: UpdateState) => void) => () => void;
    };
  }
}

export {};
