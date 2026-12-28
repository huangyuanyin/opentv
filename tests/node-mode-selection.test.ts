import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveNodeModeSwitchPatch } from '../web/src/components/canvas/nodeModeSelection.ts';
import { createGraphId } from '../shared/canvas-groups.ts';
import { createFrameContinuation } from '../web/src/components/canvas/frameContinuation.ts';
import type { AccountStatus, CanvasNodeData, ModelDescriptor, ProviderConfig } from '../shared/types.ts';

function makeModel(overrides: Partial<ModelDescriptor>): ModelDescriptor {
  return {
    id: 'model-id',
    name: overrides.displayName ?? 'Model',
    providerId: 'opendesign-account',
    providerKind: 'opendesign-account',
    modality: 'video',
    displayName: 'Model',
    categories: ['IMAGE-TO-VIDEO'],
    costTier: 'standard',
    available: true,
    ...overrides,
  };
}

const OD_SIGNED_IN: AccountStatus = {
  signedIn: true,
  mode: 'opendesign',
  connectorInstalled: true,
  checkedAt: '2026-12-16T00:00:00Z',
};

const OD_SIGNED_OUT: AccountStatus = {
  signedIn: false,
  mode: 'byok',
  connectorInstalled: false,
  checkedAt: '2026-12-16T00:00:00Z',
};

const OD_ONLY_PROVIDERS: ProviderConfig[] = [
  { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: true },
  { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: false },
];

const ATLAS_BYOK_PROVIDERS: ProviderConfig[] = [
  { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: false },
  { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: true },
];

describe('last-frame continuation', () => {
  const image = { id: 'frame', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', status: 'completed', label: 'Frame' } } as const;
  const source: CanvasNodeData = { label: 'Shot', nodeType: 'video', status: 'completed', aspectRatio: '16:9',
    durationSec: 6, prompt: 'Previous shot', model: 'previous', providerId: 'atlascloud' };
  const model = makeModel({ id: 'i2v', providerId: 'atlascloud', providerKind: 'atlascloud', supportedModes: ['image-to-video'] });

  it('continues the selected take even when the next run has different settings', () => {
    const asset = { kind: 'video' as const, id: 'v', name: 'v.mp4', relativePath: 'assets/videos/v.mp4', createdAt: new Date().toISOString() };
    const take = { id: 'take', modelId: model.id, providerId: model.providerId, prompt: 'Old prompt',
      aspectRatio: '9:16' as const, resolution: '720p', durationSec: 5, outputAssets: [asset], createdAt: asset.createdAt };
    const current: CanvasNodeData = { ...source, outputAssets: [asset], activeTakeIndex: 0, takeHistory: [take], resolution: '1080p' };
    const models = [{ ...model, id: 'previous' }, model];
    const next = (data: CanvasNodeData, catalog = models) => createFrameContinuation([image], image, data, 'Next', {}, {
      models: catalog, providers: ATLAS_BYOK_PROVIDERS, accountStatus: OD_SIGNED_OUT,
    }).node.data;
    for (const data of [next(current), next(current, [])]) {
      assert.equal(data.aspectRatio, '9:16');
      assert.equal(data.resolution, '720p');
      assert.equal(data.durationSec, 5);
      assert.equal(data.prompt, '');
    }
    assert.equal(next(current).model, model.id);
    assert.equal(next(current, []).model, undefined);
    assert.equal(next({ ...current, takeHistory: [{ ...take, durationSec: undefined }] }).durationSec, source.durationSec);
    assert.equal(next({ ...current, outputAssets: [{ ...asset, id: 'replacement' }] }).model, source.model);
  });

  it('wires an unconfigured idle shot when the catalog is empty or has no usable credentials', () => {
    for (const models of [[], [model], [{ ...model, available: false }]]) {
      const { node, edge } = createFrameContinuation([image], image, source, 'Next', {}, {
        models, providers: OD_ONLY_PROVIDERS, accountStatus: OD_SIGNED_OUT,
      });
      assert.deepEqual(node.data, { nodeType: 'video', status: 'idle', mode: 'image-to-video',
        label: 'Next', prompt: '', aspectRatio: '16:9', durationSec: 6, resolution: undefined });
      assert.ok(node.position.x > image.position.x);
      assert.deepEqual([edge.source, edge.sourceHandle, edge.target, edge.targetHandle],
        [image.id, 'out_image', node.id, 'first_frame']);
    }
  });

  it('creates the image, video and edge IDs without a secure-context UUID API', () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
    try {
      Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
      const frame = { ...image, id: createGraphId('node') };
      const { node, edge } = createFrameContinuation([frame], frame, source, 'Next', {}, {
        models: [], providers: [], accountStatus: null,
      });
      assert.match(edge.id, /^edge-.+/);
      assert.match(node.id, /^node-.+/);
      assert.notEqual(frame.id, node.id);
      assert.deepEqual([edge.source, edge.target], [frame.id, node.id]);
    } finally {
      Object.defineProperty(globalThis, 'crypto', previous);
    }
  });

  it('selects a usable image-to-video model when one is configured', () => {
    const { node, edge } = createFrameContinuation([image], image, source, 'Next', {}, {
      models: [model], providers: ATLAS_BYOK_PROVIDERS, accountStatus: OD_SIGNED_OUT,
    });
    assert.equal(node.data.model, model.id);
    assert.equal(node.data.providerId, model.providerId);
    assert.equal(node.data.status, 'idle');
    assert.equal(edge.target, node.id);
  });
});

