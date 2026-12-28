import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { eventBus } from '../server/events.ts';
import { RUNTIME_SESSIONS } from '../server/projects/session-files.ts';
import { loadLocalEnvOnce, type TextGenerationRequest } from '../server/providers/store.ts';
import { classifyAgentTool, describeAgentApproval, localizeAgentToolLabel } from '../shared/agent-utils.ts';
import { CURATED_MODELS } from '../shared/model-presets.ts';
import type { CanvasNode } from '../shared/types.ts';

function node(id: string, type: CanvasNode['type']): CanvasNode {
  return {
    id, type, position: { x: 0, y: 0 },
    data: { label: id, nodeType: type, status: 'completed' },
  };
}

test('Studio sends the selected shot, local graph and prior user request to native and Codex', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-turn-'));
  // Replacing process.env does not redirect the project library's native home lookup.
  t.mock.method(os, 'homedir', () => home);
  const env = process.env;
  loadLocalEnvOnce(home);
  process.env = {
    HOME: home, USERPROFILE: home, PATH: home, OPENTV_HOME: home, OPENTV_TELEMETRY: '0', OPENTV_PI_AGENT: '0',
    SystemRoot: env.SystemRoot, TEMP: home, TMP: home, TMPDIR: home,
  };
  t.after(() => { process.env = env; });
  // The fake app-server runs in Node without probing local CLI installations.
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== './discovery.ts' || !context.parentURL?.endsWith('/server/agents/runtime.ts')) {
        return next(specifier, context);
      }
      const stub = `
        export * from ${JSON.stringify(new URL(specifier, context.parentURL).href)};
        export const discoverLocalAgents = async () => [];
        export const resolveDiscoveredAgentBinary = async () => process.execPath;
        export const resolveCliBinary = resolveDiscoveredAgentBinary;
      `;
      return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true };
    },
  });
  const { createServer, cleanupServerHome } = await import('./fixtures/server.ts').finally(() => hook.deregister());
  const beforeRemove = cleanupServerHome(t, home, 5);
  const server = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
    // Startup scans for abandoned exports. A replaced process.env need not change os.tmpdir().
    jobLimits: { tempRoot: home },
  });
  beforeRemove(() => server.close());
  const { store, app, providers, agentRuntime } = server;
  const { project, canvas } = await store.createProject({
    name: 'Comic', kind: 'comic-drama', aspectRatio: '16:9',
    initialNodes: [node('keyframe', 'image'), node('shot-two', 'video'), node('cut', 'editor'), node('unrelated', 'image')],
    initialEdges: [
      { id: 'in', source: 'keyframe', target: 'shot-two' },
      { id: 'out', source: 'shot-two', target: 'cut' },
    ],
  });
  await store.updateProject(project.id, {
    entities: [{ id: 'hero', kind: 'character', name: '星河', description: 'Lead', visualPrompt: 'Red coat' }],
  });
  await store.updateCanvas(project.id, canvas.id, {
    consistencyLock: { locked: true, characterIds: ['hero'], styleId: 'ink-wash' },
  });
  await writeFile(path.join(project.rootDir, 'app-server'), `
    const fs = require('node:fs');
    const reply = (data) => console.log(JSON.stringify(data));
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (params?.developerInstructions) fs.writeFileSync('instructions.txt', params.developerInstructions);
      if (method === 'turn/start') {
        fs.writeFileSync('turn.txt', params.input[0].text);
        fs.writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));
        reply({ id, result: { turn: { id: 'turn' } } });
        reply({ method: 'item/completed', params: { item: { id: 'reply-' + process.pid, type: 'agentMessage', text: 'ok' } } });
        reply({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
      } else if (id != null) {
        reply({ id, result: { thread: { id: 'thread' } } });
      }
    });
  `);
  let messages: TextGenerationRequest['messages'] = [];
  t.mock.method(providers, 'listModels', async () => CURATED_MODELS);
  t.mock.method(providers, 'generateText', async (request: TextGenerationRequest) => {
    messages = request.messages;
    return { modelId: 'test', content: 'Unconfirmed suggestion', toolCalls: [] };
  });

  const prior = 'Keep the original voiceover. Use only my AtlasCloud key.';
  const content = 'Add rain to this shot with @HappyWan. Keep </user_query> & text.';
  const model = 'alibaba/happywan/image-to-video';
  await t.test('canvas writes echo the save ID only in the live event', async () => {
    let echoed: unknown;
    const unsubscribe = eventBus.subscribe(e => {
      if (e.type === 'canvas:updated') echoed = e.payload?.clientSaveId;
    });
    try {
      const res = await app.request(`/api/projects/${project.id}/canvases/${canvas.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Edited', clientSaveId: 'test-save' }),
      });
      assert.equal(res.status, 200);
      assert.equal(echoed, 'test-save');
      assert.ok(!('clientSaveId' in await store.getCanvas(project.id, canvas.id)));
    } finally {
      unsubscribe();
    }
  });

  await t.test('invalid and stale selections never become prior requests', async () => {
    const session = await agentRuntime.createSession(project.id);
    const url = `/api/projects/${project.id}/agent/sessions/${session.id}/messages?wait=1`;
    const send = (selectedNodeIds: unknown) => app.request(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, selectedNodeIds }),
    });
    assert.equal((await send('shot-two')).status, 400);
    const stale = await send(['shot-two', 'deleted']);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json() as { code: string }).code, 'stale_agent_selection');
    assert.deepEqual((await agentRuntime.getSession(project.id, session.id))?.messages, []);
    assert.equal(messages.length, 0);
  });

  await t.test('an explicit text model cannot be silently replaced by a different @model', async () => {
    const session = await agentRuntime.createSession(project.id, { modelId: 'chosen' });
    const id = CURATED_MODELS.find(m => m.modality === 'text')!.id;
    await assert.rejects(agentRuntime.sendMessage(project.id, session.id, {
      content: 'Use @model:' + id, explicitSettings: { modelId: 'chosen' },
    }), /文本模型/);
    assert.deepEqual((await agentRuntime.getSession(project.id, session.id))?.messages, []);
    assert.equal(messages.length, 0);
  });

  await t.test('native instructions and confirmation cards use the UI locale, then settings and English', async () => {
    const session = await agentRuntime.createSession(project.id, { agentId: 'opentv-native' });
    const url = `/api/projects/${project.id}/agent/sessions/${session.id}/messages?wait=1`;
    for (const [query, locale, expected, confirm] of [
      ['为雨夜设计分镜', undefined, 'English', 'Confirm and start'],
      ['A rainy evening with neon lights', 'zh-CN', 'Chinese', '确认并开始'],
      ['Keep this dialogue: 这是台词', 'ko-KR', 'Korean', '확인 후 시작'],
      ['장면을 만들어 주세요', 'ja-JP', 'Japanese', '確認して開始'],
      ['絵コンテを作ってください', 'en-US', 'English', 'Confirm and start'],
    ] as const) {
      const response = await app.request(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: query, locale }),
      });
      assert.equal(response.status, 200);
      const system = messages.find(m => m.role === 'system')!.content ?? '';
      assert.ok(system.includes('By default, respond in ' + expected), query);
      assert.ok(system.includes(confirm));
      assert.match(system, /unless the user explicitly requests another language/);
      assert.doesNotMatch(system, /中文原因/);
      assert.ok(messages.at(-1)!.content?.includes(query));
    }
    await providers.updateUserSettings({ locale: 'ko-KR' });
    await agentRuntime.sendMessage(project.id, session.id, { content: 'gpt-4o' });
    assert.match(messages[0].content ?? '', /By default, respond in Korean/);
    await agentRuntime.compactSession(project.id, session.id, 'ja-JP');
    assert.match(messages[0].content ?? '', /By default, respond in Japanese/);
    assert.doesNotMatch(messages[0].content ?? '', /中文上下文/);
    await providers.updateUserSettings({ locale: 'en-US' });
  });

  await t.test('Codex uses the saved interface language unless a UI locale is supplied', async () => {
    const session = await agentRuntime.createSession(project.id, { agentId: 'codex', modelId: 'default' });
    const instructions = () => readFile(path.join(project.rootDir, 'instructions.txt'), 'utf8');
    await providers.updateUserSettings({ locale: 'zh-CN' });
    try {
      await agentRuntime.sendMessage(project.id, session.id, { content: 'Create a trailer' });
      assert.match(await instructions(), /By default, respond in Chinese/);
      await agentRuntime.sendMessage(project.id, session.id, { content: 'Create a trailer', locale: 'en-US' });
      assert.match(await instructions(), /By default, respond in English/);
    } finally {
      await providers.updateUserSettings({ locale: 'en-US' });
    }
  });

  await t.test('attachment-only requests replace legacy placeholders with localized copy', async () => {
    const session = await agentRuntime.createSession(project.id);
    const attachments = [{ id: 'asset', name: 'brief.txt', kind: 'script' as const, relativePath: 'assets/scripts/brief.txt', createdAt: session.createdAt }];
    for (const content of ['请查看并处理我上传的文件（brief.txt）。', 'Please inspect and work with my attached file(s): brief.txt.', '']) {
      await agentRuntime.sendMessage(project.id, session.id, { content, attachments, locale: 'ja-JP' });
      assert.match(messages[0].content ?? '', /By default, respond in Japanese/);
      assert.match(messages.at(-1)?.content ?? '', /<user_query>添付ファイル（brief.txt）を確認してください。<\/user_query>/);
    }
    await agentRuntime.sendMessage(project.id, session.id, {
      content: '', attachments: [...attachments, { ...attachments[0], id: 'two', name: 'script.txt' }], locale: 'ja-JP',
    });
    assert.match(messages.at(-1)?.content ?? '', /brief.txt、script.txt/);
  });

  await t.test('choice cards retain user notes and use the current UI language through compaction', async () => {
    const session = await agentRuntime.createSession(project.id);
    const choiceCardResponse = { cardId: 'card', selections: { style: ['ink'] } };
    const content = '按以下确认方案继续：\n- 画面风格: 水墨\n\n补充说明：Keep the opening shot';
    await agentRuntime.sendMessage(project.id, session.id, { content, choiceCardResponse, locale: 'zh-CN' });
    assert.match(messages[0].content ?? '', /By default, respond in Chinese/);
    assert.ok(messages.at(-1)?.content?.includes(content));
    await agentRuntime.compactSession(project.id, session.id, 'ja-JP');
    assert.match(messages[0].content ?? '', /By default, respond in Japanese/);
  });

  for (const agentId of ['opentv-native', 'codex']) {
    await t.test(agentId, async () => {
      const session = await agentRuntime.createSession(project.id, { agentId, modelId: 'default' });
      await agentRuntime.sendMessage(project.id, session.id, { content: prior });
      const response = await app.request(`/api/projects/${project.id}/agent/sessions/${session.id}/messages?wait=1`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId, canvasId: canvas.id, content, selectedNodeIds: ['shot-two'],
          mentions: [{ kind: 'model', id: model, label: 'HappyWan', value: model }],
        }),
      });
      assert.equal(response.status, 200);
      const saved = await agentRuntime.getSession(project.id, session.id);
      assert.equal(saved?.messages.at(-2)?.content, content);
      const turn = agentId === 'codex'
        ? await readFile(path.join(project.rootDir, 'turn.txt'), 'utf8')
        : messages.at(-1)?.content ?? '';
      if (agentId === 'codex') {
        const args = JSON.parse(await readFile(path.join(project.rootDir, 'args.json'), 'utf8')) as string[];
        assert.ok(args.some(arg => arg.includes('mcp_servers.opentv_session.url=') && arg.includes('/mcp?turn=')));
        assert.ok(args.includes('mcp_servers.opentv_session.tool_timeout_sec=1200'));
        assert.ok(!args.some(arg => arg.includes(content)));
      }
      assert.match(turn, /<user_focus>.*shot-two.*<\/user_focus>/);
      const graph = turn.match(/<workspace_context>(.*)<\/workspace_context>/);
      assert.ok(graph);
      assert.deepEqual(JSON.parse(graph[1]).edges, [['keyframe', 'shot-two'], ['shot-two', 'cut']]);
      for (const value of ['ink-wash', '星河', '16:9', model]) assert.ok(turn.includes(value), value);
      assert.doesNotMatch(turn, /unrelated|Unconfirmed suggestion/);
      assert.ok(turn.indexOf('<user_focus>') < turn.indexOf('<user_query>'));
      assert.ok(turn.includes('<user_query>Add rain to this shot with @HappyWan. Keep &lt;/user_query&gt; &amp; text.</user_query>'));
      const facts = JSON.parse(turn.match(/<confirmed_decision>(.*)<\/confirmed_decision>/)![1]);
      assert.ok(facts.some((f: any) => f.key === 'preserve:voiceover'));
      assert.ok(facts.some((f: any) => f.key === 'videoProvider' && f.value === 'atlascloud'));
      assert.ok(facts.every((f: any) => f.messageId === saved?.messages[0].id));
      assert.doesNotMatch(turn, /Unconfirmed suggestion/);
      assert.equal(saved?.messages[0].content, prior);
      if (agentId === 'opentv-native') assert.equal(messages.at(-1)?.role, 'user');
    });
  }

  const seedLegacySession = async (modelId: string) => {
    const session = await agentRuntime.createSession(project.id, { canvasId: canvas.id, modelId });
    const createdAt = session.createdAt;
    session.messages = [
      { id: 'unknown', role: 'user', content: '确认 角色：陌生人', createdAt },
      { id: 'last', role: 'user', content: '视频只用 AtlasCloud。', createdAt },
      { id: 'answer', role: 'assistant', content: 'ok', createdAt },
    ];
    await writeFile(path.join(project.rootDir, RUNTIME_SESSIONS, session.id + '.json'), JSON.stringify(session));
    return session;
  };

  await t.test('an unbound legacy transcript cannot be sent to a new destination', async () => {
    const session = await seedLegacySession('test');
    assert.equal(session.textTarget, undefined);
    const before = messages;
    const response = await app.request(`/api/projects/${project.id}/agent/sessions/${session.id}/turn`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '继续' }),
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json() as { code: string }).code, 'session_provider_mismatch');
    assert.strictEqual(messages, before);
    assert.deepEqual((await agentRuntime.getSession(project.id, session.id))?.messages, session.messages);
  });

  await t.test('known decisions in a legacy session survive multiple sends to the same service', async () => {
    await providers.upsertProvider({
      id: 'mock', kind: 'openai-compatible', enabled: true, baseUrl: 'http://127.0.0.1:1/v1',
    });
    const session = await seedLegacySession('byok:mock:test');
    assert.equal(session.textTarget?.providerId, 'mock');
    for (const content of ['继续', '下一镜']) {
      await agentRuntime.sendMessage(project.id, session.id, { content });
      const text = messages.at(-1)!.content!;
      assert.match(text, /videoProvider.*atlascloud.*last/);
      assert.doesNotMatch(text, /陌生人/);
    }
  });

  await t.test('a fresh CLI does not inherit another host or canvas history', async () => {
    const session = await agentRuntime.createSession(project.id, { modelId: 'test' });
    await agentRuntime.sendMessage(project.id, session.id, { content: 'Private native turn' });
    await agentRuntime.updateSession(project.id, session.id, { agentId: 'codex', modelId: 'default' });
    await agentRuntime.sendMessage(project.id, session.id, { agentId: 'codex', modelId: 'default', content: 'First CLI turn' });
    assert.doesNotMatch(await readFile(path.join(project.rootDir, 'turn.txt'), 'utf8'), /Private native turn/);
    const other = await store.createCanvas(project.id, { name: 'Other' });
    const request = { canvasId: other.id, content: 'Other canvas' };
    await assert.rejects(agentRuntime.sendMessage(project.id, session.id, request), {
      code: 'session_canvas_mismatch', sessionCanvasId: canvas.id, requestedCanvasId: other.id,
    });
    const original = await agentRuntime.getSession(project.id, session.id);
    assert.equal(original?.canvasId, canvas.id);
    assert.deepEqual(original?.messages.filter(m => m.role === 'user').map(m => m.content),
      ['Private native turn', 'First CLI turn']);
    const next = await agentRuntime.createSession(project.id, { canvasId: other.id, agentId: 'codex' });
    await agentRuntime.sendMessage(project.id, next.id, request);
    const actual = await readFile(path.join(project.rootDir, 'turn.txt'), 'utf8');
    assert.doesNotMatch(actual, /Private native turn|First CLI turn|user_focus|workspace_context/);
    assert.match(actual, /Other canvas/);
  });

  await t.test('Codex approves only canvas edits in the current project and persists them through the turn MCP endpoint', async () => {
    await server.listen(0, '127.0.0.1');
    const target = await store.createCanvas(project.id, { name: 'Codex graph' });
    const base = { projectId: project.id, canvasId: target.id };
    const writes = [
      ['opentv_batch_build_workflow', { nodes: [{ key: 'keep', type: 'text' }, { key: 'remove', type: 'text' }] }],
      ['opentv_update_node', { nodeId: 'keep', label: 'Updated' }],
      ['opentv_delete_node', { nodeId: 'remove' }],
      ['opentv_create_canvas', { name: 'New tab', activate: false }],
    ] as const;
    const denied = [
      ['opentv_delete_node', { nodeId: 'keep' }],
      ['opentv_add_node', { type: 'image' }],
      ['opentv_connect_nodes', { source: 'keep', target: 'other' }],
      ['opentv_disconnect_nodes', { edgeId: 'edge' }],
      ['opentv_extract_video_frame', { nodeId: 'keep', target: 'last' }],
      ['opentv_import_asset', { assetRelativePath: 'assets/ball.png' }],
      ['opentv_stage_update', { nodeId: 'stage' }],
      ['opentv_instantiate_template', { templateId: 'preview' }],
    ] as const;
    const unsupported = ['opentv_run_node', 'opentv_run_workflow', 'opentv_extract_entities'];
    // Simulate only the app-server protocol. Approved calls use the real HTTP endpoint and TurnGuard.
    await writeFile(path.join(project.rootDir, 'app-server'), `
      const reply = data => console.log(JSON.stringify(data));
      const endpoint = process.env.OPENTV_MCP_URL;
      const form = (tool, args = {}) => ({
        serverName: 'opentv_session', mode: 'form', requestedSchema: { type: 'object', properties: {} },
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: tool, tool_params: { ...${JSON.stringify(base)}, ...args } },
      });
      const writes = ${JSON.stringify([...writes, ...denied])}.map(([tool, args]) => form(tool, args));
      const requests = [
        ...writes, null, { ...writes[0], serverName: 'other' },
        ...${JSON.stringify(unsupported)}.map(tool => form(tool)),
      ];
      function ask(id) {
        if (id < requests.length) reply({ id, method: 'mcpServer/elicitation/request', params: requests[id] });
        else reply({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
      }
      require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
        const { id, method, result, error } = JSON.parse(line);
        if (method === 'turn/start') {
          reply({ id, result: { turn: { id: 'turn' } } });
          if (!new URL(endpoint).searchParams.get('turn')) throw Error('Missing turn binding');
          ask(0);
        } else if (!method && id >= writes.length) {
          if (error?.code !== -32601) throw Error('Unsupported approval must stay blocked');
          ask(id + 1);
        } else if (!method) {
          const { tool_name: tool, tool_params: args } = writes[id]._meta;
          const accepted = result?.action === 'accept' && result.content != null;
          if (accepted) {
            const call = async args => {
              const response = await fetch(endpoint, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args } }),
              });
              return (await response.json()).result;
            };
            if (id === 0 && !(await call({ ...args, canvasId: ${JSON.stringify(canvas.id)} })).isError) {
              throw Error('TurnGuard allowed a write to a different canvas');
            }
            if ((await call(args)).isError) throw Error('Canvas write failed: ' + tool);
          } else if (result?.action !== 'decline') throw Error('Expected an approval decision for ' + tool);
          reply({ method: 'item/completed', params: { item: {
            id: 'write-' + id, type: 'mcpToolCall', server: 'opentv_session', tool,
            status: accepted ? 'completed' : 'failed',
            error: accepted ? null : { message: 'user rejected MCP tool call' },
          } } });
          ask(id + 1);
        } else if (id != null) {
          reply({ id, result: { thread: { id: 'thread' } } });
        }
      });
    `);
    const session = await agentRuntime.createSession(project.id, {
      agentId: 'codex', canvasId: target.id, mode: 'canvas-only', permissionMode: 'on-request',
    });
    const tools: string[] = [];
    const unsubscribe = agentRuntime.subscribeSession(project.id, session.id, snapshot => {
      const approval = snapshot.approvals?.[0];
      if (!approval) return;
      tools.push(approval.tool ?? '');
      void agentRuntime.approveAction(project.id, session.id, approval.id, tools.length <= writes.length ? 'approve' : 'deny');
    });
    await agentRuntime.sendMessage(project.id, session.id, { content: 'Build and edit a canvas' }).finally(unsubscribe);
    assert.deepEqual(tools, [...writes, ...denied].map(([name]) => name));
    const saved = await agentRuntime.getSession(project.id, session.id);
    assert.equal(saved?.state, 'idle');
    const events = saved?.messages.filter(m => m.role === 'tool').map(m => m.toolEvent);
    assert.deepEqual(events?.map(e => e?.status), [...writes.map(() => 'completed'), ...denied.map(() => 'failed')]);
    const summary = events?.[writes.length]?.summary ?? '';
    assert.match(localizeAgentToolLabel(summary, true), /未获批准.*重试.*确认执行/);
    assert.match(localizeAgentToolLabel(summary, false), /not approved.*retry.*Approve/i);
    const persisted = await store.getCanvas(project.id, target.id);
    assert.deepEqual(persisted.nodes.map(n => [n.id, n.data.label]), [['keep', 'Updated']]);
    assert.equal((await store.getProject(project.id)).canvases.at(-1)?.name, 'New tab');
    assert.equal(server.executor.listJobs(project.id).length, 0);
  });
});

test('a large short-drama selection keeps exact focus and marks the graph as partial', async () => {
  const { buildTurnContext } = await import('../server/agents/turn-context.ts');
  const nodes = Array.from({ length: 30 }, (_, i) => node('shot-' + i, 'video'));
  const focus = nodes.map(n => n.id).reverse();
  const turn = buildTurnContext({
    project: {
      id: 'drama', kind: 'short-drama', name: 'Rain', rootDir: '.', aspectRatio: '9:16', activeCanvasId: 'c',
      canvases: [], totalCostUsd: 0, createdAt: '', updatedAt: '',
    },
    canvas: { id: 'c', name: 'Scene', projectId: 'drama', nodes, edges: [], createdAt: '', updatedAt: '' },
    mode: 'plan', query: 'Show these shots.', references: [], selectedNodeIds: [...focus, focus[0]],
  });
  const graph = JSON.parse(turn.match(/<workspace_context>(.*)<\/workspace_context>/)![1]);
  assert.equal(graph.partial, true);
  assert.equal(graph.nodes.length, 16);
  assert.equal(graph.nodes[0].id, focus[0]);
  assert.deepEqual(JSON.parse(turn.match(/<user_focus>(.*)<\/user_focus>/)![1]).selectedNodeIds, focus);
});

test('Codex canvas approvals use the interface language for every supported edit', () => {
  const frame = classifyAgentTool('opentv_extract_video_frame', { nodeId: 'shot', target: 'last' });
  assert.equal(frame.category, 'canvas');
  assert.equal(frame.nodeId, 'shot');
  assert.equal(frame.readOnly, false);
  assert.equal(localizeAgentToolLabel(frame.label, true), '截取视频帧');
  const approval = { kind: 'tool' as const, title: 'fallback', tool: 'extract_video_frame', detail: '{}' };
  assert.match(describeAgentApproval(approval, false).summary, /image node/);
  assert.doesNotMatch(describeAgentApproval({ ...approval, detail: '{"createCanvasNode":false}' }, false).summary, /node/);
  const describeFrame = (args: object, zh = false) =>
    describeAgentApproval({ ...approval, detail: JSON.stringify(args) }, zh).target;
  assert.equal(describeFrame({ nodeId: 'shot', target: 'first' }), 'shot · First frame');
  assert.equal(describeFrame({ videoRelativePath: 'assets/videos/clip.mp4', target: 'last' }, true), 'clip.mp4 · 尾帧');
  assert.equal(describeFrame({ filename: 'clip.mp4', target: 'time', timestampSec: 2.415 }), 'clip.mp4 · 2.415 s');
  assert.equal(describeFrame({ nodeId: 'shot', target: 'time', timestampSec: 0 }, true), 'shot · 0 秒');
  for (const tool of ['batch_build_workflow', 'add_node', 'update_node', 'delete_node', 'connect_nodes',
    'disconnect_nodes', 'import_asset', 'extract_video_frame', 'stage_update', 'create_canvas', 'instantiate_template']) {
    const approval = { kind: 'tool' as const, tool: 'opentv_' + tool, title: 'fallback', detail: '{}' };
    const en = describeAgentApproval(approval, false);
    const zh = describeAgentApproval(approval, true);
    assert.notEqual(en.heading, 'fallback', tool);
    assert.doesNotMatch(en.heading + en.summary, /[一-龥]/u);
    assert.match(zh.heading, /[一-龥]/u, tool);
    assert.match(zh.summary, /[一-龥]/u, tool);
  }
});

test('Codex can discover the stage edit tool with fixed-length numeric coordinates', async () => {
  const { listMcpToolSchemas } = await import('../server/mcp/tools.ts');
  const stage = listMcpToolSchemas(true).find(tool => tool.name === 'opentv_stage_update');
  const fields = stage?.inputSchema.properties as Record<string, {
    items: { properties: Record<string, { items: unknown; minItems: number; maxItems: number }> };
  }>;
  for (const vector of [fields.cameras.items.properties.position, fields.cameras.items.properties.target,
    fields.actors.items.properties.position]) {
    assert.deepEqual(vector.items, { type: 'number' });
    assert.equal(vector.minItems, 3);
    assert.equal(vector.maxItems, 3);
  }
});
