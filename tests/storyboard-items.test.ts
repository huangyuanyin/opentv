import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AssetItem, CanvasNode, StoryEntity } from '../shared/types.ts';
import {
  buildMediaBrowserItems,
  filterAndSortMediaItems,
  formatAudioClock,
  formatVideoDuration,
} from '../web/src/components/storyboard/storyboardItems.ts';

function makeNode(
  id: string,
  type: CanvasNode['type'],
  data: Partial<CanvasNode['data']> = {},
): CanvasNode {
  return {
    id,
    type,
    position: { x: 0, y: 0 },
    data: {
      label: id,
      nodeType: type,
      status: 'completed',
      ...data,
    },
  };
}

function makeAsset(
  relativePath: string,
  kind: AssetItem['kind'],
  extra: Partial<AssetItem> = {},
): AssetItem {
  return {
    id: relativePath,
    projectId: 'proj-1',
    projectName: 'Demo',
    relativePath,
    kind,
    name: relativePath.split('/').pop() || relativePath,
    source: 'generated',
    createdAt: '2026-12-01T10:00:00.000Z',
    ...extra,
  };
}

describe('storyboardItems media browser helpers', () => {
  it('deduplicates node-owned outputs against project assets and maps editor outputs to final video', () => {
    const nodes: CanvasNode[] = [
      makeNode('aud-1', 'audio', {
        label: '音频节点 5',
        mode: 'text-to-speech',
        audioTrackKind: 'voiceover',
        durationSec: 22,
        outputAssets: [
          makeAsset('assets/audio/voice-5.mp3', 'audio', {
            durationSec: 22,
            createdAt: '2026-12-02T10:00:00.000Z',
          }),
        ],
      }),
      makeNode('img-1', 'image', {
        label: '赵莫离-配角',
        prompt: 'cyberpunk portrait',
        outputAssets: [makeAsset('assets/images/zhao.png', 'image')],
      }),
      makeNode('vid-1', 'video', {
        label: '视频节点 2',
        durationSec: 15,
        outputAssets: [
          makeAsset('assets/videos/shot-2.mp4', 'video', {
            width: 1280,
            height: 720,
            durationSec: 15,
          }),
        ],
      }),
      makeNode('ed-1', 'editor', {
        label: '成片剪辑',
        outputAssets: [
          makeAsset('assets/videos/final.mp4', 'video', {
            durationSec: 45,
          }),
        ],
      }),
      makeNode('txt-1', 'text', { label: '剧本节点' }),
    ];

    const entities: StoryEntity[] = [
      {
        id: 'ent-1',
        name: '赵莫离',
        kind: 'character',
        description: '主角',
        visualPrompt: 'black coat',
        refNodeId: 'img-1',
      },
      {
        id: 'ent-2',
        name: '封印大厅',
        kind: 'scene',
        description: '场景',
        visualPrompt: 'hall',
        refAssetPath: 'assets/images/hall.png',
      },
    ];

    const assets: AssetItem[] = [
      makeAsset('assets/audio/voice-5.mp3', 'audio', { durationSec: 22 }),
      makeAsset('assets/images/zhao.png', 'image'),
      makeAsset('assets/images/hall.png', 'image'),
      makeAsset('assets/images/hall.png', 'image'),
      makeAsset('assets/images/prop.png', 'image', { category: 'item' }),
      makeAsset('assets/videos/shot-2.mp4', 'video'),
      makeAsset('assets/videos/extra.mp4', 'video', {
        category: 'final',
        durationSec: 30,
        createdAt: '2026-12-03T10:00:00.000Z',
      }),
      makeAsset('assets/scripts/story.txt', 'script'),
    ];

    const items = buildMediaBrowserItems({ nodes, assets, entities });

    assert.equal(items.length, 7);
    assert.deepEqual(
      items.map((i) => i.id),
      [
        'node:aud-1',
        'node:img-1',
        'node:vid-1',
        'node:ed-1',
        'asset:assets/images/hall.png',
        'asset:assets/images/prop.png',
        'asset:assets/videos/extra.mp4',
      ],
    );

    const imgNodeItem = items.find((i) => i.id === 'node:img-1');
    assert.equal(imgNodeItem?.imageCategory, 'character');
    assert.equal(imgNodeItem?.source, 'node');

    const hallItem = items.find((i) => i.id === 'asset:assets/images/hall.png');
    assert.equal(hallItem?.imageCategory, 'scene');
    assert.equal(hallItem?.source, 'asset');

    const propItem = items.find((i) => i.id === 'asset:assets/images/prop.png');
    assert.equal(propItem?.imageCategory, 'item');

    const editorItem = items.find((i) => i.id === 'node:ed-1');
    assert.equal(editorItem?.kind, 'video');
    assert.equal(editorItem?.videoCategory, 'final');

    const vidNodeItem = items.find((i) => i.id === 'node:vid-1');
    assert.equal(vidNodeItem?.videoCategory, 'clip');
    assert.equal(vidNodeItem?.width, 1280);
  });

  it('filters by category and query, and sorts by order, newest, or name', () => {
    const items = buildMediaBrowserItems({
      nodes: [
        makeNode('img-a', 'image', {
          label: 'B 场景',
          prompt: 'neon street',
          outputAssets: [
            makeAsset('assets/images/b.png', 'image', {
              category: 'scene',
              createdAt: '2026-12-01T10:00:00.000Z',
            }),
          ],
        }),
        makeNode('img-b', 'image', {
          label: 'A 角色',
          prompt: 'hero',
          outputAssets: [
            makeAsset('assets/images/a.png', 'image', {
              category: 'character',
              createdAt: '2026-12-05T10:00:00.000Z',
            }),
          ],
        }),
        makeNode('vid-a', 'video', {
          label: '镜头 1',
          outputAssets: [makeAsset('assets/videos/clip1.mp4', 'video')],
        }),
        makeNode('ed-final', 'editor', {
          label: '最终成片',
          outputAssets: [makeAsset('assets/videos/final.mp4', 'video', { category: 'final' })],
        }),
      ],
      assets: [],
    });

    const filteredChar = filterAndSortMediaItems(items, {
      query: '',
      sortBy: 'order',
      imageFilter: 'character',
      videoFilter: 'final',
    });
    assert.equal(filteredChar.totalImages, 2);
    assert.equal(filteredChar.images.length, 1);
    assert.equal(filteredChar.images[0]?.id, 'node:img-b');
    assert.equal(filteredChar.totalVideos, 2);
    assert.equal(filteredChar.videos.length, 1);
    assert.equal(filteredChar.videos[0]?.id, 'node:ed-final');

    const byNewest = filterAndSortMediaItems(items, {
      query: '',
      sortBy: 'newest',
      imageFilter: 'all',
      videoFilter: 'all',
    });
    assert.deepEqual(
      byNewest.images.map((i) => i.id),
      ['node:img-b', 'node:img-a'],
    );

    const byName = filterAndSortMediaItems(items, {
      query: '',
      sortBy: 'name',
      imageFilter: 'all',
      videoFilter: 'all',
    });
    assert.deepEqual(
      byName.images.map((i) => i.title),
      ['A 角色', 'B 场景'],
    );

    const byPromptQuery = filterAndSortMediaItems(items, {
      query: 'neon',
      sortBy: 'order',
      imageFilter: 'all',
      videoFilter: 'all',
    });
    assert.deepEqual(
      byPromptQuery.images.map((i) => i.id),
      ['node:img-a'],
    );
    assert.equal(byPromptQuery.videos.length, 0);
  });

  it('formats audio clocks and video durations cleanly', () => {
    assert.equal(formatAudioClock(undefined), '--:--');
    assert.equal(formatAudioClock(-1), '--:--');
    assert.equal(formatAudioClock(22), '00:22');
    assert.equal(formatAudioClock(65), '01:05');

    assert.equal(formatVideoDuration(undefined, true), '');
    assert.equal(formatVideoDuration(0, true), '');
    assert.equal(formatVideoDuration(4, true), '4秒');
    assert.equal(formatVideoDuration(4, false), '4s');
    assert.equal(formatVideoDuration(75, true), '1:15');
  });

  it('switches to minutes only when tenths round up to 60 seconds', () => {
    assert.equal(formatVideoDuration(59.5, false), '59.5s');
    assert.equal(formatVideoDuration(59.94, false), '59.9s');
    assert.equal(formatVideoDuration(59.95, false), '1:00');
    assert.equal(formatVideoDuration(59.96), '1:00');
  });

  it('carries rounded video seconds into the next minute', () => {
    assert.equal(formatVideoDuration(119.4), '1:59');
    assert.equal(formatVideoDuration(119.49), '1:59');
    assert.equal(formatVideoDuration(119.6), '2:00');
    assert.equal(formatVideoDuration(179.99, false), '3:00');
  });
});
