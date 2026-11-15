import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { fetchHekEventsForWindow, fetchHekEventsWithReceiptForWindow } from '../solar-events-hek';
import { createSolarEventImageSelection } from '../../../../shared/solar-event-image-selection';
import { solarHekReferenceUrls, solarHekReferences } from '../../../../shared/solar-hek-reference-links';

afterEach(() => vi.unstubAllGlobals());

const window = { start: '2026-09-27T00:00:00Z', end: '2026-09-28T00:00:00Z', resultLimit: 2 };

it('reads the current HER array-of-event-objects response without inventing missing fields', async () => {
  const fetch = vi.fn(async () => new Response(JSON.stringify({ result: [
    { kb_archivid: 'ivo://helio-informatics.org/FL_example', event_type: 'FL',
      event_starttime: '2026-09-27T01:00:00', event_endtime: '2026-09-27T01:05:00',
      event_coordsys: 'UTC-HPC-TOPO', hpc_x: 300, hpc_y: -120, hgc_x: -35, hgc_y: -12, frm_name: 'reporting method',
      obs_observatory: 'SDO', ar_noaanum: 14534,
      FL_PeakFlux: 1.5e-5, FL_PeakFluxUnit: 'W/m^2', MaxMagFieldStrength: 2100, MaxMagFieldStrengthUnit: 'G',
      AR_NumSpots: 5, AR_MtWilsonCls: 'Beta',
      refs: [
        { ref_name: 'FRM_URL', ref_type: 'unknown', ref_url: 'http://solarmonitor.org/example' },
        { ref_name: 'SDO Movie', ref_type: 'movie', ref_url: 'https://example.org/context' },
        { ref_name: 'Unsafe', ref_type: 'movie', ref_url: 'javascript:alert(1)' },
      ] },
    { kb_archivid: 'ivo://helio-informatics.org/AR_example', event_type: 'AR',
      event_starttime: '2026-09-27T01:30:00', event_endtime: '2026-09-27T01:35:00' },
  ], overmax: false })));
  vi.stubGlobal('fetch', fetch);

  const events = await fetchHekEventsForWindow(window);
  expect(events).toHaveLength(2);
  expect(events[0]).toMatchObject({ ivorn: 'ivo://helio-informatics.org/FL_example',
    event_type: 'FL', start: '2026-09-27T01:00:00Z', end: '2026-09-27T01:05:00Z',
    event_coordsys: 'UTC-HPC-TOPO', frm_name: 'reporting method',
    frame: 'reporting method', observatory: 'SDO', noaa_ar: 14534, u: 0.25, v: -0.1,
    hgc_x: -35, hgc_y: -12 });
  expect(events[0].scientific_measurements).toMatchObject({spot_count:5,magnetic_class:'Beta',measurements:{
    flare_peak_flux:{value:1.5e-5,unit:'W/m2'},maximum_magnetic_field:{value:2100,unit:'G'}}});
  expect(String(fetch.mock.calls[0][0])).toContain('MaxMagFieldStrength');
  expect(events[0].reference_urls).toEqual(['http://solarmonitor.org/example', 'https://example.org/context']);
  expect(events[0].references).toEqual([
    { name: 'FRM_URL', type: 'unknown', url: 'http://solarmonitor.org/example' },
    { name: 'SDO Movie', type: 'movie', url: 'https://example.org/context' },
  ]);
  expect(createSolarEventImageSelection(events[0], 0, 1)).toMatchObject({
    eventStartUtc: '2026-09-27T01:00:00Z', detectionMethod: 'reporting method',
    relationship: 'contextual_co_occurrence_only', scientificAdmission: false,
  });
  expect(String(fetch.mock.calls[0][0])).toContain('event_coordsys');
  expect(String(fetch.mock.calls[0][0])).toContain('hgc_x');
  expect(events[1].u).toBeUndefined();
  expect(events[1].v).toBeUndefined();
  expect(events[1].start).toBe('2026-09-27T01:30:00');
  expect(createSolarEventImageSelection(events[1], 0, 1)).toBeNull();
  expect(String(fetch.mock.calls[0][0])).toMatch(/^https:\/\/www\.lmsal\.com\/hek\/her\?/);
});

