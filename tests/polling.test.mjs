import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// 测试只模拟宿主的时钟工具；HTTP、轮询、持久化均使用真实实现。
// 所有场景用 UTC，不依赖用户电脑上是否安装 Cortico。
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cortico/core/util.ts') {
      return { url: 'qzone-test:core-util', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'qzone-test:core-util') {
      return {
        format: 'module', shortCircuit: true,
        source: 'export const nowIso = () => new Date().toISOString();',
      };
    }
    return nextLoad(url, context);
  },
});

const { QzoneApiError, QzonePoller } = await import('../src/qzone-poller.ts');
const { QzoneWatcherWorld } = await import('../src/world.ts');
const { QZONE_WATCHER_DEFAULTS } = await import('../src/config.ts');
const log = { info() {}, warn() {}, debug() {}, error() {} };
const ok = (data) => ({ status: 'ok', retcode: 0, data });
const failed = (wording) => ({ status: 'failed', retcode: 1200, data: null, wording });

async function apiFixture(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const params = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ action: req.url.slice(1), params });
    const response = handler(req.url.slice(1), params);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const httpUrl = `http://127.0.0.1:${server.address().port}`;
  return { requests, httpUrl, poller: new QzonePoller({ httpUrl, token: '', feedsPerPoll: 5, log }) };
}

function watcher(httpUrl, dataDir, events) {
  const cfg = {
    ...QZONE_WATCHER_DEFAULTS, enabled: true, httpUrl,
    quietFrom: 0, quietTo: 0, notifyCooldownSec: 0,
  };
  const world = new QzoneWatcherWorld({ cfg, timezone: 'UTC', dataDir });
  world.host = { log, async pushEvent(event) { events.push(event); } };
  world.poller = new QzonePoller({ httpUrl, token: '', feedsPerPoll: 5, log });
  // 手动驱动每轮，避免真实定时器和运行中的桌宠参与测试。
  world.stopped = true;
  return world;
}

test('已删除动态只请求一次，其他动态继续读取，重启后仍跳过', async (t) => {
  let transientAttempts = 0;
  const fixture = await apiFixture(t, (action, params) => {
    if (action === 'get_login_info') return ok({ user_id: 10001 });
    if (action === 'get_qzone_feeds') return ok({ feeds: [
      { tid: 'deleted', uin: 20001 }, { tid: 'temporary', uin: 20002 }, { tid: 'healthy', uin: 20003 },
    ] });
    if (params.tid === 'deleted') {
      return failed('qzone msg detail failed: code=-8 对不起，原文已经被删除，无法查看');
    }
    if (params.tid === 'temporary' && ++transientAttempts === 1) return failed('请求超时');
    return ok({ comments: [{ comment_id: '1', uin: 30001, content: '新评论', time: 1 }] });
  });
  const dataDir = mkdtempSync(join(tmpdir(), 'qzone-watcher-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const stateFile = join(dataDir, 'qzone-watcher-state.json');
  // 旧版状态没有 deletedFeeds，升级仍须保留评论去重和初始化状态。
  writeFileSync(stateFile, JSON.stringify({
    seenComments: ['old::1'], initialized: true, day: '', dailyCount: 0, lastNotifyAt: 0,
  }));
  const events = [];
  const world = watcher(fixture.httpUrl, dataDir, events);
  await world.poll();
  assert.equal(world.lastPollResult, 'ok');
  assert.equal(events.length, 1);
  assert.equal(events[0].meta.comments[0].tid, 'healthy');
  assert.equal(events[0].meta.comments[0].feedUin, '20003');
  assert.match(events[0].text, /tid=[^，]+，feedUin=20003/);
  assert.match(events[0].text, /uin=对应动态的feedUin/);
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).deletedFeeds, ['20001:deleted']);
  assert.ok(world.state.seenComments.includes('old::1'));

  await world.poll();
  assert.equal(events.length, 2);
  assert.equal(events[1].meta.comments[0].tid, 'temporary');
  assert.equal(transientAttempts, 2);

  const restarted = watcher(fixture.httpUrl, dataDir, events);
  await restarted.poll();
  assert.equal(events.length, 2, '重启不能重复推送已见评论');
  const detailCalls = (tid) => fixture.requests.filter((r) => r.action === 'get_qzone_msg_detail' && r.params.tid === tid);
  assert.equal(detailCalls('deleted').length, 1);
  assert.equal(detailCalls('healthy').length, 3);
  assert.equal(detailCalls('temporary')[0].params.target_uin, 20002);

  await restarted.clearState();
  await restarted.poll();
  assert.equal(detailCalls('deleted').length, 2, '清空状态后允许重新探测');
  assert.equal(events.length, 2, '重新初始化只标记旧评论');
});

test('保留不同响应字段中的删除原因，仅详情的明确删除错误可持久跳过', async (t) => {
  let envelope;
  const fixture = await apiFixture(t, () => envelope);
  for (const field of ['wording', 'message', 'msg']) {
    envelope = { status: 'failed', retcode: 1200, [field]: 'qzone msg detail failed: code=-8 原文已经被删除' };
    await assert.rejects(fixture.poller.getComments('x'), (error) => {
      assert.ok(error instanceof QzoneApiError);
      assert.equal(error.deletedFeed, true);
      assert.match(error.message, /原文已经被删除/);
      return true;
    });
  }
  await assert.rejects(fixture.poller.getFeeds(), (error) => error.deletedFeed === false);
  for (const response of [
    failed('qzone msg detail failed: code=-80 临时错误'),
    failed('权限不足'), failed('请求超时'),
    { status: 'failed', retcode: -8, wording: '通用接口错误' },
  ]) {
    envelope = response;
    await assert.rejects(fixture.poller.getComments('x'), (error) => error.deletedFeed === false);
  }
});

test('动态列表请求失败仍报告连接错误，不登记任何删除动态', async (t) => {
  const fixture = await apiFixture(t, (action) => action === 'get_login_info'
    ? ok({ user_id: 10001 }) : failed('会话已过期'));
  const dataDir = mkdtempSync(join(tmpdir(), 'qzone-watcher-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const world = watcher(fixture.httpUrl, dataDir, []);
  await world.poll();
  assert.equal(world.lastPollResult, 'error');
  assert.match(world.lastPollError, /会话已过期/);
  assert.deepEqual(world.state.deletedFeeds, []);
  assert.equal(world.state.initialized, false);
});
