import { DatabaseSchema, LIMITS, PlatformImport, PlatformUploadResponse, RowsPage } from '@riosoma/contracts';
import { startTestPostgres, type TestPostgres } from '@riosoma/testkit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startServer, type ServerFixture } from '../../../../test/fixture.js';
import { call, finished } from '../../../../test/platforms/harness.js';

let kit: TestPostgres;
let server: ServerFixture;

beforeAll(async () => {
  kit = await startTestPostgres();
  server = await startServer(kit, 'filemaker_many_to_many');
}, 60_000);

afterAll(async () => {
  await server?.close();
  await kit?.stop();
});

function table(layout: string, names: string[], key: string) {
  return `<FMPXMLRESULT><ERRORCODE>0</ERRORCODE><DATABASE NAME="Work.fmp12" LAYOUT="${layout}" RECORDS="${names.length}"/>
    <METADATA><FIELD NAME="Label" TYPE="TEXT"/><FIELD NAME="${key}" TYPE="TEXT"/></METADATA>
    <RESULTSET FOUND="${names.length}">
      ${names.map((name, i) => `<ROW RECORDID="${i + 1}"><COL><DATA>${name}</DATA></COL><COL><DATA>EMEA</DATA></COL></ROW>`).join('')}
    </RESULTSET></FMPXMLRESULT>`;
}

async function upload(name: string, payload: string, uploadId?: string) {
  const response = await server.app.inject({
    method: 'POST',
    url: '/api/imports/filemaker/uploads',
    headers: {
      ...server.owner.headers,
      'content-type': 'application/octet-stream',
      'x-file-name': name,
      ...(uploadId ? { 'x-upload-id': uploadId } : {}),
    },
    payload: Buffer.from(payload),
  });
  expect(response.statusCode, response.body).toBe(200);
  return PlatformUploadResponse.parse(response.json()).uploadId;
}

const design = `<FMPREPORT><File name="Work.fmp12"><RelationshipGraph><RelationshipList>
      <Relationship id="1"><LeftTable name="Offices"/><RightTable name="Reps"/><JoinPredicateList>
        <JoinPredicate type="Equal">
          <LeftField><Field table="Offices" name="Region"/></LeftField>
          <RightField><Field table="Reps" name="Territory"/></RightField>
        </JoinPredicate>
      </JoinPredicateList></Relationship>
    </RelationshipList></RelationshipGraph></File></FMPREPORT>`;

it('preserves every matching row when a DDR equality join has duplicates on both sides', async () => {
  const id = await upload('offices.xml', table('Offices', ['London', 'Paris'], 'Region'));
  await upload('reps.xml', table('Reps', ['Ada', 'Grace'], 'Territory'), id);
  await upload('design.xml', design, id);
  const started = PlatformImport.parse(
    await call(server, 'POST', '/api/imports/filemaker', { uploadId: id }),
  );
  const job = await finished(server, 'filemaker', started.id);
  expect(job.state, JSON.stringify(job.error)).toBe('finished');
  const schema = DatabaseSchema.parse(await call(server, 'GET', `/api/databases/${job.databaseId}/schema`));
  const reps = schema.tables.find((table) => table.name === 'Reps')!;
  const offices = schema.tables.find((table) => table.name === 'Offices')!;
  const territory = schema.fields.find((field) => field.tableId === reps.id && field.name === 'Territory')!;
  const reverse = schema.fields.find((field) => field.tableId === offices.id && field.type === 'link')!;
  expect(territory).toMatchObject({ type: 'link', options: { prefersSingle: false } });

  const rows = async (tableId: string) => {
    const view = schema.views.find((entry) => entry.tableId === tableId)!;
    const page = RowsPage.parse(await call(server, 'GET', `/api/views/${view.id}/rows?limit=10`));
    return page.rows.map((row) => {
      if (!row) throw new Error('Expected a row in the linked view');
      return row;
    });
  };
  const repRows = await rows(reps.id);
  const officeRows = await rows(offices.id);
  expect(repRows).toHaveLength(2);
  expect(officeRows).toHaveLength(2);
  for (const row of repRows) expect(row.values[territory.id]).toEqual(officeRows.map((office) => office.id));
  for (const row of officeRows) expect(row.values[reverse.id]).toEqual(repRows.map((rep) => rep.id));
});

it.each([
  [708, 708],
  [1, LIMITS.linksPerCell + 1],
])('rejects a join outside the link budget (%i offices, %i reps)', async (offices, reps) => {
  const id = await upload('offices.xml', table('Offices', Array(offices).fill('Office'), 'Region'));
  await upload('reps.xml', table('Reps', Array(reps).fill('Rep'), 'Territory'), id);
  await upload('design.xml', design, id);
  const response = await call<{ error: { messageKey: string } }>(
    server,
    'POST',
    '/api/imports/filemaker/preview',
    { uploadId: id },
    422,
  );
  expect(response.error.messageKey).toBe('import.platform.fileComplexity');
});
