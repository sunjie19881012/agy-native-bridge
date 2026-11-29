import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getDeepSeekPricingTier, readDshUsageSummary, readLocalDshUsage } from '../src/shared/dsh-usage.mjs';

const at = value => Date.parse(value + '+08:00');

async function ledger(t) {
  const dshHome = await mkdtemp(path.join(tmpdir(), 'bridge-usage-fixture-'));
  t.after(() => rm(dshHome, { recursive: true, force: true }));
  const write = (file, value) => writeFile(path.join(dshHome, file), typeof value === 'string' ? value : JSON.stringify(value));
  return { dshHome, write };
}

test('DeepSeek 峰谷价按北京时间判断交界、周末和 2026 放假区间', () => {
  const points = [
    ['2026-11-27T08:59:59', 'valley', '2026-11-27T09:00:00'],
    ['2026-11-27T09:00:00', 'peak', '2026-11-27T12:00:00'],
    ['2026-11-27T12:00:00', 'valley', '2026-11-27T14:00:00'],
    ['2026-11-27T14:00:00', 'peak', '2026-11-27T18:00:00'],
    ['2026-11-27T18:00:00', 'valley', '2026-11-30T09:00:00'],
    ['2026-02-14T10:00:00', 'valley', '2026-02-24T09:00:00'],
    ['2026-10-01T09:00:00', 'valley', '2026-10-08T09:00:00']
  ];
  for (const [now, tier, next] of points) {
    const result = getDeepSeekPricingTier(at(now));
    assert.equal(result.tier, tier);
    assert.equal(result.isPeak, tier === 'peak');
    assert.equal(result.multiplier, tier === 'peak' ? 2 : 1);
    assert.equal(result.nextLabel, tier === 'peak' ? '谷价' : '峰价');
    assert.equal(result.nextChangeAt, at(next));
  }
  assert.equal(getDeepSeekPricingTier(at('2026-10-01T09:00:00')).reason, '法定节假日');
});

test('本地账本兼容两种格式，按北京时间选日期并保留零值', async t => {
  const { dshHome, write } = await ledger(t);
  const nowMs = at('2026-11-27T00:05:00');
  assert.equal((await readLocalDshUsage({ dshHome, nowMs })).todayUsage, null);
  await write('.dshw-usage.json', { lastBalance: '0.00', accounting: { currency: 'USD' }, todayUsage: { cost: '1.95', calls: 3 } });
  const local = await readLocalDshUsage({ dshHome, nowMs });
  assert.deepEqual([local.balance, local.todayUsage, local.todayCalls, local.currency, local.source], [0, 1.95, 3, 'USD', 'local']);
  await write('.dsh-usage-stats.json', { byDay: {
    '2026-11-26': { officialCost: 10, calls: 19 },
    '2026-11-27': { officialCost: 0, cost: 2.5, calls: 0 }
  } });
  const today = await readLocalDshUsage({ dshHome, nowMs });
  assert.deepEqual([today.todayUsage, today.todayCalls], [0, 0]);
  await write('.dshw-usage.json', '{broken');
  await write('.dsh-usage-stats.json', { byDay: { '2026-11-27': { cost: '2.13', calls: 4 } } });
  const stats = await readLocalDshUsage({ dshHome, nowMs });
  assert.deepEqual([stats.todayUsage, stats.todayCalls, stats.currency], [2.13, 4, 'CNY']);
});

test('本地账本优先读取活动账本的币种，再使用 accounting.currency', async t => {
  const { dshHome, write } = await ledger(t);
  const accounting = { currency: 'CNY', active: 'primary', books: { primary: { currency: 'USD' }, other: { currency: 'CNY' } } };
  await write('.dshw-usage.json', { accounting });
  assert.equal((await readLocalDshUsage({ dshHome })).currency, 'USD');
  await write('.dshw-usage.json', { accounting: { ...accounting, active: 'missing' } });
  assert.equal((await readLocalDshUsage({ dshHome })).currency, 'CNY');
});