describe('resolveNodeModeSwitchPatch', () => {
  it('auto-selects OpenDesign model & reconciles params when switching to first-last-frame or reference-to-video', () => {
    const models: ModelDescriptor[] = [
      makeModel({
        id: 'opendesign:happywan',
        displayName: 'HappyWan',
        categories: ['IMAGE-TO-VIDEO', 'TEXT-TO-VIDEO'],
        supportedModes: ['image-to-video', 'text-to-video'],
        capabilities: {
          aspectRatios: ['auto', '9:16', '16:9'],
          resolutions: ['720p', '1080p'],
          durations: [5, 10],
          defaultAspectRatio: '9:16',
          defaultResolution: '720p',
          defaultDuration: 5,
        },
      }),
      makeModel({
        id: 'opendesign:seedance-2.5',
        displayName: 'Seedance 2.5',
        categories: ['IMAGE-TO-VIDEO', 'FIRST-LAST-FRAME', 'REFERENCE-TO-VIDEO'],
        supportedModes: ['image-to-video', 'first-last-frame', 'reference-to-video'],
        supportsFirstLastFrame: true,
        supportsReferenceImages: true,
        capabilities: {
          aspectRatios: ['16:9', '9:16', '1:1'],
          resolutions: ['720p', '1080p'],
          durations: [4, 8],
          defaultAspectRatio: '16:9',
          defaultResolution: '1080p',
          defaultDuration: 4,
        },
      }),
    ];

    const initialData: CanvasNodeData = {
      label: 'Video',
      nodeType: 'video',
      status: 'idle',
      mode: 'image-to-video',
      model: 'opendesign:happywan',
      providerId: 'opendesign-account',
      aspectRatio: 'auto',
      resolution: '480p',
      durationSec: 5,
      generateAudio: true,
    };

    const flfPatch = resolveNodeModeSwitchPatch({
      nodeType: 'video',
      nodeData: initialData,
      modeId: 'first-last-frame',
      models,
      providers: OD_ONLY_PROVIDERS,
      accountStatus: OD_SIGNED_IN,
    });

    assert.equal(flfPatch.mode, 'first-last-frame');
    assert.equal(flfPatch.model, 'opendesign:seedance-2.5');
    assert.equal(flfPatch.providerId, 'opendesign-account');
    assert.equal(flfPatch.aspectRatio, '16:9');
    assert.equal(flfPatch.resolution, '1080p');
    assert.equal(flfPatch.durationSec, 4);

    const refPatch = resolveNodeModeSwitchPatch({
      nodeType: 'video',
      nodeData: initialData,
      modeId: 'reference-to-video',
      models,
      providers: OD_ONLY_PROVIDERS,
      accountStatus: OD_SIGNED_IN,
    });
    assert.equal(refPatch.mode, 'reference-to-video');
    assert.equal(refPatch.model, 'opendesign:seedance-2.5');
    assert.equal(refPatch.providerId, 'opendesign-account');
  });

  it('upgrades keyless AtlasCloud preset to available OpenDesign model for signed-in users', () => {
    const models: ModelDescriptor[] = [
      makeModel({
        id: 'alibaba/happywan/image-to-video',
        providerId: 'atlascloud',
        providerKind: 'atlascloud',
        categories: ['IMAGE-TO-VIDEO'],
        supportedModes: ['image-to-video'],
      }),
      makeModel({
        id: 'opendesign:happywan',
        providerId: 'opendesign-account',
        providerKind: 'opendesign-account',
        categories: ['IMAGE-TO-VIDEO'],
        supportedModes: ['image-to-video'],
        capabilities: {
          aspectRatios: ['auto', '9:16', '16:9'],
          resolutions: ['720p'],
          durations: [5],
          defaultDuration: 5,
        },
      }),
    ];

    const patch = resolveNodeModeSwitchPatch({
      nodeType: 'video',
      nodeData: {
        label: 'Video',
        nodeType: 'video',
        status: 'idle',
        mode: 'text-to-video',
        model: 'alibaba/happywan/image-to-video',
        providerId: 'atlascloud',
        aspectRatio: '9:16',
        resolution: '720p',
        durationSec: 5,
      },
      modeId: 'image-to-video',
      models,
      providers: OD_ONLY_PROVIDERS,
      accountStatus: OD_SIGNED_IN,
    });

    assert.equal(patch.mode, 'image-to-video');
    assert.equal(patch.model, 'opendesign:happywan');
    assert.equal(patch.providerId, 'opendesign-account');
    assert.equal(patch.generateAudio, undefined);
  });

  it('picks mode-compatible BYOK model and reconciles aspectRatio/resolution/audio capability', () => {
    const models: ModelDescriptor[] = [
      makeModel({
        id: 'minimax/h3-developer/text-to-video',
        providerId: 'atlascloud',
        providerKind: 'atlascloud',
        categories: ['TEXT-TO-VIDEO'],
        supportedModes: ['text-to-video'],
        capabilities: {
          aspectRatios: ['16:9', '9:16'],
          resolutions: ['720p'],
          durations: [6],
          defaultAspectRatio: '16:9',
          defaultResolution: '720p',
          defaultDuration: 6,
        },
      }),
      makeModel({
        id: 'sand-ai/magi-2/image-to-video',
        providerId: 'atlascloud',
        providerKind: 'atlascloud',
        categories: ['IMAGE-TO-VIDEO', 'FIRST-LAST-FRAME'],
        supportedModes: ['image-to-video', 'first-last-frame'],
        capabilities: {
          aspectRatios: ['auto', '16:9', '9:16'],
          resolutions: ['720p'],
          durations: [5],
        },
      }),
      makeModel({
        id: 'black-forest-labs/flux-3/first-last-frame-to-video',
        providerId: 'atlascloud',
        providerKind: 'atlascloud',
        categories: ['FIRST-LAST-FRAME'],
        supportedModes: ['first-last-frame'],
        capabilities: {
          aspectRatios: ['16:9', '9:16'],
          resolutions: ['720p'],
          durations: [5],
        },
      }),
      makeModel({
        id: 'atlascloud/image-upscaler',
        providerId: 'atlascloud',
        providerKind: 'atlascloud',
        modality: 'image',
        categories: ['IMAGE-UPSCALE'],
        supportedModes: ['upscale', 'image-to-image'],
      }),
    ];

    const t2vPatch = resolveNodeModeSwitchPatch({
      nodeType: 'video',
      nodeData: {
        label: 'Video',
        nodeType: 'video',
        status: 'idle',
        mode: 'image-to-video',
        model: 'sand-ai/magi-2/image-to-video',
        providerId: 'atlascloud',
        aspectRatio: 'auto',
        resolution: '1080p',
        durationSec: 5,
      },
      modeId: 'text-to-video',
      models,
      providers: ATLAS_BYOK_PROVIDERS,
      accountStatus: OD_SIGNED_OUT,
    });

    assert.equal(t2vPatch.mode, 'text-to-video');
    assert.equal(t2vPatch.model, 'minimax/h3-developer/text-to-video');
    assert.equal(t2vPatch.providerId, 'atlascloud');
    assert.equal(t2vPatch.aspectRatio, '16:9');
    assert.equal(t2vPatch.resolution, '720p');
    assert.equal(t2vPatch.durationSec, 6);

    const flfPatch = resolveNodeModeSwitchPatch({
      nodeType: 'video',
      nodeData: {
        label: 'Video',
        nodeType: 'video',
        status: 'idle',
        mode: 'text-to-video',
        model: 'sand-ai/magi-2/image-to-video',
        providerId: 'atlascloud',
        aspectRatio: '9:16',
        resolution: '480p',
        durationSec: 10,
      },
      modeId: 'first-last-frame',
      models,
      providers: ATLAS_BYOK_PROVIDERS,
      accountStatus: OD_SIGNED_OUT,
    });

    // Keeps compatible current model and still reconciles resolution, duration, and always-on audio
    assert.equal(flfPatch.model, undefined);
    assert.equal(flfPatch.mode, 'first-last-frame');
    assert.equal(flfPatch.resolution, '720p');
    assert.equal(flfPatch.durationSec, 5);
    assert.equal(flfPatch.generateAudio, true);

    const fluxFlfPatch = resolveNodeModeSwitchPatch({
      nodeType: 'video',
      nodeData: {
        label: 'Video',
        nodeType: 'video',
        status: 'idle',
        mode: 'image-to-video',
        model: 'minimax/h3-developer/text-to-video',
        providerId: 'atlascloud',
        generateAudio: true,
      },
      modeId: 'first-last-frame',
      models: models.filter((m) => m.id !== 'sand-ai/magi-2/image-to-video'),
      providers: ATLAS_BYOK_PROVIDERS,
      accountStatus: OD_SIGNED_OUT,
    });
    assert.equal(fluxFlfPatch.model, 'black-forest-labs/flux-3/first-last-frame-to-video');
    assert.equal(fluxFlfPatch.generateAudio, false);

    const upscalePatch = resolveNodeModeSwitchPatch({
      nodeType: 'image',
      nodeData: {
        label: 'Image',
        nodeType: 'image',
        status: 'idle',
        mode: 'text-to-image',
        aspectRatio: '16:9',
      },
      modeId: 'upscale',
      models,
      providers: ATLAS_BYOK_PROVIDERS,
      accountStatus: OD_SIGNED_OUT,
    });
    assert.equal(upscalePatch.mode, 'upscale');
    assert.equal(upscalePatch.model, 'atlascloud/image-upscaler');
    assert.equal(upscalePatch.providerId, 'atlascloud');
  });

  it('switches audio modes, resolves TTS voices, and clears voices on BGM/SFX', () => {
    const models: ModelDescriptor[] = [
      makeModel({
        id: 'google/gemini-2.5-flash-tts',
        providerId: 'atlascloud',
        providerKind: 'atlascloud',
        modality: 'audio',
        categories: ['TEXT-TO-SPEECH'],
        supportedModes: ['text-to-speech'],
        capabilities: { voices: ['Zephyr', 'Puck'], defaultVoice: 'Zephyr' },
      }),
      makeModel({
        id: 'minimax/music-3.0',
        providerId: 'atlascloud',
        providerKind: 'atlascloud',
        modality: 'audio',
        categories: ['TEXT-TO-MUSIC'],
        supportedModes: ['text-to-music'],
      }),
      makeModel({
        id: 'elevenlabs/sfx-v3/text-to-sound-effects',
        providerId: 'atlascloud',
        providerKind: 'atlascloud',
        modality: 'audio',
        categories: ['TEXT-TO-SFX'],
        supportedModes: ['text-to-sfx'],
      }),
    ];

    const musicPatch = resolveNodeModeSwitchPatch({
      nodeType: 'audio',
      nodeData: {
        label: 'Audio',
        nodeType: 'audio',
        status: 'idle',
        mode: 'text-to-speech',
        audioTrackKind: 'voiceover',
        model: 'google/gemini-2.5-flash-tts',
        providerId: 'atlascloud',
        voiceId: 'Zephyr',
        speakerVoice: 'Zephyr',
      },
      modeId: 'text-to-music',
      models,
      providers: ATLAS_BYOK_PROVIDERS,
      accountStatus: OD_SIGNED_OUT,
    });

    assert.equal(musicPatch.mode, 'text-to-music');
    assert.equal(musicPatch.audioTrackKind, 'bgm');
    assert.equal(musicPatch.model, 'minimax/music-3.0');
    assert.equal(musicPatch.providerId, 'atlascloud');
    assert.equal(musicPatch.voiceId, undefined);
    assert.equal(musicPatch.speakerVoice, undefined);

    const ttsPatch = resolveNodeModeSwitchPatch({
      nodeType: 'audio',
      nodeData: {
        label: 'Audio',
        nodeType: 'audio',
        status: 'idle',
        mode: 'text-to-music',
        audioTrackKind: 'bgm',
        model: 'minimax/music-3.0',
        providerId: 'atlascloud',
      },
      modeId: 'text-to-speech',
      models,
      providers: ATLAS_BYOK_PROVIDERS,
      accountStatus: OD_SIGNED_OUT,
    });

    assert.equal(ttsPatch.mode, 'text-to-speech');
    assert.equal(ttsPatch.audioTrackKind, 'voiceover');
    assert.equal(ttsPatch.model, 'google/gemini-2.5-flash-tts');
    assert.equal(ttsPatch.voiceId, 'Zephyr');
    assert.equal(ttsPatch.speakerVoice, 'Zephyr');
  });
});
