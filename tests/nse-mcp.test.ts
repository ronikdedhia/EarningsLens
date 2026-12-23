import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mcpCall, parseMcpStockHistory, parseMcpIndexCloses, mcpStockBars, mcpIndexCloses, coversStart, MCP_HISTORY,
  type McpPost,
} from '../src/backend/services/nse-mcp.service';

const reply = (payload: unknown) => ({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false } });

test('mcpCall posts tools/call and returns the parsed payload', async () => {
  const seen: Array<{ url: string; body: any }> = [];
  const post: McpPost = async (url, body) => { seen.push({ url, body }); return reply({ ok: 1 }); };
  assert.deepEqual(await mcpCall(MCP_HISTORY, 'get_stock_history', { symbol: 'TCS' }, post), { ok: 1 });
  assert.equal(seen[0].url, MCP_HISTORY);
  assert.equal(seen[0].body.method, 'tools/call');
  assert.deepEqual(seen[0].body.params, { name: 'get_stock_history', arguments: { symbol: 'TCS' } });
});

test('mcpCall throws on an "error" payload, isError and JSON-RPC errors', async () => {
  await assert.rejects(mcpCall(MCP_HISTORY, 't', {}, async () => reply({ error: 'Symbol not found: X' })), /Symbol not found/);
  await assert.rejects(mcpCall(MCP_HISTORY, 't', {}, async () => ({ result: { isError: true, content: [{ type: 'text', text: 'boom' }] } })), /boom/);
  await assert.rejects(mcpCall(MCP_HISTORY, 't', {}, async () => ({ error: { code: -32601, message: 'no such tool' } })), /no such tool/);
  await assert.rejects(mcpCall(MCP_HISTORY, 't', {}, async () => ({ result: { content: [] } })), /empty result/);
});

test('parseMcpStockHistory keeps equity series only, EQ first', () => {
  const bars = parseMcpStockHistory({ data: [
    { series: 'BE', date: '2026-11-13', close: 99, prevClose: 95 },
    { series: 'EQ', date: '2026-11-13', close: 100, prevClose: 96 },
    { series: 'EQ', date: '2026-11-12', close: 96, prevClose: 94 },
    { series: 'W3', date: '2026-11-11', close: 600, prevClose: 590 },
    { series: 'EQ', date: '2026-11-10', close: 0, prevClose: 90 },
  ] });
  assert.deepEqual(bars, [
    { date: '2026-11-12', close: 96, prevClose: 94 },
    { date: '2026-11-13', close: 100, prevClose: 96 },
  ]);
  assert.throws(() => parseMcpStockHistory({}), /expected data/);
});

test('parseMcpIndexCloses reads date and close', () => {
  assert.deepEqual(parseMcpIndexCloses({ data: [{ date: '2026-12-22', close: 25465.2, open: 1 }, { date: 'x', close: 1 }] }),
    [{ date: '2026-12-22', close: 25465.2 }]);
});

test('mcpStockBars scales prevClose on split/bonus ex-dates only', async () => {
  const post: McpPost = async (_url, body: any) => body.params.name === 'get_corporate_actions'
    ? reply({ actions: [{ exDate: '2026-11-30', actionType: 'BONUS', adjustmentFactor: 0.5 },
                        { exDate: '2026-11-27', actionType: 'DIVIDEND', adjustmentFactor: 1.0 }] })
    : reply({ data: [
      { series: 'EQ', date: '2026-11-27', close: 1813.9, prevClose: 1854.7 },
      { series: 'EQ', date: '2026-11-30', close: 950.5, prevClose: 1813.9 },
    ] });
  const bars = await mcpStockBars('TECHM', '2026-11-27', '2026-11-30', post);
  assert.deepEqual(bars, [
    { date: '2026-11-27', close: 1813.9, prevClose: 1854.7 },
    { date: '2026-11-30', close: 950.5, prevClose: 906.95 },
  ]);
  await assert.rejects(mcpStockBars('TECHM', '2026-11-27', '2026-11-30', async (_u, body: any) =>
    body.params.name === 'get_corporate_actions' ? reply({ error: 'down' }) : reply({ data: [] })), /down/);
});

test('mcpStockBars steps back in 3-month windows until fromIso and trims to the range', async () => {
  const ends: string[] = [];
  const post: McpPost = async (_url, body: any) => {
    if (body.params.name === 'get_corporate_actions') return reply({ actions: [] });
    const end = body.params.arguments.endDate as string;
    ends.push(end);
    assert.equal(body.params.arguments.months, 3);
    return reply({ data: [{ series: 'EQ', date: end, close: 10, prevClose: 9 }, { series: 'EQ', date: '2026-01-02', close: 5, prevClose: 4 }] });
  };
  const bars = await mcpStockBars('TCS', '2026-06-01', '2026-12-22', post);
  assert.deepEqual(ends, ['2026-12-22', '2026-09-28', '2026-07-05']);
  assert.deepEqual(bars.map(b => b.date), ['2026-07-05', '2026-09-28', '2026-12-22']);
});

test('mcpIndexCloses asks for 12-month windows', async () => {
  const months: number[] = [];
  const post: McpPost = async (_url, body: any) => {
    months.push(body.params.arguments.months);
    return reply({ data: [{ date: body.params.arguments.endDate, close: 100 }] });
  };
  await mcpIndexCloses('NIFTY 50', '2025-06-01', '2026-12-22', post);
  assert.deepEqual(months, [12, 12]);
});

test('coversStart allows a week of weekends/holidays at the start', () => {
  assert.ok(coversStart([{ date: '2026-01-05' }], '2026-01-01'));
  assert.ok(!coversStart([{ date: '2026-01-20' }], '2026-01-01'));
  assert.ok(!coversStart([], '2026-01-01'));
});
