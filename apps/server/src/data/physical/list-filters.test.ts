import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  conditionMatches,
  newId,
  operatorsForField,
  type CommandBatchResult,
  type DatabaseSchema,
  type FieldMeta,
  type FilterCondition,
  type RowsPage,
} from '@riosoma/contracts';
import { ident, query, sql } from '@riosoma/db';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { startServer, type ServerFixture } from '../../test/fixture.js';

let postgres: TestPostgres;
let server: ServerFixture;

beforeAll(async () => {
  postgres = await startTestPostgres();
  server = await startServer(postgres, 'list_filters');
}, 60_000);

afterAll(async () => {
  await server?.close();
  await postgres?.stop();
});

async function send(method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) {
  return server.app.inject({
    method,
    url,
    payload: payload as Record<string, unknown> | undefined,
    headers: server.owner.headers,
  });
}

const field = (name: string, type: string, options?: Record<string, unknown>) => ({
  id: newId('field'),
  name,
  type,
  options,
});

const table = (name: string, fields: ReturnType<typeof field>[]) => ({
  id: newId('table'),
  name,
  fields,
  view: { id: newId('view'), name: 'Grid' },
});

async function commandRaw(databaseId: string, input: Record<string, unknown>) {
  return send('POST', `/api/databases/${databaseId}/commands`, {
    clientId: newId('client'),
    commands: [{ id: newId('command'), groupId: newId('action'), ...input }],
  });
}

async function command(databaseId: string, input: Record<string, unknown>) {
  const result = await commandRaw(databaseId, input);
  expect(result.statusCode, result.body).toBeLessThan(300);
  expect(result.json<CommandBatchResult>().results[0]?.status, result.body).toBe('applied');
}

async function rows(databaseId: string, tableId: string, values: Record<string, unknown>[]) {
  const records = values.map((value) => ({ id: newId('record'), values: value }));
  await command(databaseId, { kind: 'record.create', tableId, records });
  return records.map((record) => record.id);
}

async function assertMatchesConditionMatches(
  databaseId: string,
  viewId: string,
  targets: Array<{ id: string; name: string; sample: unknown; hidden?: true }>,
) {
  const schema = (await send('GET', `/api/databases/${databaseId}/schema`)).json<DatabaseSchema>();
  const byId = new Map<string, FieldMeta>(schema.fields.map((item) => [item.id, item]));
  const allRows = (await send('GET', `/api/views/${viewId}/rows?tz=UTC`))
    .json<RowsPage>()
    .rows.map((row) => row!);

  for (const target of targets) {
    const meta = byId.get(target.id)!;
    for (const op of operatorsForField(meta)) {
      const value = op === 'isEmpty' || op === 'isNotEmpty' ? undefined : target.sample;
      const condition: FilterCondition = { id: 'c1', fieldId: target.id, operator: op, value };
      const jsIds = allRows
        .filter((row) =>
          conditionMatches(meta, row.values[target.id] ?? null, condition, {
            timeZone: 'UTC',
            now: new Date(),
          }),
        )
        .map((row) => row.id);
      // A sample the cell shows has to be found, or both sides could agree on nothing.
      if (op === 'contains') expect(jsIds.length > 0, `${target.name} shows its sample`).toBe(!target.hidden);
      await command(databaseId, {
        kind: 'view.update',
        viewId,
        config: { filter: { conjunction: 'and', conditions: [condition] } },
      });
      const pageRes = await send('GET', `/api/views/${viewId}/rows?tz=UTC`);
      expect(pageRes.statusCode, `${target.name} ${op}: ${pageRes.body}`).toBe(200);
      expect(
        pageRes.json<RowsPage>().rows.map((row) => row!.id),
        `${target.name} ${op}`,
      ).toEqual(jsIds);
    }
  }
}

