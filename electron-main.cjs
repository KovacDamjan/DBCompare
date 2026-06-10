const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const crypto = require('node:crypto');
const https = require('node:https');
const { spawnSync } = require('node:child_process');
let autoUpdater = null;
try {
  ({ autoUpdater } = require('electron-updater'));
} catch {
  autoUpdater = null;
}

const UPDATE_CHECK_INTERVAL_MS = 60 * 1000;

const updateState = {
  supported: Boolean(autoUpdater),
  checking: false,
  available: false,
  downloading: false,
  downloaded: false,
  installing: false,
  version: '',
  progress: 0,
  lastChecked: '',
  message: '',
  error: ''
};

let mainWindow = null;
let updateCheckTimer = null;
let updateRetryTimer = null;
let updateCheckInFlight = false;

function stateFilePath() {
  return path.join(app.getPath('userData'), 'dbcompare-state.json');
}

async function readPersistedState() {
  try {
    const raw = await fs.readFile(stateFilePath(), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function writePersistedState(state) {
  const filePath = stateFilePath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(state, null, 2), 'utf8');
}

function readAppUpdateConfig() {
  const candidates = [
    path.join(process.resourcesPath || '', 'app-update.yml'),
    path.join(app.getAppPath(), 'app-update.yml')
  ];
  for (const filePath of candidates) {
    try {
      if (!filePath || !fsSync.existsSync(filePath)) {
        continue;
      }
      const raw = fsSync.readFileSync(filePath, 'utf8');
      const parsed = {};
      for (const line of raw.split(/\r?\n/)) {
        const match = line.match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/);
        if (!match) {
          continue;
        }
        const key = String(match[1] || '').trim();
        const value = String(match[2] || '').trim().replace(/^['"]|['"]$/g, '');
        if (key) {
          parsed[key] = value;
        }
      }
      if (parsed.owner && parsed.repo) {
        return {
          owner: String(parsed.owner),
          repo: String(parsed.repo)
        };
      }
    } catch {
      // Ignore malformed config and continue with the next candidate.
    }
  }
  return null;
}

function normalizePort(value) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 5432;
}

function sanitizeConnection(raw) {
  const connection = raw && typeof raw === 'object' ? raw : {};
  return {
    label: String(connection.label ?? '').trim() || 'Connection',
    host: String(connection.host ?? '').trim() || 'localhost',
    port: String(connection.port ?? '').trim() || '5432',
    database: String(connection.database ?? '').trim(),
    username: String(connection.username ?? '').trim(),
    password: String(connection.password ?? '')
  };
}

function requireConnectionBasics(connection) {
  if (!connection.host) {
    throw new Error('Host is required.');
  }
  if (!connection.username) {
    throw new Error('Username is required.');
  }
  if (!connection.database) {
    throw new Error('Database is required for PostgreSQL snapshot loading.');
  }
}

function quoteIdent(value) {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

function qualifiedName(schema, name) {
  return `${quoteIdent(schema)}.${quoteIdent(name)}`;
}

function cleanSql(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim();
}

function normalizeVersion(value) {
  return String(value ?? '').trim().replace(/^v/i, '').split(/[+-]/)[0].trim();
}

function hashText(text) {
  return crypto.createHash('sha1').update(cleanSql(text)).digest('hex');
}

function formatDefaultValue(value) {
  const text = String(value ?? '').trim();
  if (!text) {
    return '';
  }
  return text;
}

function buildColumnTypeSql(column) {
  const typeName = String(column.data_type ?? '').trim();
  if (!typeName) {
    return 'text';
  }
  let typeSql = typeName;
  const len = Number(column.character_maximum_length);
  const precision = Number(column.numeric_precision);
  const scale = Number(column.numeric_scale);

  if (
    ['character varying', 'varchar', 'character', 'char', 'bit', 'bit varying'].includes(
      typeName.toLowerCase()
    ) && Number.isFinite(len) && len > 0
  ) {
    typeSql += `(${len})`;
  } else if (['numeric', 'decimal'].includes(typeName.toLowerCase()) && Number.isFinite(precision)) {
    typeSql += Number.isFinite(scale) ? `(${precision},${scale})` : `(${precision})`;
  }
  return typeSql;
}

function buildTableDefinition(table, columns, constraints) {
  const columnLines = (columns ?? []).map((column) => {
    const name = quoteIdent(column.name);
    const typeSql = buildColumnTypeSql(column);
    const defaultSql = column.defaultValue ? ` DEFAULT ${column.defaultValue}` : '';
    const nullableSql = column.nullable ? '' : ' NOT NULL';
    const identitySql = column.identity ? ' GENERATED BY DEFAULT AS IDENTITY' : '';
    return `  ${name} ${typeSql}${identitySql}${defaultSql}${nullableSql}`.trimEnd();
  });

  const constraintLines = (constraints ?? []).map((constraint) => {
    if (constraint.kind === 'CHECK') {
      return `  CONSTRAINT ${quoteIdent(constraint.name)} ${constraint.definition}`;
    }
    return `  CONSTRAINT ${quoteIdent(constraint.name)} ${constraint.definition}`;
  });

  return cleanSql(
    `CREATE TABLE ${qualifiedName(table.schema, table.name)} (
${[...columnLines, ...constraintLines].join(',\n')}
)`
  );
}

function buildSequenceDefinition(sequence) {
  const parts = [
    `CREATE SEQUENCE ${qualifiedName(sequence.schema, sequence.name)}`,
    `AS ${sequence.dataType}`,
    `START WITH ${sequence.startValue}`,
    `INCREMENT BY ${sequence.incrementBy}`,
    `MINVALUE ${sequence.minimumValue}`,
    `MAXVALUE ${sequence.maximumValue}`,
    `CACHE 1`
  ];
  if (sequence.cycleOption === 'YES') {
    parts.push('CYCLE');
  }
  return cleanSql(parts.join(' '));
}

function buildViewDefinition(viewName, ddl) {
  const body = cleanSql(ddl);
  return cleanSql(`CREATE OR REPLACE VIEW ${qualifiedName(viewName.schema, viewName.name)} AS\n${body}`);
}

function buildRoutineDefinition(routine) {
  return cleanSql(routine.definition);
}

function buildIndexDefinition(index) {
  return cleanSql(index.definition);
}

function buildTriggerDefinition(trigger) {
  return cleanSql(trigger.definition);
}

function withPgClient(connectionRaw, callback) {
  const connection = sanitizeConnection(connectionRaw);
  requireConnectionBasics(connection);
  const { Client } = require('pg');
  const client = new Client({
    host: connection.host,
    port: normalizePort(connection.port),
    user: connection.username,
    password: String(connection.password ?? ''),
    database: connection.database,
    connectionTimeoutMillis: 5000
  });

  return client
    .connect()
    .then(() => callback(client, connection))
    .finally(() => client.end().catch(() => {}));
}

async function testConnection(connectionRaw) {
  return withPgClient(connectionRaw, async (client) => {
    await client.query('SELECT 1');
    return { ok: true, message: 'PostgreSQL connection successful.' };
  });
}

async function loadSnapshot(connectionRaw, side = 'source') {
  return withPgClient(connectionRaw, async (client, connection) => {
    const serverVersionResult = await client.query("SELECT current_setting('server_version') AS version");
    const generatedAt = new Date().toISOString();

    const schemaResult = await client.query(`
      SELECT nspname AS schema_name
      FROM pg_namespace
      WHERE nspname NOT IN ('pg_catalog', 'information_schema')
        AND nspname NOT LIKE 'pg_toast%'
      ORDER BY nspname
    `);

    const objectResult = await client.query(`
      SELECT c.oid, n.nspname AS schema_name, c.relname AS object_name, c.relkind
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%'
      ORDER BY n.nspname, c.relkind, c.relname
    `);

    const sequenceResult = await client.query(`
      SELECT
        n.nspname AS schema_name,
        c.relname AS object_name,
        s.seqstart AS start_value,
        s.seqincrement AS increment_by,
        s.seqmin AS minimum_value,
        s.seqmax AS maximum_value,
        s.seqcycle AS cycle_option,
        pg_catalog.format_type(s.seqtypid, NULL) AS data_type
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_sequence s ON s.seqrelid = c.oid
      WHERE c.relkind = 'S'
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%'
      ORDER BY n.nspname, c.relname
    `);

    const routineResult = await client.query(`
      SELECT
        p.oid,
        n.nspname AS schema_name,
        p.proname AS object_name,
        CASE WHEN p.prokind = 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END AS routine_kind,
        pg_get_function_identity_arguments(p.oid) AS signature,
        pg_get_function_result(p.oid) AS return_type,
        pg_get_functiondef(p.oid) AS definition
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%'
      ORDER BY n.nspname, p.prokind, p.proname, p.oid
    `);

    const indexResult = await client.query(`
      SELECT
        n.nspname AS schema_name,
        t.relname AS table_name,
        c.relname AS index_name,
        i.indisunique AS is_unique,
        am.amname AS method,
        pg_get_indexdef(c.oid) AS definition,
        con.conname AS constraint_name,
        CASE con.contype
          WHEN 'p' THEN 'PRIMARY KEY'
          WHEN 'u' THEN 'UNIQUE'
          ELSE NULL
        END AS constraint_kind
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
      JOIN pg_class t ON t.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_am am ON am.oid = c.relam
      LEFT JOIN pg_constraint con ON con.conindid = c.oid AND con.contype IN ('p', 'u')
      WHERE c.relkind = 'i'
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%'
      ORDER BY n.nspname, t.relname, c.relname
    `);

    const triggerResult = await client.query(`
      SELECT
        n.nspname AS schema_name,
        t.relname AS table_name,
        tr.tgname AS trigger_name,
        pg_get_triggerdef(tr.oid, true) AS definition
      FROM pg_trigger tr
      JOIN pg_class t ON t.oid = tr.tgrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE NOT tr.tgisinternal
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg_toast%'
      ORDER BY n.nspname, t.relname, tr.tgname
    `);

    const columnsByTable = new Map();
    const constraintsByTable = new Map();
    const indexesByTable = new Map();
    const triggersByTable = new Map();
    const views = [];
    const tables = [];

    for (const row of indexResult.rows ?? []) {
      const key = `${row.schema_name}.${row.table_name}`;
      const list = indexesByTable.get(key) ?? [];
      list.push({
        name: String(row.index_name ?? '').trim(),
        definition: String(row.definition ?? '').trim(),
        unique: Boolean(row.is_unique),
        method: String(row.method ?? '').trim(),
        constraintName: String(row.constraint_name ?? '').trim() || null,
        constraintKind: String(row.constraint_kind ?? '').trim() || null
      });
      indexesByTable.set(key, list);
    }

    for (const row of triggerResult.rows ?? []) {
      const key = `${row.schema_name}.${row.table_name}`;
      const list = triggersByTable.get(key) ?? [];
      list.push({
        name: String(row.trigger_name ?? '').trim(),
        timing: '',
        events: '',
        definition: String(row.definition ?? '').trim()
      });
      triggersByTable.set(key, list);
    }

    for (const row of objectResult.rows ?? []) {
      const oid = row.oid;
      const schemaName = String(row.schema_name ?? '').trim();
      const objectName = String(row.object_name ?? '').trim();
      const relkind = String(row.relkind ?? '').trim();
      const isView = relkind === 'v' || relkind === 'm';
      const isTable = relkind === 'r' || relkind === 'p';

      const columnResult = await client.query(
        `
          SELECT
            a.attname AS column_name,
            pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
            NOT a.attnotnull AS is_nullable,
            COALESCE(pg_get_expr(ad.adbin, ad.adrelid), '') AS column_default,
            a.attnum AS ordinal_position,
            (a.attidentity <> '') AS is_identity,
            (a.attgenerated <> '') AS is_generated,
            COALESCE(a.attlen, 0) AS attlen,
            COALESCE(a.atttypmod, -1) AS atttypmod,
            CASE WHEN a.attgenerated <> '' THEN TRUE ELSE FALSE END AS generated_flag
          FROM pg_attribute a
          LEFT JOIN pg_attrdef ad
            ON ad.adrelid = a.attrelid
           AND ad.adnum = a.attnum
          WHERE a.attrelid = $1
            AND a.attnum > 0
            AND NOT a.attisdropped
          ORDER BY a.attnum
        `,
        [oid]
      );
      const columns = (columnResult.rows ?? []).map((column) => ({
        name: String(column.column_name ?? '').trim(),
        dataType: String(column.data_type ?? '').trim(),
        nullable: Boolean(column.is_nullable),
        defaultValue: formatDefaultValue(column.column_default),
        ordinalPosition: Number(column.ordinal_position ?? 0),
        identity: Boolean(column.is_identity),
        generated: Boolean(column.generated_flag),
        characterMaximumLength: null,
        numericPrecision: null,
        numericScale: null
      }));
      columnsByTable.set(`${schemaName}.${objectName}`, columns);

      const constraintResult = await client.query(
        `
          SELECT
            c.conname AS name,
            c.contype AS kind_code,
            pg_get_constraintdef(c.oid, true) AS definition,
            COALESCE(
              (
                SELECT array_agg(a.attname ORDER BY k.ord)
                FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a
                  ON a.attrelid = c.conrelid
                 AND a.attnum = k.attnum
              ),
              ARRAY[]::text[]
            ) AS columns,
            CASE WHEN c.confrelid <> 0 THEN c.confrelid::regclass::text ELSE '' END AS reference
          FROM pg_constraint c
          WHERE c.conrelid = $1
          ORDER BY c.conname
        `,
        [oid]
      );
      const constraints = (constraintResult.rows ?? []).map((constraint) => ({
        name: String(constraint.name ?? '').trim(),
        kind:
          constraint.kind_code === 'p'
            ? 'PRIMARY KEY'
            : constraint.kind_code === 'u'
              ? 'UNIQUE'
              : constraint.kind_code === 'f'
                ? 'FOREIGN KEY'
                : 'CHECK',
        columns: Array.isArray(constraint.columns)
          ? constraint.columns.map((item) => String(item ?? '').trim()).filter(Boolean)
          : [],
        reference: String(constraint.reference ?? '').trim() || undefined,
        definition: String(constraint.definition ?? '').trim()
      }));
      constraintsByTable.set(`${schemaName}.${objectName}`, constraints);

      if (isTable) {
        const table = {
          schema: schemaName,
          name: objectName,
          kind: 'TABLE',
          columns,
          constraints,
          indexes: indexesByTable.get(`${schemaName}.${objectName}`) ?? [],
          triggers: triggersByTable.get(`${schemaName}.${objectName}`) ?? [],
          definition: buildTableDefinition(
            { schema: schemaName, name: objectName },
            columns,
            constraints
          )
        };
        tables.push(table);
      } else if (isView) {
        const definitionResult = await client.query('SELECT pg_get_viewdef($1::oid, true) AS ddl', [oid]);
        const ddl = String(definitionResult.rows?.[0]?.ddl ?? '').trim();
        views.push({
          schema: schemaName,
          name: objectName,
          kind: 'VIEW',
          definition: buildViewDefinition({ schema: schemaName, name: objectName }, ddl)
        });
      }
    }

    const sequences = (sequenceResult.rows ?? []).map((row) => ({
      schema: String(row.schema_name ?? '').trim(),
      name: String(row.object_name ?? '').trim(),
      kind: 'SEQUENCE',
      dataType: String(row.data_type ?? 'bigint').trim(),
      startValue: String(row.start_value ?? '1').trim(),
      incrementBy: String(row.increment_by ?? '1').trim(),
      minimumValue: String(row.minimum_value ?? '1').trim(),
      maximumValue: String(row.maximum_value ?? '9223372036854775807').trim(),
      cycleOption: row.cycle_option ? 'YES' : 'NO',
      definition: buildSequenceDefinition({
        schema: String(row.schema_name ?? '').trim(),
        name: String(row.object_name ?? '').trim(),
        dataType: String(row.data_type ?? 'bigint').trim(),
        startValue: String(row.start_value ?? '1').trim(),
        incrementBy: String(row.increment_by ?? '1').trim(),
        minimumValue: String(row.minimum_value ?? '1').trim(),
        maximumValue: String(row.maximum_value ?? '9223372036854775807').trim(),
        cycleOption: row.cycle_option ? 'YES' : 'NO'
      })
    }));

    const routines = (routineResult.rows ?? []).map((row) => {
      const schema = String(row.schema_name ?? '').trim();
      const name = String(row.object_name ?? '').trim();
      const kind = String(row.routine_kind ?? 'FUNCTION').trim().toUpperCase() === 'PROCEDURE' ? 'PROCEDURE' : 'FUNCTION';
      const signature = String(row.signature ?? '').trim();
      const definition = buildRoutineDefinition({
        definition: String(row.definition ?? '').trim()
      });
      return {
        schema,
        name,
        kind,
        specificName: signature,
        parameters: [],
        returns: String(row.return_type ?? '').trim(),
        definition
      };
    });

    const indexes = (indexResult.rows ?? []).map((row) => ({
      schema: String(row.schema_name ?? '').trim(),
      tableName: String(row.table_name ?? '').trim(),
      name: String(row.index_name ?? '').trim(),
      kind: 'INDEX',
      unique: Boolean(row.is_unique),
      method: String(row.method ?? '').trim(),
      definition: buildIndexDefinition({ definition: String(row.definition ?? '').trim() })
    }));

    const triggers = (triggerResult.rows ?? []).map((row) => ({
      schema: String(row.schema_name ?? '').trim(),
      tableName: String(row.table_name ?? '').trim(),
      name: String(row.trigger_name ?? '').trim(),
      kind: 'TRIGGER',
      timing: '',
      events: '',
      definition: buildTriggerDefinition({ definition: String(row.definition ?? '').trim() })
    }));

    return {
      side,
      connection: {
        label: connection.label,
        host: connection.host,
        port: connection.port,
        database: connection.database,
        username: connection.username
      },
      serverVersion: String(serverVersionResult.rows?.[0]?.version ?? '').trim(),
      schemas: (schemaResult.rows ?? []).map((row) => String(row.schema_name ?? '').trim()).filter(Boolean),
      tables,
      views,
      routines,
      sequences,
      indexes,
      triggers,
      generatedAt
    };
  });
}

async function executeSql(connectionRaw, sqlText) {
  const text = cleanSql(sqlText);
  if (!text) {
    throw new Error('SQL script is empty.');
  }

  return withPgClient(connectionRaw, async (client) => {
    await client.query('BEGIN');
    try {
      await client.query(text);
      await client.query('COMMIT');
      return { ok: true, message: 'SQL script executed successfully.' };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}

function broadcastUpdateState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update:status-changed', { ...updateState });
  }
}

function setUpdateState(nextState) {
  Object.assign(updateState, nextState);
  broadcastUpdateState();
}

function updateCheckTimestamp() {
  setUpdateState({ lastChecked: new Date().toISOString() });
}

function clearUpdateRetryTimer() {
  if (updateRetryTimer) {
    clearTimeout(updateRetryTimer);
    updateRetryTimer = null;
  }
}

function isRetryableUpdateError(message) {
  const text = String(message ?? '').trim();
  if (!text) {
    return false;
  }
  if (/app-update\.yml|enoent/i.test(text)) {
    return false;
  }
  return /latest\.yml|404|not found|eai_again|enotfound|etimedout|ecconnreset|network/i.test(text);
}

function scheduleUpdateRetry() {
  if (updateRetryTimer || !autoUpdater || !app.isPackaged) {
    return;
  }

  updateRetryTimer = setTimeout(() => {
    updateRetryTimer = null;
    void runUpdateCheck();
  }, UPDATE_CHECK_INTERVAL_MS);
}

function handleUpdateCheckFailure(error) {
  const message = error instanceof Error ? error.message : String(error ?? 'Unknown update error');
  if (/app-update\.yml|enoent/i.test(message)) {
    clearUpdateRetryTimer();
    setUpdateState({
      supported: false,
      checking: false,
      available: false,
      downloaded: false,
      downloading: false,
      installing: false,
      progress: 0,
      error: '',
      message: 'Auto-update is not configured in this build.'
    });
    return;
  }

  const retryable = isRetryableUpdateError(message);
  setUpdateState({
    checking: false,
    available: false,
    downloaded: false,
    downloading: false,
    installing: false,
    progress: 0,
    version: '',
    error: message,
    message: retryable ? `Update metadata unavailable. Retrying in 60 seconds...` : `Update error: ${message}`
  });

  if (retryable) {
    scheduleUpdateRetry();
  } else {
    clearUpdateRetryTimer();
  }
}

async function runUpdateCheck() {
  if (!autoUpdater || updateCheckInFlight) {
    return;
  }

  updateCheckInFlight = true;
  try {
    updateCheckTimestamp();
    await autoUpdater.checkForUpdates();
  } catch (error) {
    handleUpdateCheckFailure(error);
  } finally {
    updateCheckInFlight = false;
  }
}

function githubApiRequestJson(pathname) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        protocol: 'https:',
        hostname: 'api.github.com',
        path: pathname,
        method: 'GET',
        headers: {
          'User-Agent': 'DBCompare-update-check',
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28'
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = JSON.parse(raw);
          } catch {
            json = { raw };
          }
          resolve({ status: Number(res.statusCode || 0), json });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function downloadFileWithRedirect(url, destinationPath, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) {
      reject(new Error('Too many redirects while downloading file.'));
      return;
    }

    const request = https.get(url, (response) => {
      const statusCode = Number(response.statusCode || 0);
      const location = response.headers.location;

      if (statusCode >= 300 && statusCode < 400 && location) {
        response.resume();
        const nextUrl = new URL(location, url).toString();
        resolve(downloadFileWithRedirect(nextUrl, destinationPath, redirectCount + 1));
        return;
      }

      if (statusCode < 200 || statusCode >= 300) {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          reject(new Error(`Download failed with HTTP ${statusCode}. ${body}`.trim()));
        });
        return;
      }

      const fileStream = fsSync.createWriteStream(destinationPath);
      response.pipe(fileStream);
      fileStream.on('finish', () => {
        fileStream.close(() => resolve(destinationPath));
      });
      fileStream.on('error', (error) => {
        response.destroy();
        reject(error);
      });
    });

    request.on('error', reject);
  });
}

