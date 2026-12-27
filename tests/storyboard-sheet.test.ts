import assert from 'node:assert/strict';
import test from 'node:test';
import { canvasOrder, initialGrid, placeSheet, settleSheets, sheetDimensions, sheetRatios, tileSize } from '../shared/storyboard-sheet.ts';
import { groupFrames, resizeSheet } from '../shared/group-layout.ts';
import { occupied } from '../shared/group-placement.ts';
import { normalizeGroups, remapGroups } from '../shared/canvas-groups.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';
import type { CanvasDocument, CanvasNode } from '../shared/types.ts';

test('auto grid follows the canvas from left to right, top to bottom', () => {
  const nodes = [0, 1, 2].map(i => ({ id: String(i), position: { x: 3 - i, y: i * 15 } }));
  assert.deepEqual(canvasOrder(nodes.reverse()), ['1', '0', '2']);
  assert.deepEqual(initialGrid(9), { columns: 3, rows: 3 });
  assert.deepEqual(initialGrid(6), { columns: 3, rows: 2 });
  assert.deepEqual(initialGrid(10), { columns: 4, rows: 3 });
});

test('stitch always fits a single 2K or 4K image, including custom portrait grids', () => {
  for (const aspectRatio of sheetRatios) {
    for (const edge of [2048, 4096] as const) {
      const { width, height } = sheetDimensions({ columns: 2, rows: 5, aspectRatio }, edge);
      const [w, h] = aspectRatio.split(':').map(Number);
      assert.equal(Math.max(width, height), edge);
      assert.ok(Math.abs(width - height * 2 * w / (5 * h)) <= 1);
    }
  }
  assert.deepEqual(sheetDimensions({ columns: 3, rows: 3, aspectRatio: '16:9' }, 4096),
    { width: 4096, height: 2304 });
});

const images: CanvasNode[] = Array.from({ length: 6 }, (_, i) => ({
  id: String(i), type: 'image', data: { label: String(i), nodeType: 'image', status: 'completed' },
  position: { x: i * 500, y: 0 },
}));
const grid = { ...initialGrid(6), showNumbers: false, aspectRatio: '16:9' as const };
const group = { id: 'board', name: 'Board', color: '#112233', nodeIds: images.map(n => n.id), storyboardSheet: grid };

test('drag updates the reading order and clipboard remaps it without changing the grid', () => {
  const original = placeSheet(images, group);
  const moved = { ...original[0], position: original[2].position };
  const next = settleSheets([group], [group], original, [moved, ...original.slice(1)], [moved]);
  assert.deepEqual(next.groups[0].nodeIds, ['1', '2', '0', '3', '4', '5']);
  assert.deepEqual(next.nodes[1].position, original[0].position);
  const [copy] = remapGroups(next.groups, new Map(images.map(n => [n.id, 'copy' + n.id])));
  assert.deepEqual(copy.nodeIds, next.groups[0].nodeIds.map(id => 'copy' + id));
  assert.deepEqual(copy.storyboardSheet, grid);
});

test('shrinking a grid releases the overflow to the right and preserves all originals', () => {
  const { nodes, group: reduced } = resizeSheet(images, group, { ...grid, columns: 2 });
  assert.deepEqual(reduced.nodeIds, ['0', '1', '2', '3']);
  assert.equal(nodes.length, 6);
  assert.ok(nodes[4].position.x >= 2 * tileSize(grid).width);
  assert.ok(nodes[5].position.y > nodes[4].position.y);
  assert.ok(nodes.every((n, i) => n.data === images[i].data && n.type === 'image'));
});

test('only images are included when restoring a storyboard', () => {
  const [restored] = normalizeGroups([group], [...images.slice(0, 5), { id: '5', type: 'video' }]);
  assert.deepEqual(restored.nodeIds, group.nodeIds.slice(0, 5));
});

test('released cards avoid neighbouring cards and group bounds', () => {
  const placed = placeSheet(images, group);
  const neighbor = { ...images[0], id: 'nearby', position: { x: 800, y: 0 } };
  const beside = { ...images[0], id: 'beside', position: { x: 1380, y: 0 } };
  const frame = { id: 'next', name: 'Next', color: group.color, nodeIds: [beside.id] };
  const { nodes } = resizeSheet([...placed, neighbor, beside], group, { ...grid, columns: 2 }, [group, frame]);
  assert.deepEqual(nodes[6], neighbor);
  assert.deepEqual(nodes[7], beside);
  const obstacles = occupied(groupFrames([frame], nodes, {}), [neighbor], {});
  for (const card of occupied([], nodes.slice(4, 6), {})) {
    assert.ok(obstacles.every(r => card.x >= r.x + r.width || card.x + card.width <= r.x ||
      card.y >= r.y + r.height || card.y + card.height <= r.y));
    obstacles.push(card);
  }
});

function board(order: string): CanvasDocument {
  const frame = { ...group, nodeIds: [...order], storyboardSheet: { ...grid, columns: 2 } };
  return {
    id: 'a', projectId: 'p', name: 'Opening', revision: 'one', createdAt: '', updatedAt: '',
    nodes: placeSheet(images.slice(0, 4), frame), groups: [frame], edges: [],
  };
}

function checkBoard(doc: CanvasDocument, order: string[], rows = 2) {
  const frame = doc.groups![0];
  assert.deepEqual(frame.nodeIds, order);
  assert.equal(frame.storyboardSheet?.rows, rows);
  assert.deepEqual(doc.nodes, placeSheet(doc.nodes, frame, { x: 0, y: 0 }));
}

for (const action of ['delete', 'duplicate', 'setNodes']) {
  test('member edit, undo and redo preserve the storyboard grid: ' + action, async t => {
    const { useAppStore, api, canvasSaves } = await loadCanvasStore(t);
    const base = board('0123');
    api.saveCanvas = async (_: string, doc: CanvasDocument) => doc;
    useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base } });
    const state = useAppStore.getState();
    const order = [...'0123'];
    if (action === 'duplicate') order.push(state.duplicateNode('1').id);
    else if (action === 'delete') {
      state.deleteNode('1');
      order.splice(1, 1);
    } else {
      state.setNodes(base.nodes.slice(2), true, true);
      order.splice(0, 2);
    }
    checkBoard(state.getActiveCanvas(), order, action === 'duplicate' ? 3 : 2);
    state.undo();
    checkBoard(state.getActiveCanvas(), [...'0123']);
    state.redo();
    checkBoard(state.getActiveCanvas(), order, action === 'duplicate' ? 3 : 2);
    assert.ok(await canvasSaves.flushAll());
  });
}

test('undo reverts only the local row, retaining a later remote reorder', async t => {
  const { server } = await loadCanvasStore(t);
  const { groupHistory, restoreGroupEdit } = await server.ssrLoadModule('/src/store/canvasHistory.ts');
  const snapshot = groupHistory(board('0123'), board('1023'));
  checkBoard(restoreGroupEdit(board('1032'), snapshot), [...'0132']);
  checkBoard(restoreGroupEdit(board('2013'), snapshot), [...'2013']);
});