test('实时余额仅按需验证 HTTPS 平台凭据，失败回退 API，再失败回退本地且不回传凭据', async t => {
  const { dshHome, write } = await ledger(t);
  await write('.dshw-usage.json', { lastBalance: 10, todayUsage: 2, accounting: 'CNY' });
  const yaml = issuer => [
    'credentials:', '  another/default:', '    payload:', '      token: fixture-unused-token',
    '  deepseek-account-platform/default:', '    kind: deepseek-account-platform', '    payload:',
    '      token: "fixture-platform-auth"', '      issuer: ' + issuer, 'refs:', '  SERVICE: another/default'
  ].join('\n');
  await write('.credentials.yaml', yaml('https://platform.example.invalid'));
  const options = { dshHome, nowMs: at('2026-11-27T10:00:00'), env: { DEEPSEEK_API_KEY: 'fixture-api-auth' } };
  const calls = [];
  const originalTimeout = AbortSignal.timeout;
  const deadlines = t.mock.method(AbortSignal, 'timeout', delay => {
    assert.equal(delay, 3_000);
    return originalTimeout(delay);
  });
  let platformStatus = 200;
  let apiError = false;
  const fetchImpl = async (url, request) => {
    calls.push([String(url), request.headers['x-dsh-auth-token'], request.headers.Authorization]);
    assert.equal(request.redirect, 'error');
    assert.equal(request.signal.aborted, false);
    if (String(url).includes('platform.example.invalid')) {
      return Response.json({ data: { biz_data: { balance: '12.34', currency: 'CNY', private: 'fixture-platform-auth' } } },
        { status: platformStatus });
    }
    if (apiError) throw new Error('fixture-api-auth');
    return Response.json({ balance_infos: [{ total_balance: '4.56', currency: 'USD' }] });
  };
  assert.equal((await readDshUsageSummary({ ...options, fetchImpl })).balance, 10);
  assert.deepEqual(calls, []);
  assert.equal(deadlines.mock.callCount(), 0);
  const live = () => readDshUsageSummary({ ...options, fetchImpl, allowLive: true });
  const platform = await live();
  assert.deepEqual(calls.shift(), ['https://platform.example.invalid/api/v0/users/get_user_summary', 'fixture-platform-auth', undefined]);
  assert.equal(platform.source, 'deepseek-platform');
  assert.equal(platform.balance, 12.34);
  assert.doesNotMatch(JSON.stringify(platform), /fixture-platform-auth/);

  platformStatus = 401;
  const api = await live();
  assert.deepEqual(calls.splice(0), [
    ['https://platform.example.invalid/api/v0/users/get_user_summary', 'fixture-platform-auth', undefined],
    ['https://api.deepseek.com/user/balance', undefined, 'Bearer fixture-api-auth']
  ]);
  assert.deepEqual([api.balance, api.currency, api.todayUsage, api.usageCurrency, api.source], [4.56, 'USD', 2, 'CNY', 'deepseek-api']);
  await write('.credentials.yaml', yaml('http://platform.example.invalid'));
  apiError = true;
  const local = await live();
  assert.deepEqual(calls, [['https://api.deepseek.com/user/balance', undefined, 'Bearer fixture-api-auth']]);
  assert.deepEqual([local.balance, local.source], [10, 'local']);
  assert.equal(deadlines.mock.callCount(), 4);
  assert.doesNotMatch(JSON.stringify(local), /fixture-api-auth/);
});