async function downloadLatestDmgFromGithub() {
  const config = readAppUpdateConfig();
  if (!config?.owner || !config?.repo) {
    throw new Error('Unable to resolve GitHub owner/repo for updates.');
  }

  const release = await githubApiRequestJson(`/repos/${config.owner}/${config.repo}/releases/latest`);
  const assets = Array.isArray(release?.json?.assets) ? release.json.assets : [];
  if (!assets.length) {
    throw new Error('No assets found on the latest release.');
  }

  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const dmgCandidates = assets.filter(
    (asset) =>
      typeof asset?.name === 'string' &&
      asset.name.toLowerCase().endsWith('.dmg') &&
      typeof asset?.browser_download_url === 'string'
  );
  if (!dmgCandidates.length) {
    throw new Error('Latest release does not contain a DMG asset.');
  }

  const preferred =
    dmgCandidates.find((asset) => asset.name.toLowerCase().includes(`-${arch}`)) || dmgCandidates[0];

  const downloadsDir = app.getPath('downloads');
  const filePath = resolveUniqueFilePath(downloadsDir, String(preferred.name || 'DBCompare.dmg'));
  await downloadFileWithRedirect(String(preferred.browser_download_url), filePath);
  return filePath;
}

function resolveUniqueFilePath(directory, baseName) {
  const parsed = path.parse(baseName);
  let candidate = path.join(directory, baseName);
  let index = 1;
  while (fsSync.existsSync(candidate)) {
    candidate = path.join(directory, `${parsed.name} (${index})${parsed.ext}`);
    index += 1;
  }
  return candidate;
}

