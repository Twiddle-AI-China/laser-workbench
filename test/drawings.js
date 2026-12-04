export function dxf(groups, unit = 4) {
  return [0, 'SECTION', 2, 'HEADER', 9, '$INSUNITS', 70, unit, 0, 'ENDSEC',
    0, 'SECTION', 2, 'ENTITIES', ...groups, 0, 'ENDSEC', 0, 'EOF'].join('\n') + '\n';
}

export const polygon = (layer, points) => [0, 'LWPOLYLINE', 8, layer, 90, points.length, 70, 1,
  ...points.flatMap(([x, y]) => [10, x, 20, y])];

export const twoLayers = dxf([
  ...polygon('Outline', [[0, 0], [20, 0], [20, 10], [0, 10]]),
  0, 'LINE', 8, 'Score', 10, 2, 20, 2, 11, 9, 21, 6
]);
