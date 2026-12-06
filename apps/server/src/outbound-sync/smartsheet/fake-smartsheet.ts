import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

interface Column {
  id: number;
  index: number;
  title: string;
  type: string;
  primary?: boolean;
  description?: string;
}
interface Cell {
  columnId: number;
  value?: unknown;
  objectValue?: unknown;
}
interface Row {
  id: number;
  parentId?: number;
  cells: Cell[];
}
interface Sheet {
  id: number;
  name: string;
  container: string;
  accessLevel: string;
  columns: Column[];
  rows: Row[];
  version: number;
}
interface Folder {
  id: number;
  name: string;
  /** The container path it sits in, such as '/workspaces/90' or '/folders/91' */
  parent: string;
  accessLevel?: string;
  readOnly?: boolean;
}

// Tests keep their syncs in a shared database, so each fake must allocate distinct sheet IDs.
let nextId = 100_000;

export async function startFakeSmartsheet(token: string) {
  const sheets = new Map<number, Sheet>();
  // The folder tree starts one level deep; tests graft deeper folders on to prove drill-down.
  const folders = new Map<number, Folder>([
    [91, { id: 91, name: 'Release folder', parent: '/workspaces/90' }],
  ]);
  const requests: Array<{ method: string; path: string; count: number }> = [];
  const faults = {
    rateLimitAt: 0,
    droppedAdd: false,
    droppedSheet: false,
    workspaceAccess: 'ADMIN',
    beforeAdd: undefined as ((rows: Row[]) => Promise<void>) | undefined,
    rejectedDate: '',
  };
  let addAttempts = 0;

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = request.method ?? 'GET';
    const parts = path.split('/');
    const id = Number(parts[2]);
    const sheet = sheets.get(id);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    let body: unknown = null;
    if (chunks.length) {
      try {
        body = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ errorCode: 1008 }));
        return;
      }
    }
    requests.push({ method, path, count: Array.isArray(body) ? body.length : 0 });
    const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(JSON.stringify(value));
    };
    const error = (status: number, errorCode: number) => json({ errorCode }, status);
    const ok = (result: unknown) => json({ message: 'SUCCESS', resultCode: 0, result });
    if (request.headers.authorization !== `Bearer ${token}`) return error(401, 1002);

    if (method === 'GET' && path === '/workspaces')
      return json({ data: [{ id: 90, name: 'Projects workspace', accessLevel: faults.workspaceAccess }] });
    if (method === 'GET' && path === '/workspaces/90')
      return json({ id: 90, name: 'Projects workspace', accessLevel: faults.workspaceAccess });
    if (method === 'GET' && parts[1] === 'folders' && !parts[3]) {
      const folder = folders.get(id);
      if (!folder) return error(404, 1006);
      return json(folder);
    }
    if (
      method === 'GET' &&
      (path === '/workspaces/90/children' ||
        (parts[1] === 'folders' && parts[3] === 'children' && folders.has(id)))
    ) {
      const container = path.replace(/\/children$/, '');
      const types = url.searchParams.get('childrenResourceTypes')?.split(',') ?? [];
      const items = [
        ...(types.includes('folders')
          ? [...folders.values()]
              .filter((folder) => folder.parent === container)
              .map((folder) => ({ ...folder, resourceType: 'folder' }))
          : []),
        ...[...sheets.values()]
          .filter((sheet) => sheet.container === container && types.includes('sheets'))
          .map(({ id, name, accessLevel }) => ({ id, name, accessLevel, resourceType: 'sheet' })),
      ];
      // Smartsheet pages children with a lastKey token; keep the pages small enough to prove it.
      const offset = Number(url.searchParams.get('lastKey') ?? '0');
      return json({
        data: items.slice(offset, offset + 100),
        lastKey: offset + 100 < items.length ? String(offset + 100) : null,
      });
    }
    if (method === 'GET' && path === '/sheets')
      return json({
        pageNumber: 1,
        totalPages: 1,
        data: [...sheets.values()].map(({ id, name, accessLevel }) => ({ id, name, accessLevel })),
      });

    if (
      method === 'POST' &&
      (path === '/workspaces/90/sheets' ||
        (parts[1] === 'folders' && parts[3] === 'sheets' && folders.has(id)))
    ) {
      if (faults.workspaceAccess !== 'ADMIN') return error(403, 1004);
      const folder = parts[1] === 'folders' ? folders.get(id) : undefined;
      if (
        folder &&
        (folder.readOnly || (folder.accessLevel && !['OWNER', 'ADMIN'].includes(folder.accessLevel)))
      )
        return error(403, 1004);
      const columns = (body as { columns: Column[] }).columns.map((column, index) => ({
        ...column,
        id: nextId++,
        index,
      }));
      if (columns[0]?.type !== 'TEXT_NUMBER' || columns.filter((column) => column.primary).length !== 1)
        return error(400, 1057);
      const made = {
        id: nextId++,
        name: (body as { name: string }).name,
        container: path.replace(/\/sheets$/, ''),
        accessLevel: 'OWNER',
        columns,
        rows: [],
        version: 1,
      };
      sheets.set(made.id, made);
      if (faults.droppedSheet) {
        faults.droppedSheet = false;
        response.destroy();
        return;
      }
      return ok(made);
    }
    if (parts[1] !== 'sheets' || !sheet) return error(404, 1006);

    if (method === 'GET' && !parts[3]) {
      const columns = url.searchParams.get('columnIds')?.split(',').map(Number);
      const size = Number(url.searchParams.get('pageSize')) || 100;
      const page = Number(url.searchParams.get('page')) || 1;
      const rows = sheet.rows.slice((page - 1) * size, page * size);
      return json({
        ...sheet,
        totalRowCount: sheet.rows.length,
        rows: columns
          ? rows.map((row) => ({
              ...row,
              cells: row.cells.filter((cell) => columns.includes(cell.columnId)),
            }))
          : rows,
      });
    }
    if (sheet.accessLevel === 'VIEWER') return error(403, 1004);
    if (method === 'POST' && parts[3] === 'columns') {
      if ((body as Column[]).some((column) => column.index !== sheet.columns.length)) return error(400, 1031);
      const made = (body as Column[]).map((column, index) => ({
        ...column,
        index: sheet.columns.length + index,
        id: nextId++,
      }));
      sheet.columns.push(...made);
      sheet.version++;
      return ok(made);
    }
    if (parts[3] !== 'rows') return error(404, 1006);
    if (method === 'DELETE') {
      if (url.searchParams.get('ignoreRowsNotFound') !== 'true') return error(400, 1009);
      const ids = new Set(url.searchParams.get('ids')!.split(',').map(Number));
      // Smartsheet cascades deletion through the entire row hierarchy.
      const children = new Map<number, number[]>();
      for (const row of sheet.rows) {
        if (row.parentId) children.set(row.parentId, [...(children.get(row.parentId) ?? []), row.id]);
      }
      for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child);
      const removed = sheet.rows.filter((row) => ids.has(row.id)).map((row) => row.id);
      sheet.rows = sheet.rows.filter((row) => !ids.has(row.id));
      sheet.version++;
      return ok(removed);
    }
    if (method !== 'POST' && method !== 'PUT') return error(405, 1010);
    if ((body as unknown[]).length > 500) return error(400, 1061);
    if (method === 'POST' && ++addAttempts === faults.rateLimitAt)
      return json({ errorCode: 4003 }, 429, { 'retry-after': '2' });
    if (url.searchParams.get('allowPartialSuccess') !== 'true') return error(400, 1009);

    if (method === 'POST') await faults.beforeAdd?.(body as Row[]);
    const result: Row[] = [];
    const failedItems: Array<{ index: number; error: { errorCode: number } }> = [];
    for (const [index, row] of (body as Row[]).entries()) {
      const code = row.cells.some((cell) => !sheet.columns.some((column) => column.id === cell.columnId))
        ? 1036
        : row.cells.some((cell) => typeof cell.value === 'number' && Math.abs(cell.value) > 2 ** 53)
          ? 1148
          : faults.rejectedDate && row.cells.some((cell) => cell.value === faults.rejectedDate)
            ? 1042
            : 0;
      if (code) {
        failedItems.push({ index, error: { errorCode: code } });
        continue;
      }
      const target =
        method === 'POST' ? { id: nextId++, cells: [] } : sheet.rows.find(({ id }) => id === row.id);
      if (!target) {
        failedItems.push({ index, error: { errorCode: 1034 } });
        continue;
      }
      const cells = new Map(target.cells.map((cell) => [cell.columnId, cell]));
      for (const cell of row.cells) cells.set(cell.columnId, cell);
      target.cells = [...cells.values()];
      if (method === 'POST') sheet.rows.push(target);
      result.push(target);
    }
    sheet.version++;
    if (method === 'POST' && faults.droppedAdd) {
      faults.droppedAdd = false;
      response.destroy();
      return;
    }
    if (!failedItems.length) return ok(result.reverse());
    return json({ message: 'PARTIAL_SUCCESS', resultCode: 3, result: result.reverse(), failedItems });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    sheets,
    folders,
    faults,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
