import type { Context, Hono } from 'hono';
import type { ProjectStore } from './store.ts';
import { registerGridSplitRoutes } from './grid-split-route.ts';
import { registerFrameRoute } from './extract-frame.ts';

export function registerAssetTransforms(api: Hono, projectStore: ProjectStore, canReadProject: (c: Context, id: string) => boolean) {
  registerGridSplitRoutes(api, { projectStore, canReadProject });
  registerFrameRoute(api, projectStore, canReadProject);
}