test('未配置 issuer 时访问默认平台，合计同币种的普通与奖励钱包并保留六位小数', async t => {
  const { dshHome, write } = await ledger(t);
  await write('.credentials.yaml', [
    'credentials:', '  deepseek-account-platform/default: # platform account', '    payload:',
    '      token: fixture-platform-auth'
  ].join('\n'));

  const normal = [{ currency: 'USD', balance: '99.99' }, { currency: 'CNY', balance: '10.1234567' },
    { currency: 'CNY', balance: 'invalid' }, { currency: 'EUR', balance: 6 }];
  const bonus = [{ currency: 'CNY', balance: 0.75 }, { currency: 'CNY', balance: '0.0000001' }, { currency: 'USD', balance: 0.01 }];
  const fetches = [];
  const read = async (normalWallets, bonusWallets) => readDshUsageSummary({
    dshHome, allowLive: true, env: { DEEPSEEK_API_KEY: 'fixture-env-key' },
    fetchImpl: async (url, request) => {
      fetches.push([String(url), request.headers['x-dsh-auth-token'], request.headers.Authorization]);
      return Response.json({ code: 0, data: { biz_code: 0, biz_data: {
        normal_wallets: normalWallets, bonus_wallets: bonusWallets, balance: 200, currency: 'EUR'
      } } });
    }
  });
  const cny = await read(normal, bonus);
  assert.deepEqual([cny.balance, cny.currency, cny.source], [10.873457, 'CNY', 'deepseek-platform']);
  const usd = await read([{ currency: 'CNY', balance: null }, normal[0]], [bonus[2]]);
  assert.deepEqual([usd.balance, usd.currency, usd.usageCurrency], [100, 'USD', 'CNY']);
  assert.deepEqual(fetches, Array.from({ length: 2 }, () =>
    ['https://platform.deepseek.com/api/v0/users/get_user_summary', 'fixture-platform-auth', undefined]));
});

test('平台业务错误时优先用 refs 下的 API key，忽略旁支字段和空值后回退环境变量', async t => {
  const { dshHome, write } = await ledger(t);
  const yaml = apiKey => [
    'credentials:', '  deepseek-account-platform/default:', '    payload:', '      token: fixture-platform-auth',
    '  elsewhere/default:', '    DEEPSEEK_API_KEY: fixture-unrelated',
    'refs:', '  OTHER:', '    DEEPSEEK_API_KEY: fixture-nested',
    '  DEEPSEEK_API_KEY: ' + apiKey
  ].join('\n');
  const calls = [];
  const read = () => readDshUsageSummary({
    dshHome, env: { DEEPSEEK_API_KEY: 'fixture-env-key' }, allowLive: true,
    fetchImpl: async (url, request) => {
      calls.push([String(url), request.headers['x-dsh-auth-token'], request.headers.Authorization]);
      if (String(url).startsWith('https://platform.deepseek.com/')) {
        return Response.json({ code: 0, data: { biz_code: 12, biz_data: { normal_wallets: [{ currency: 'CNY', balance: 50 }] } } });
      }
      return Response.json({ balance_infos: [{ currency: 'CNY', total_balance: '8.75' }] });
    }
  });
  for (const [stored, used] of [['"fixture-refs-key" # configured', 'fixture-refs-key'], ['null', 'fixture-env-key']]) {
    await write('.credentials.yaml', yaml(stored));
    const summary = await read();
    assert.deepEqual([summary.source, summary.balance], ['deepseek-api', 8.75]);
    assert.deepEqual(calls.splice(0), [
      ['https://platform.deepseek.com/api/v0/users/get_user_summary', 'fixture-platform-auth', undefined],
      ['https://api.deepseek.com/user/balance', undefined, 'Bearer ' + used]
    ]);
    assert.doesNotMatch(JSON.stringify(summary), /fixture.*(?:key|auth)/);
  }
});

test('显式配置不安全 issuer 时不向配置地址传递平台令牌', async t => {
  const { dshHome, write } = await ledger(t);
  for (const issuer of ['http://platform.example.invalid', 'https://user:pass@platform.example.invalid',
    'https://platform.example.invalid/?param=1', 'https://platform.example.invalid/#fragment']) {
    await write('.credentials.yaml', [
      'credentials:', '  deepseek-account-platform/default:', '    payload:',
      '      token: fixture-platform-auth', '      issuer: ' + issuer
    ].join('\n'));
    let requests = 0;
    const summary = await readDshUsageSummary({
      dshHome, allowLive: true, env: {}, fetchImpl: async () => { requests++; }
    });
    assert.equal(requests, 0);
    assert.equal(summary.source, 'local');
  }
});
