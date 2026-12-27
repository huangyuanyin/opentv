import type { CanvasGroup, CanvasNode } from './types.ts';

export const sheetRatios = ['16:9', '9:16', '21:9', '4:3', '3:4', '1:1'] as const;
export type SheetRatio = typeof sheetRatios[number];
export interface StoryboardSheet {
  columns: number;
  rows: number;
  aspectRatio: SheetRatio;
  showNumbers: boolean;
}

export function initialGrid(count: number) {
  const columns = Math.max(1, Math.ceil(Math.sqrt(count)));
  return { columns, rows: Math.ceil(count / columns) };
}

type Grid = Omit<StoryboardSheet, 'showNumbers'>;

export function sheetDimensions({ columns, rows, aspectRatio }: Grid, longEdge: 2048 | 4096) {
  const [w, h] = aspectRatio.split(':').map(Number);
  const ratio = columns * w / (rows * h);
  return ratio >= 1
    ? { width: longEdge, height: Math.max(1, Math.round(longEdge / ratio)) }
    : { width: Math.max(1, Math.round(longEdge * ratio)), height: longEdge };
}

type Member = Pick<CanvasNode, 'id' | 'position'>;

// Anchor each row to its first y. Pairwise tolerance is not transitive.
export function canvasOrder(nodes: Member[]) {
  const sorted = [...nodes].sort((a, b) => a.position.y - b.position.y);
  const ids: string[] = [];
  for (let i = 0; i < sorted.length;) {
    const top = sorted[i].position.y;
    let end = i + 1;
    while (end < sorted.length && sorted[end].position.y <= top + 20) end++;
    const row = sorted.slice(i, end).sort((a, b) =>
      a.position.x - b.position.x || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const n of row) ids.push(n.id);
    i = end;
  }
  return ids;
}

export function normalizeSheet(sheet: StoryboardSheet, count: number): StoryboardSheet {
  const valid = (n: number) => Number.isInteger(n) && n > 0 && n <= Math.max(100, count);
  const columns = valid(sheet.columns) ? sheet.columns : initialGrid(count).columns;
  const rows = Math.max(Math.ceil(count / columns), valid(sheet.rows) ? sheet.rows : 1);
  return { columns, rows, aspectRatio: sheetRatios.includes(sheet.aspectRatio) ? sheet.aspectRatio : '16:9',
    showNumbers: sheet.showNumbers === true };
}

export function tileSize({ aspectRatio }: StoryboardSheet) {
  const [w, h] = aspectRatio.split(':').map(Number);
  const scale = 360 / Math.max(w, h);
  return { width: Math.round(w * scale), height: Math.round(h * scale) };
}

// The group membership list is also its reading order. There is no second
// list of IDs to keep in sync through paste, deletion and undo.
export function placeSheet(nodes: CanvasNode[], group: CanvasGroup, origin?: { x: number; y: number }) {
  const grid = group.storyboardSheet!;
  const { width, height } = tileSize(grid);
  const order = new Map(group.nodeIds.map((id, i) => [id, i]));
  const start = origin ?? nodes.reduce((at, n) => order.has(n.id)
    ? { x: Math.min(at.x, n.position.x), y: Math.min(at.y, n.position.y) } : at, { x: Infinity, y: Infinity });
  return nodes.map(n => {
    const i = order.get(n.id);
    if (i === undefined) return n;
    const x = start.x + i % grid.columns * width;
    const y = start.y + Math.floor(i / grid.columns) * height;
    return n.position.x === x && n.position.y === y ? n : { ...n, position: { x, y } };
  });
}

// Only reflow the grids touched by a member drag. A drag of an entire
// group already translated every card and must keep its own origin.
export function settleSheets(before: CanvasGroup[], groups: CanvasGroup[], original: CanvasNode[],
  nodes: CanvasNode[], moved: CanvasNode[]) {
  const positions = new Map(original.map(n => [n.id, n.position]));
  const moving = new Set(moved.map(n => n.id));
  let placed = nodes;
  const updated = groups.map(group => {
    if (!group.storyboardSheet) return group;
    const old = before.find(g => g.id === group.id);
    if (!old || old.nodeIds.every(id => moving.has(id))) return group;
    const origin = positions.get(old.nodeIds[0]);
    if (!origin || ![...old.nodeIds, ...group.nodeIds].some(id => moving.has(id))) return group;
    const sheet = normalizeSheet(group.storyboardSheet, group.nodeIds.length);
    const nodeIds = [...group.nodeIds];
    const from = nodeIds.indexOf(moved[0].id);
    if (moved.length === 1 && from >= 0 && old.nodeIds.includes(moved[0].id)) {
      const { width, height } = tileSize(sheet);
      const x = Math.round((moved[0].position.x - origin.x) / width);
      const y = Math.round((moved[0].position.y - origin.y) / height);
      const at = Math.min(nodeIds.length - 1, Math.max(0, y * sheet.columns + x));
      nodeIds.splice(at, 0, ...nodeIds.splice(from, 1));
    }
    const next = { ...group, nodeIds, storyboardSheet: sheet };
    placed = placeSheet(placed, next, origin);
    return next;
  });
  return { nodes: placed, groups: updated };
}
