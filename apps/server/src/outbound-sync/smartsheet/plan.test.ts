import { describe, expect, it } from 'vitest';
import { planSmartsheetRows } from './plan.js';

interface Tracked {
  externalId: string | null;
  sentHash: string | null;
  insertMarker: string | null;
}

const tracked = (entries: Array<[string, Tracked]>) => new Map<string, Tracked>(entries);
const ownership = 'syncOut.smartsheet.rowOwnership';

describe('planSmartsheetRows', () => {
  it('retires a pending insert whose POST never went out instead of blocking the run', () => {
    const pendingRecord = 'rec00000000000001';
    const healthyRecord = 'rec00000000000002';
    // The worker committed the pending entry and stopped before sending the insert; the record
    // then left the view.  The confirmed row can still be updated independently.
    const map = tracked([
      [pendingRecord, { externalId: null, sentHash: null, insertMarker: 'pending-marker' }],
      [healthyRecord, { externalId: '101', sentHash: 'previous-hash', insertMarker: 'confirmed-marker' }],
    ]);
    const rows = [{ id: '101', key: healthyRecord, insertMarker: 'confirmed-marker' }];

    const plan = planSmartsheetRows(new Set([healthyRecord]), map, rows);

    expect(plan.active.get(healthyRecord)?.externalId).toBe('101');
    expect(plan.creates).toBe(0);
    expect(plan.gone).toContain(pendingRecord);
  });

  it('recreates a never-inserted record that is still in the view', () => {
    const record = 'rec00000000000001';
    const map = tracked([[record, { externalId: null, sentHash: null, insertMarker: 'pending-marker' }]]);

    const plan = planSmartsheetRows(new Set([record]), map, []);

    expect(plan.active.size).toBe(0);
    expect(plan.creates).toBe(1);
    expect(plan.gone).toContain(record);
  });

  it('still recovers a pending insert through its unique marker', () => {
    const record = 'rec00000000000001';
    const map = tracked([[record, { externalId: null, sentHash: null, insertMarker: 'pending-marker' }]]);
    const rows = [{ id: '55', key: record, insertMarker: 'pending-marker' }];

    const plan = planSmartsheetRows(new Set([record]), map, rows);

    expect(plan.recovered).toEqual([{ recordId: record, externalId: '55', sentHash: null, seenRun: null }]);
    expect(plan.active.get(record)?.externalId).toBe('55');
    expect(plan.creates).toBe(0);
  });

  it('stops for review when two rows carry the same pending marker', () => {
    const record = 'rec00000000000001';
    const map = tracked([[record, { externalId: null, sentHash: null, insertMarker: 'pending-marker' }]]);
    const rows = [
      { id: '55', key: record, insertMarker: 'pending-marker' },
      { id: '56', key: record, insertMarker: 'pending-marker' },
    ];

    expect(() => planSmartsheetRows(new Set([record]), map, rows)).toThrow(ownership);
  });

  it('stops for review when the row carrying the pending marker has a different key', () => {
    const record = 'rec00000000000001';
    const map = tracked([[record, { externalId: null, sentHash: null, insertMarker: 'pending-marker' }]]);
    const rows = [{ id: '55', key: 'rec00000000000099', insertMarker: 'pending-marker' }];

    expect(() => planSmartsheetRows(new Set([record]), map, rows)).toThrow(ownership);
  });

  it('stops for review when the marker was removed but a keyed row remains', () => {
    const record = 'rec00000000000001';
    const map = tracked([[record, { externalId: null, sentHash: null, insertMarker: 'pending-marker' }]]);
    // The insert went out, then someone cleared the marker cell.  A keyed row without the marker
    // is not proof the row is ours, so it must not be silently retired or adopted.
    const rows = [{ id: '55', key: record, insertMarker: '' }];

    expect(() => planSmartsheetRows(new Set([record]), map, rows)).toThrow(ownership);
  });
});