describe('list formulas and lookups against conditionMatches', () => {
  it('filters and sorts SQL-computable list formulas identically to conditionMatches and rejects non-SQL ones', async () => {
    const db = newId('database');
    const txt = field('Txt', 'text');
    const srcNum = field('SrcNum', 'number');
    const srcRed = newId('choice');
    const srcBlue = newId('choice');
    const srcTags = field('SrcTags', 'multipleSelect', {
      choices: [
        { id: srcRed, name: 'Red', color: 'red' },
        { id: srcBlue, name: 'Blue', color: 'blue' },
      ],
    });
    const sources = table('Sources', [txt, srcNum, srcTags]);
    const res = await send('POST', '/api/databases', {
      id: db,
      name: 'List Formula Filters',
      table: sources,
    });
    expect(res.statusCode, res.body).toBeLessThan(300);

    const num = field('Num', 'number');
    const cRed = newId('choice');
    const cBlue = newId('choice');
    const tags = field('Tags', 'multipleSelect', {
      choices: [
        { id: cRed, name: 'Red', color: 'red' },
        { id: cBlue, name: 'Blue', color: 'blue' },
      ],
    });
    const tasks = table('Tasks', [field('Task', 'text'), num, tags]);
    await command(db, { kind: 'table.create', table: tasks });
    const link = field('Source', 'link', { linkedTableId: sources.id });
    const lkTxt = field('LkTxt', 'lookup', { linkFieldId: link.id, targetFieldId: txt.id });
    const fPrevList = field('FPrevList', 'formula', { expression: 'PREVIOUS({Tags})' });
    const fXlookup = field('FXlookup', 'formula', {
      expression: `XLOOKUP(1 / {Num}, ${sources.id}[${srcNum.id}], ${sources.id}[${srcTags.id}])`,
    });
    const fArrComp = field('FArrComp', 'formula', { expression: 'ARRAYCOMPACT({Tags})' });
    const fLkList = field('FLkList', 'formula', { expression: '{LkTxt}' });
    for (const f of [link, lkTxt, fPrevList, fXlookup, fArrComp, fLkList]) {
      await command(db, { kind: 'field.create', tableId: tasks.id, field: f });
    }

    const [sAlpha] = await rows(db, sources.id, [
      { [txt.id]: 'Alpha', [srcNum.id]: 1, [srcTags.id]: [srcRed] },
    ]);
    await rows(db, tasks.id, [
      { [link.id]: [sAlpha], [num.id]: 1, [tags.id]: [cRed] },
      { [link.id]: [sAlpha], [num.id]: 0, [tags.id]: [cRed, cBlue] },
      { [num.id]: 2, [tags.id]: [] },
    ]);

    await assertMatchesConditionMatches(db, tasks.view.id, [
      { id: fPrevList.id, name: fPrevList.name, sample: 'Red' },
      { id: fXlookup.id, name: fXlookup.name, sample: 'Red' },
    ]);

    // Sorting by a SQL-computable list formula does not fail.
    await command(db, {
      kind: 'view.update',
      viewId: tasks.view.id,
      config: { filter: null, sorts: [{ fieldId: fPrevList.id, direction: 'asc' }] },
    });
    const sortedRes = await send('GET', `/api/views/${tasks.view.id}/rows?tz=UTC`);
    expect(sortedRes.statusCode, sortedRes.body).toBe(200);

    // List formulas SQL cannot compute behave like scalar formulas SQL cannot compute.
    for (const unsupported of [fArrComp, fLkList]) {
      const rejected = await commandRaw(db, {
        kind: 'view.update',
        viewId: tasks.view.id,
        config: {
          filter: {
            conjunction: 'and',
            conditions: [{ id: 'c1', fieldId: unsupported.id, operator: 'contains', value: 'Red' }],
          },
        },
      });
      expect(rejected.statusCode, rejected.body).toBe(200);
      expect(rejected.json<CommandBatchResult>().results[0]?.error?.messageKey).toBe(
        'data.formula.notSortable',
      );
    }
  });

  it('filters lookups of object-valued and list-valued fields identically to conditionMatches', async () => {
    const db = newId('database');
    const member = await server.addMember({ name: 'Ada' });
    const cRed = newId('choice');
    const cBlue = newId('choice');
    const att1 = newId('attachment');
    const att2 = newId('attachment');

    const mc = field('MC', 'multiCurrency');
    const tiny = field('Tiny', 'multiCurrency', { precision: 8 });
    const small = field('Small', 'number');
    const dr = field('DR', 'dateRange');
    const drTimed = field('DRTimed', 'dateRange', { includeTime: true, timeZone: 'Asia/Tokyo' });
    const loc = field('Loc', 'location');
    const sig = field('Sig', 'signature');
    const hist = field('Hist', 'changeLog');
    const att = field('Att', 'attachment');
    const usr = field('Usr', 'user', { allowMultiple: true });
    const sel = field('Sel', 'singleSelect', {
      choices: [
        { id: cRed, name: 'Red', color: 'red' },
        { id: cBlue, name: 'Blue', color: 'blue' },
      ],
    });
    const msel = field('MSel', 'multipleSelect', {
      choices: [
        { id: cRed, name: 'Red', color: 'red' },
        { id: cBlue, name: 'Blue', color: 'blue' },
      ],
    });
    const targets = table('Targets', [field('TName', 'text')]);
    const res = await send('POST', '/api/databases', {
      id: db,
      name: 'Lookup Compound Review',
      table: targets,
    });
    expect(res.statusCode, res.body).toBeLessThan(300);

    const sources = table('Sources', [
      field('Name', 'text'),
      mc,
      tiny,
      small,
      dr,
      drTimed,
      loc,
      sig,
      hist,
      att,
      usr,
      sel,
      msel,
    ]);
    await command(db, { kind: 'table.create', table: sources });
    const refLink = field('Target', 'link', { linkedTableId: targets.id });
    const lineItemDesc = field('Desc', 'text');
    const lines = field('Lines', 'lineItems', { columns: [lineItemDesc] });
    for (const f of [refLink, lines]) {
      await command(db, { kind: 'field.create', tableId: sources.id, field: f });
    }
    for (const attId of [att1, att2]) {
      await query(
        server.pool,
        sql`INSERT INTO ${ident(server.schemas.app, 'files')} (id, org_id, table_id, field_id, name, size, type, sha256, storage, storage_key, attached_at)
        VALUES (${attId}, ${server.owner.info.org.id}, ${sources.id}, ${att.id}, ${`${attId}.txt`}, 3, 'text/plain', ${'a'.repeat(64)}, 'postgres', ${attId}, now())`,
      );
    }

    const [t1, t2] = await rows(db, targets.id, [{}, {}]);
    const lineRec1 = newId('record');
    const lineRec2 = newId('record');
    const [s1, s2] = await rows(db, sources.id, [
      {
        [mc.id]: { code: 'USD', amount: 100 },
        [tiny.id]: { code: 'USD', amount: 0.0000001 },
        [small.id]: 0.00000025,
        [dr.id]: { start: '2026-06-01', end: '2026-06-05' },
        [drTimed.id]: { start: '2026-06-01T10:00:00.000Z', end: '2026-06-02T10:00:00.000Z' },
        [loc.id]: { lat: 48.8566, lng: 2.3522, label: 'Paris' },
        [sig.id]: { name: 'Ada', drawing: { path: 'M10 20l3 2', width: 100, height: 50 } },
        [att.id]: [att1],
        [usr.id]: [member.userId],
        [refLink.id]: [t1],
        [sel.id]: cRed,
        [msel.id]: [cRed, cBlue],
        [lines.id]: [{ id: lineRec1, values: { [lineItemDesc.id]: 'Item One' } }],
      },
      {
        [mc.id]: { code: 'EUR', amount: 50 },
        [dr.id]: { start: '2026-06-10', end: '2026-06-12' },
        [drTimed.id]: { start: '2026-06-10T10:00:00.000Z', end: '2026-06-11T10:00:00.000Z' },
        [loc.id]: { lat: 45.764, lng: 4.8357, label: null },
        [sig.id]: { name: 'Bob', drawing: null },
        [att.id]: [att2],
        [usr.id]: [server.owner.userId],
        [refLink.id]: [t2],
        [sel.id]: cBlue,
        [msel.id]: [cBlue],
        [lines.id]: [{ id: lineRec2, values: { [lineItemDesc.id]: 'Item Two' } }],
      },
    ]);

    const tasks = table('Tasks', [field('Task', 'text')]);
    await command(db, { kind: 'table.create', table: tasks });
    const link = field('Source', 'link', { linkedTableId: sources.id });
    const lkMc = field('LkMc', 'lookup', { linkFieldId: link.id, targetFieldId: mc.id });
    const rlMc = field('RlMc', 'rollup', { linkFieldId: link.id, targetFieldId: mc.id, fn: 'arrayUnique' });
    const lkTiny = field('LkTiny', 'lookup', { linkFieldId: link.id, targetFieldId: tiny.id });
    const rlSmall = field('RlSmall', 'rollup', {
      linkFieldId: link.id,
      targetFieldId: small.id,
      fn: 'arrayUnique',
    });
    const lkDr = field('LkDr', 'lookup', { linkFieldId: link.id, targetFieldId: dr.id });
    const lkDrTimed = field('LkDrTimed', 'lookup', { linkFieldId: link.id, targetFieldId: drTimed.id });
    const lkLoc = field('LkLoc', 'lookup', { linkFieldId: link.id, targetFieldId: loc.id });
    const lkSig = field('LkSig', 'lookup', { linkFieldId: link.id, targetFieldId: sig.id });
    const lkHist = field('LkHist', 'lookup', { linkFieldId: link.id, targetFieldId: hist.id });
    const lkAtt = field('LkAtt', 'lookup', { linkFieldId: link.id, targetFieldId: att.id });
    const lkUsr = field('LkUsr', 'lookup', { linkFieldId: link.id, targetFieldId: usr.id });
    const lkRef = field('LkRef', 'lookup', { linkFieldId: link.id, targetFieldId: refLink.id });
    const lkSel = field('LkSel', 'lookup', { linkFieldId: link.id, targetFieldId: sel.id });
    const lkMsel = field('LkMsel', 'lookup', { linkFieldId: link.id, targetFieldId: msel.id });
    const lkLines = field('LkLines', 'lookup', { linkFieldId: link.id, targetFieldId: lines.id });
    for (const f of [
      link,
      lkMc,
      rlMc,
      lkTiny,
      rlSmall,
      lkDr,
      lkDrTimed,
      lkLoc,
      lkSig,
      lkHist,
      lkAtt,
      lkUsr,
      lkRef,
      lkSel,
      lkMsel,
      lkLines,
    ]) {
      await command(db, { kind: 'field.create', tableId: tasks.id, field: f });
    }

    const nested = table('Nested', [field('N', 'text')]);
    await command(db, { kind: 'table.create', table: nested });
    const taskLink = field('Task', 'link', { linkedTableId: tasks.id });
    const lkNestedMc = field('LkNestedMc', 'lookup', { linkFieldId: taskLink.id, targetFieldId: lkMc.id });
    await command(db, { kind: 'field.create', tableId: nested.id, field: taskLink });
    await command(db, { kind: 'field.create', tableId: nested.id, field: lkNestedMc });

    const [task1, task2] = await rows(db, tasks.id, [{ [link.id]: [s1] }, { [link.id]: [s2] }, {}]);
    await rows(db, nested.id, [{ [taskLink.id]: [task1] }, { [taskLink.id]: [task2] }, {}]);

    await assertMatchesConditionMatches(db, tasks.view.id, [
      { id: lkMc.id, name: lkMc.name, sample: 'USD 100' },
      { id: rlMc.id, name: rlMc.name, sample: 'USD 100' },
      { id: lkTiny.id, name: lkTiny.name, sample: 'USD 0.0000001' },
      { id: rlSmall.id, name: rlSmall.name, sample: '0.00000025' },
      { id: lkDr.id, name: lkDr.name, sample: '2026-06-05' },
      { id: lkDr.id, name: lkDr.name, sample: '2026-06-01/2026-06-05' },
      { id: lkDrTimed.id, name: lkDrTimed.name, sample: '2026-06-02' },
      { id: lkLoc.id, name: lkLoc.name, sample: 'Paris' },
      { id: lkLoc.id, name: lkLoc.name, sample: '45.764, 4.8357' },
      { id: lkLoc.id, name: lkLoc.name, sample: 'label', hidden: true },
      { id: lkSig.id, name: lkSig.name, sample: 'Ada' },
      { id: lkHist.id, name: lkHist.name, sample: sources.id, hidden: true },
      { id: lkAtt.id, name: lkAtt.name, sample: att1 },
      { id: lkUsr.id, name: lkUsr.name, sample: member.userId },
      { id: lkRef.id, name: lkRef.name, sample: t1 },
      { id: lkSel.id, name: lkSel.name, sample: cRed },
      { id: lkMsel.id, name: lkMsel.name, sample: cRed },
      { id: lkLines.id, name: lkLines.name, sample: lineRec1 },
    ]);

    await assertMatchesConditionMatches(db, nested.view.id, [
      { id: lkNestedMc.id, name: lkNestedMc.name, sample: 'USD 100' },
    ]);
  });

  it('filters lookups and rollups with errors identically to conditionMatches', async () => {
    const db = newId('database');
    const num = field('Num', 'number');
    const txt = field('Txt', 'text');
    const chk = field('Chk', 'checkbox');
    const dt = field('Dt', 'date', { includeTime: true, timeZone: 'Asia/Tokyo' });
    const dOnly = field('DOnly', 'date', { includeTime: false });
    const divErr = field('DivErr', 'formula', { expression: '1 / {Num}' });
    const dtErr = field('DtErr', 'formula', {
      expression: 'IF({Num} = 0, DATEADD({Dt}, 1 / 0, "day"), {Dt})',
      timeZone: 'America/Los_Angeles',
    });
    const sources = table('Sources', [num, txt, chk, dt, dOnly, divErr, dtErr]);
    const res = await send('POST', '/api/databases', {
      id: db,
      name: 'Lookup Rollup Review',
      table: sources,
    });
    expect(res.statusCode, res.body).toBeLessThan(300);

    const tasks = table('Tasks', [field('Task', 'text')]);
    await command(db, { kind: 'table.create', table: tasks });
    const link = field('Source', 'link', { linkedTableId: sources.id });
    const lkNum = field('LkNum', 'lookup', { linkFieldId: link.id, targetFieldId: divErr.id });
    const lkTxt = field('LkTxt', 'lookup', { linkFieldId: link.id, targetFieldId: txt.id });
    const lkChk = field('LkChk', 'lookup', { linkFieldId: link.id, targetFieldId: chk.id });
    const lkDt = field('LkDt', 'lookup', { linkFieldId: link.id, targetFieldId: dtErr.id });
    const lkDOnly = field('LkDOnly', 'lookup', { linkFieldId: link.id, targetFieldId: dOnly.id });
    const rlSum = field('RlSum', 'rollup', { linkFieldId: link.id, targetFieldId: divErr.id, fn: 'sum' });
    const rlUniq = field('RlUniq', 'rollup', {
      linkFieldId: link.id,
      targetFieldId: txt.id,
      fn: 'arrayUnique',
    });
    const rlUniqErr = field('RlUniqErr', 'rollup', {
      linkFieldId: link.id,
      targetFieldId: divErr.id,
      fn: 'arrayUnique',
    });
    const rlAnd = field('RlAnd', 'rollup', { linkFieldId: link.id, targetFieldId: chk.id, fn: 'and' });
    const rlConcat = field('RlConcat', 'rollup', {
      linkFieldId: link.id,
      targetFieldId: txt.id,
      fn: 'concatenate',
    });
    for (const f of [link, lkNum, lkTxt, lkChk, lkDt, lkDOnly, rlSum, rlUniq, rlUniqErr, rlAnd, rlConcat]) {
      await command(db, { kind: 'field.create', tableId: tasks.id, field: f });
    }

    const [sZero, sTwo, sNeg] = await rows(db, sources.id, [
      {
        [num.id]: 0,
        [txt.id]: 'Alpha',
        [chk.id]: true,
        [dt.id]: '2026-06-01T18:00:00Z',
        [dOnly.id]: '2026-06-01',
      },
      {
        [num.id]: 2,
        [txt.id]: 'Beta',
        [chk.id]: false,
        [dt.id]: '2026-06-02T12:00:00Z',
        [dOnly.id]: '2026-06-02',
      },
      { [num.id]: -1, [txt.id]: '', [chk.id]: null, [dt.id]: null, [dOnly.id]: null },
    ]);
    await rows(db, tasks.id, [
      { [link.id]: [sZero] },
      { [link.id]: [sTwo] },
      { [link.id]: [sZero, sTwo] },
      { [link.id]: [sNeg] },
      {},
    ]);

    const schema = (await send('GET', `/api/databases/${db}/schema`)).json<DatabaseSchema>();
    const byId = new Map<string, FieldMeta>(schema.fields.map((item) => [item.id, item]));
    const allRows = (await send('GET', `/api/views/${tasks.view.id}/rows?tz=UTC`))
      .json<RowsPage>()
      .rows.map((row) => row!);

    for (const f of [lkNum, lkTxt, lkChk, lkDt, lkDOnly, rlSum, rlUniq, rlUniqErr, rlAnd, rlConcat]) {
      const meta = byId.get(f.id)!;
      for (const op of operatorsForField(meta)) {
        let value: unknown;
        if (op !== 'isEmpty' && op !== 'isNotEmpty') {
          if (meta.type === 'rollup' && meta.options.resultType === 'boolean') value = true;
          else if (meta.type === 'lookup' && meta.options.resultType === 'boolean') value = false;
          else {
            const rt = 'resultType' in meta.options ? meta.options.resultType : 'text';
            if (rt === 'number') value = 0.5;
            else if (rt === 'date' || rt === 'datetime')
              value =
                op === 'isWithin' ? { mode: 'pastDays', days: 7 } : { mode: 'exactDate', date: '2026-06-02' };
            else value = 'Alpha';
          }
        }
        const condition: FilterCondition = { id: 'c1', fieldId: f.id, operator: op, value };
        const jsIds = allRows
          .filter((row) =>
            conditionMatches(meta, row.values[f.id] ?? null, condition, {
              timeZone: 'UTC',
              now: new Date(),
            }),
          )
          .map((row) => row.id);
        await command(db, {
          kind: 'view.update',
          viewId: tasks.view.id,
          config: { filter: { conjunction: 'and', conditions: [condition] } },
        });
        const pageRes = await send('GET', `/api/views/${tasks.view.id}/rows?tz=UTC`);
        expect(pageRes.statusCode, `${f.name} ${op}: ${pageRes.body}`).toBe(200);
        expect(
          pageRes.json<RowsPage>().rows.map((row) => row!.id),
          `${f.name} ${op}`,
        ).toEqual(jsIds);
      }
    }
  });
});