function createWindow() {
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, 'icons', process.platform === 'darwin' ? 'icon.icns' : 'icon.png')
    : path.join(__dirname, 'build', 'icons', process.platform === 'darwin' ? 'icon.icns' : 'icon.png');

  mainWindow = new BrowserWindow({
    width: 1680,
    height: 1020,
    backgroundColor: '#08101f',
    title: 'DBCompare',
    icon: iconPath,
    show: false,
    fullscreen: false,
    autoHideMenuBar: true,
    maximizable: true,
    webPreferences: {
      preload: path.join(__dirname, 'electron-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  const startUrl = process.env.ELECTRON_START_URL;
  if (startUrl) {
    mainWindow.loadURL(startUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, 'dist/DBCompare/browser/index.html'));
  }

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return;
    }
    mainWindow.maximize();
    mainWindow.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

async function resolveMacFallbackUpdateStatus() {
  const currentVersion = normalizeVersion(app.getVersion?.() ?? '');
  const checkedAt = new Date().toISOString();
  setUpdateState({
    supported: false,
    checking: true,
    available: false,
    downloading: false,
    downloaded: false,
    installing: false,
    lastChecked: checkedAt,
    error: '',
    message: 'Checking latest version...'
  });

  try {
    const config = readAppUpdateConfig();
    if (!config?.owner || !config?.repo) {
      throw new Error('Unable to resolve GitHub owner/repo for update check.');
    }

    const release = await githubApiRequestJson(`/repos/${config.owner}/${config.repo}/releases/latest`);
    const latestVersionRaw = String(release?.json?.tag_name || release?.json?.name || '').trim();
    const latestVersion = normalizeVersion(latestVersionRaw);

    if (latestVersion && currentVersion && latestVersion === currentVersion) {
      setUpdateState({
        supported: false,
        checking: false,
        available: false,
        downloading: false,
        downloaded: false,
        installing: false,
        lastChecked: checkedAt,
        version: latestVersion,
        message: 'You are on the latest version.',
        error: ''
      });
      return;
    }

    if (latestVersion) {
      setUpdateState({
        supported: false,
        checking: false,
        available: true,
        downloading: true,
        downloaded: false,
        installing: false,
        lastChecked: checkedAt,
        version: latestVersion,
        message: `Update ${latestVersion} is available. Downloading to Downloads...`,
        error: ''
      });

      try {
        const filePath = await downloadLatestDmgFromGithub();
        setUpdateState({
          supported: false,
          checking: false,
          available: true,
          downloading: false,
          downloaded: true,
          installing: false,
          lastChecked: checkedAt,
          version: latestVersion,
          message: `Update downloaded to Downloads: ${filePath}`,
          error: ''
        });
      } catch (downloadError) {
        const message =
          downloadError instanceof Error ? downloadError.message : String(downloadError ?? 'Download failed.');
        setUpdateState({
          supported: false,
          checking: false,
          available: true,
          downloading: false,
          downloaded: false,
          installing: false,
          lastChecked: checkedAt,
          version: latestVersion,
          message: `Update ${latestVersion} is available.`,
          error: message
        });
      }
      return;
    }
  } catch {
    // Fallback to a neutral status below.
  }

  setUpdateState({
    supported: false,
    checking: false,
    available: false,
    downloading: false,
    downloaded: false,
    installing: false,
    lastChecked: checkedAt,
    version: currentVersion,
    message: 'You are on the latest version.',
    error: ''
  });
}

function startMacFallbackPolling() {
  if (updateCheckTimer) {
    return;
  }
  updateCheckTimer = setInterval(() => {
    void resolveMacFallbackUpdateStatus().catch((error) => {
      const message = error instanceof Error ? error.message : String(error ?? 'Unknown update error');
      setUpdateState({
        checking: false,
        error: message,
        message: `Update error: ${message}`
      });
    });
  }, UPDATE_CHECK_INTERVAL_MS);
}

function setupAutoUpdater() {
  if (!autoUpdater) {
    setUpdateState({ supported: false, message: 'Auto-update module is not available in this build.' });
    return;
  }
  if (!app.isPackaged) {
    setUpdateState({ supported: false, message: 'Auto-update is available in packaged builds only.' });
    return;
  }
  if (!readAppUpdateConfig()) {
    setUpdateState({ supported: false, message: 'Auto-update is not configured in this build.' });
    return;
  }

  if (process.platform === 'darwin') {
    void resolveMacFallbackUpdateStatus();
    startMacFallbackPolling();
    return;
  }

  clearUpdateRetryTimer();
  setUpdateState({ supported: true, message: 'Ready to check for updates.' });
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    updateCheckTimestamp();
    setUpdateState({ checking: true, error: '', message: 'Checking for updates...' });
  });

  autoUpdater.on('update-available', (info) => {
    clearUpdateRetryTimer();
    setUpdateState({
      lastChecked: new Date().toISOString(),
      checking: false,
      available: true,
      downloaded: false,
      downloading: false,
      installing: false,
      progress: 0,
      version: String(info?.version ?? ''),
      message: `Update ${String(info?.version ?? '')} is available.`,
      error: ''
    });
  });

  autoUpdater.on('update-not-available', () => {
    clearUpdateRetryTimer();
    setUpdateState({
      lastChecked: new Date().toISOString(),
      checking: false,
      available: false,
      downloading: false,
      downloaded: false,
      installing: false,
      progress: 0,
      message: 'You are on the latest version.',
      error: ''
    });
  });

  autoUpdater.on('download-progress', (progressObj) => {
    setUpdateState({
      lastChecked: new Date().toISOString(),
      downloading: true,
      progress: Math.round(Number(progressObj?.percent ?? 0)),
      message: `Downloading update... ${Math.round(Number(progressObj?.percent ?? 0))}%`,
      error: ''
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    clearUpdateRetryTimer();
    setUpdateState({
      lastChecked: new Date().toISOString(),
      downloading: false,
      downloaded: true,
      available: true,
      version: String(info?.version ?? ''),
      progress: 100,
      message: 'Update downloaded. It will install when the app closes.',
      error: ''
    });
  });

  autoUpdater.on('error', (error) => {
    handleUpdateCheckFailure(error);
  });

  void runUpdateCheck();
}

ipcMain.handle('app:get-info', async () => ({
  name: 'DBCompare',
  version: app.getVersion(),
  platform: process.platform
}));

ipcMain.handle('connection:test', async (_event, payload) => {
  const result = await testConnection(payload?.connection ?? payload);
  return result;
});

ipcMain.handle('connection:snapshot', async (_event, payload) => {
  return loadSnapshot(payload?.connection ?? payload, payload?.side ?? 'source');
});

ipcMain.handle('connection:execute-sql', async (_event, payload) => {
  return executeSql(payload?.connection ?? payload, payload?.sql ?? payload?.sqlText);
});

ipcMain.handle('dbcompare:load-state', async () => {
  return readPersistedState();
});

ipcMain.handle('dbcompare:save-state', async (_event, payload) => {
  const nextState = payload && typeof payload === 'object' ? payload : {};
  await writePersistedState(nextState);
  return { ok: true };
});

ipcMain.handle('file:save-text', async (_event, payload) => {
  const defaultPath =
    String(payload?.defaultPath ?? 'DBCompare-export.sql').trim() || 'DBCompare-export.sql';
  const content = String(payload?.content ?? '');
  const filters =
    Array.isArray(payload?.filters) && payload.filters.length > 0
      ? payload.filters
      : [{ name: 'SQL', extensions: ['sql'] }];

  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath,
    filters
  });

  if (result.canceled || !result.filePath) {
    return {
      ok: false,
      canceled: true,
      path: '',
      message: 'Save canceled.'
    };
  }

  await fs.writeFile(result.filePath, content, 'utf8');
  return {
    ok: true,
    canceled: false,
    path: result.filePath,
    message: `Saved to ${result.filePath}`
  };
});