it('keeps blank source coordinates missing and parses a declared HPC boundary', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ result: [
    { kb_archivid: 'ivo://test/missing-position', event_type: 'FL',
      event_starttime: '2026-09-27T01:00:00', event_coordsys: 'UTC-HPC-TOPO',
      hpc_x: '', hpc_y: '  ', hgc_x: '', hgc_y: '\t' },
    { kb_archivid: 'ivo://test/bounded', event_type: 'AR',
      event_starttime: '2026-09-27T02:00:00', event_coordsys: 'UTC-HPC-TOPO',
      hpc_x: 100, hpc_y: 200,
      HPC_BOUNDCC: 'POLYGON ((0 0, 960 0, 0 960, 0 0))' },
  ], overmax: false }))));
  const events = await fetchHekEventsForWindow(window);
  expect(events[0]).toMatchObject({ ivorn: 'ivo://test/missing-position' });
  for (const field of ['hpc_x', 'hpc_y', 'hgc_x', 'hgc_y', 'u', 'v'] as const) {
    expect(events[0][field]).toBeUndefined();
  }
  expect(events[1].polygon_hpc).toEqual([
    { x: 0, y: 0 }, { x: 960, y: 0 }, { x: 0, y: 960 }, { x: 0, y: 0 },
  ]);
  expect(events[1].polygon_uv).toEqual([
    { u: 0, v: 0 }, { u: 0.8, v: 0 }, { u: 0, v: 0.8 }, { u: 0, v: 0 },
  ]);
});

it('retains legacy column-table support and rejects an unannounced result-limit overflow', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ result: {
    columns: ['kb_archivid', 'event_type', 'event_starttime', 'event_endtime'],
    rows: [
      ['ivo://test/1', 'FL', '2026-09-27T01:00:00', '2026-09-27T01:05:00'],
      ['ivo://test/2', 'FL', '2026-09-27T02:00:00', '2026-09-27T02:05:00'],
      ['ivo://test/3', 'FL', '2026-09-27T03:00:00', '2026-09-27T03:05:00'],
    ],
  } }))));
  await expect(fetchHekEventsForWindow(window)).rejects.toThrow('HEK_RESULTS_TRUNCATED');
  expect((await fetchHekEventsForWindow({ ...window, resultLimit: 3 }))
    .map(event => event.ivorn)).toEqual(['ivo://test/1', 'ivo://test/2', 'ivo://test/3']);
});

it('rejects a paginated HER response instead of presenting its first page as a complete census', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    result: [{ kb_archivid: 'ivo://test/first', event_type: 'FL' }], overmax: true,
  }))));
  await expect(fetchHekEventsForWindow(window)).rejects.toThrow('HEK_RESULTS_TRUNCATED');
});

it('receipts hash the exact decoded HER response body and retain the raw source record', async () => {
  const body = '{"result":[{"kb_archivid":"ivo://test/one","event_type":"FL","event_starttime":"2026-09-27T01:00:00Z"}],"overmax":false}  \n';
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
  const receipt = await fetchHekEventsWithReceiptForWindow(window);
  expect(receipt.response_json_sha256).toBe(createHash('sha256').update(body).digest('hex'));
  expect(receipt.source_records?.[0]).toMatchObject({ ivorn: 'ivo://test/one',
    raw: { event_type: 'FL' } });
});

it('bounds untrusted catalog references and excludes unsafe or ambiguous links', () => {
  const links = Array.from({ length: 12 }, (_, index) => `https://example.org/${index}`);
  expect(solarHekReferenceUrls(['N/A', 'ftp://example.org/file', 'https://user:pass@example.org/x',
    'https://example.org/line\nbreak', ...links])).toEqual(links.slice(0, 8));
  expect(solarHekReferences([{ ref_name: 'SDO Movie', ref_type: 'movie', ref_url: links[0] },
    { ref_name: 'Duplicate', ref_type: 'image', ref_url: links[0] },
    { ref_name: 'Bad\nname', ref_type: 'movie', ref_url: links[1] }])).toEqual([
    { name: 'SDO Movie', type: 'movie', url: links[0] },
    { name: null, type: 'movie', url: links[1] },
  ]);
});
