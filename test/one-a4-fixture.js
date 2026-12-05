import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

// Fictional six-panel sheet in the same DXF record order as a ONE A4 template.
export function syntheticSheet() {
  const size = { width: 45, height: 80 };
  const slots = Array.from({ length: 6 }, (_, i) => ({
    x: 20 + i % 3 * 55, y: 23 + Math.floor(i / 3) * 95, ...size,
    outline: [['M', 0, 78], ['L', 0, 2], ['L', 45, 2], ['L', 45, 78], ['Z']],
    holes: Array.from({ length: 5 }, (_, j) => [['M', 5 + 7 * j, 20], ['L', 6 + 7 * j, 21], ['L', 6 + 7 * j, 22], ['Z']])
  }));
  let handle = 80;
  const id = () => (++handle).toString(16).toUpperCase();
  const rectangle = (x, y, w, h) => [
    0, 'LWPOLYLINE', 5, id(), 330, '70', 8, '0', 90, 4, 70, 1,
    10, x, 20, y, 42, 0, 10, x + w, 20, y, 10, x + w, 20, y - h, 10, x, 20, y - h
  ];
  // DXF origin is displaced from the A4 border and its Y axis points upwards.
  const x0 = -23.5, y0 = 310.125;
  const groups = slots.slice().reverse().flatMap(({ x, y, width, height }) => [
    ...Array.from({ length: 5 }, (_, j) => [
      0, 'ELLIPSE', 5, id(), 330, '70', 8, '0', 10, x0 + x + 5 + 7 * j, 20, y0 - y - 21,
      11, 1.37, 21, .27, 40, .65, 41, 0, 42, 2 * Math.PI
    ]).flat(),
    ...rectangle(x0 + x, y0 - y, width, height)
  ]);
  const dxf = [0, 'SECTION', 2, 'HEADER', 9, '$ACADVER', 1, 'AC1015', 9, '$INSUNITS', 70, 4,
    9, '$HANDSEED', 5, 'FF', 0, 'ENDSEC',
    0, 'SECTION', 2, 'TABLES', 0, 'TABLE', 2, 'LAYER', 5, '2', 70, 1,
    0, 'LAYER', 5, '3', 2, '0', 70, 0, 62, 7, 6, 'Continuous', 0, 'ENDTAB', 0, 'ENDSEC',
    0, 'SECTION', 2, 'ENTITIES', ...groups, ...rectangle(x0, y0, 210, 297), 0, 'ENDSEC', 0, 'EOF', ''
  ].join('\n');
  const geometry = {
    name: 'fixture.dxf', sourceSha256: createHash('sha256').update(dxf).digest('hex'),
    paper: { width: 210, height: 297 }, slots
  };
  return `<!doctype html><script id="template-data" type="application/json">${JSON.stringify(geometry)}</script>
    <script id="dxf-source" type="application/octet-stream">${gzipSync(dxf).toString('base64')}</script>`;
}