ipcMain.handle('update:get-status', async () => {
  return { ...updateState };
});

ipcMain.handle('update:download-latest-dmg', async () => {
  try {
    setUpdateState({
      checking: false,
      downloading: true,
      message: 'Downloading latest DMG...',
      error: ''
    });
    const filePath = await downloadLatestDmgFromGithub();
    setUpdateState({
      downloading: false,
      message: `Latest DMG downloaded: ${filePath}`,
      error: ''
    });
    return { ok: true, message: `Downloaded DMG to: ${filePath}`, status: { ...updateState } };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to download latest DMG.';
    setUpdateState({
      downloading: false,
      error: message,
      message: `Update error: ${message}`
    });
    return { ok: false, message, status: { ...updateState } };
  }
});

ipcMain.handle('update:check-for-updates', async () => {
  if (!autoUpdater) {
    setUpdateState({ supported: false, message: 'Auto-update module is not available in this build.' });
    return { ...updateState };
  }
  await runUpdateCheck();
  return { ...updateState };
});

ipcMain.handle('update:download-update', async () => {
  if (!autoUpdater) {
    return { ...updateState, error: 'Auto-update is not available.' };
  }
  const result = await autoUpdater.downloadUpdate();
  return { ...updateState, result };
});

ipcMain.handle('update:install-update', async () => {
  if (!autoUpdater) {
    return { ...updateState, error: 'Auto-update is not available.' };
  }
  setUpdateState({ installing: true, message: 'Installing update...' });
  autoUpdater.quitAndInstall(false, true);
  return { ...updateState };
});

app.setName('DBCompare');

app.whenReady().then(() => {
  createWindow();
  setupAutoUpdater();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (updateCheckTimer) {
    clearInterval(updateCheckTimer);
    updateCheckTimer = null;
  }
  clearUpdateRetryTimer();
  app.quit();
});
