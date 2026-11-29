import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const hour = 3_600_000;
const day = 24 * hour;
const beijingOffset = 8 * hour;
const holidays = [
  ['01-01', '01-03'], ['02-15', '02-23'], ['04-04', '04-06'], ['05-01', '05-05'],
  ['06-19', '06-21'], ['09-25', '09-27'], ['10-01', '10-07']
];
const peakHours = [[9, 12], [14, 18]];

function offDay(date) {
  const monthDay = date.toISOString().slice(5, 10);
  if (date.getUTCFullYear() === 2026 && holidays.some(([start, end]) => start <= monthDay && monthDay <= end)) {
    return '法定节假日';
  }
  return [0, 6].includes(date.getUTCDay()) ? '周末' : null;
}

export function getDeepSeekPricingTier(nowMs = Date.now()) {
  const shifted = nowMs + beijingOffset;
  const midnight = Math.floor(shifted / day) * day;
  const currentHour = (shifted - midnight) / hour;
  const off = offDay(new Date(shifted));
  const active = !off && peakHours.find(([start, end]) => start <= currentHour && currentHour < end);
  const upcoming = !off && peakHours.find(([start]) => start > currentHour);
  let nextChangeAt;
  if (active || upcoming) {
    nextChangeAt = midnight + (active ? active[1] : upcoming[0]) * hour - beijingOffset;
  } else {
    let nextDay = midnight + day;
    while (offDay(new Date(nextDay))) nextDay += day;
    nextChangeAt = nextDay + peakHours[0][0] * hour - beijingOffset;
  }
  return {
    tier: active ? 'peak' : 'valley', isPeak: Boolean(active), label: active ? '峰价' : '谷价',
    multiplier: active ? 2 : 1, reason: off ?? (active ? '工作日峰价时段' : '工作日非峰价时段'),
    nextChangeAt, nextLabel: active ? '谷价' : '峰价'
  };
}

function amount(value) {
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return Number.isFinite(value) ? value : null;
}

function currency(value) {
  if (typeof value !== 'string') return null;
  const code = value.toUpperCase();
  return code === 'CNY' || code === 'USD' ? code : null;
}

const home = env => env.DSH_HOME || path.join(env.USERPROFILE || homedir(), '.dsh');
const jsonFile = async file => {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
};

export async function readLocalDshUsage({ dshHome = home(process.env), nowMs = Date.now() } = {}) {
  const [usage, stats] = await Promise.all([
    jsonFile(path.join(dshHome, '.dshw-usage.json')),
    jsonFile(path.join(dshHome, '.dsh-usage-stats.json'))
  ]);
  const date = new Date(nowMs + beijingOffset).toISOString().slice(0, 10);
  const today = stats?.byDay?.[date];
  const recorded = usage?.todayUsage;
  const last = usage?.lastBalance;
  const accounting = usage?.accounting;
  const ledgerCurrency = currency(accounting?.books?.[accounting.active]?.currency)
    ?? currency(accounting?.currency) ?? currency(accounting)
    ?? currency(recorded?.currency) ?? currency(last?.currency) ?? 'CNY';
  return {
    pricingTier: getDeepSeekPricingTier(nowMs),
    balance: amount(last?.balance ?? last?.total_balance ?? last?.amount ?? last),
    todayUsage: amount(today?.officialCost ?? today?.cost ?? recorded?.cost ?? recorded?.amount ?? recorded),
    todayCalls: amount(today?.calls ?? recorded?.calls),
    currency: ledgerCurrency,
    source: 'local'
  };
}

// DSH writes credential entries and refs as indented YAML mappings with scalar values.
function credentialFields(yaml) {
  const fields = [];
  for (const line of yaml.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    const field = /^( *)(['"]?)([\w/-]+)\2:\s*(.*)$/.exec(line);
    fields.push({ indent: line.search(/\S/), key: field?.[3],
      value: field?.[4].trim().replace(/(?:^|\s+)#.*$/, '').replace(/^(['"])(.*)\1$/, '$2') });
  }
  return fields;
}

function mapping(fields, key, indent) {
  const start = fields.findIndex(field => field.key === key && field.value === '' && (indent === undefined || field.indent === indent));
  if (start === -1) return [];
  const children = fields.slice(start + 1);
  const end = children.findIndex(field => field.indent <= fields[start].indent);
  return end === -1 ? children : children.slice(0, end);
}

const validToken = value => /^[a-z0-9._~+/=-]+$/i.test(value ?? '') && !/^(?:null|~)$/i.test(value);

function platformCredential(fields) {
  const entry = mapping(fields, 'deepseek-account-platform/default');
  const token = entry.find(field => field.key === 'token')?.value;
  if (!validToken(token)) return null;
  try {
    const issuer = new URL(entry.find(field => field.key === 'issuer')?.value ?? 'https://platform.deepseek.com');
    if (issuer.protocol === 'https:' && !issuer.username && !issuer.password && !issuer.search && !issuer.hash) {
      return { token, url: new URL('/api/v0/users/get_user_summary', issuer) };
    }
  } catch { /* invalid issuer */ }
  return null;
}

async function query(fetchImpl, url, headers) {
  try {
    const response = await fetchImpl(url, {
      headers: { ...headers, Accept: 'application/json' }, redirect: 'error',
      signal: AbortSignal.timeout(3_000)
    });
    if (response.ok) return await response.json();
  } catch { /* local usage remains available */ }
  return null;
}

function platformBalance(result) {
  if ((result?.code !== undefined && result.code !== 0)
      || (result?.data?.biz_code !== undefined && result.data.biz_code !== 0)) return {};
  const profile = result?.data?.biz_data ?? result?.data ?? result;
  const totals = new Map();
  for (const wallets of [profile?.normal_wallets, profile?.bonus_wallets]) {
    if (!Array.isArray(wallets)) continue;
    for (const wallet of wallets) {
      const code = currency(wallet?.currency);
      const value = amount(wallet?.balance);
      if (code && value !== null) totals.set(code, (totals.get(code) ?? 0) + value);
    }
  }
  const preferred = totals.has('CNY') ? 'CNY' : totals.keys().next().value;
  const sum = totals.get(preferred);
  if (Number.isFinite(sum)) return { balance: Number(sum.toFixed(6)), balanceCurrency: preferred };

  const wallet = profile?.user_summary ?? profile;
  return {
    balance: amount(wallet?.balance?.amount ?? wallet?.balance?.total_balance ?? wallet?.total_balance ?? wallet?.balance),
    balanceCurrency: currency(wallet?.balance?.currency ?? wallet?.currency)
  };
}

export async function readDshUsageSummary({
  dshHome, fetchImpl = globalThis.fetch, nowMs = Date.now(), allowLive = false, env = process.env
} = {}) {
  dshHome ??= home(env);
  const local = await readLocalDshUsage({ dshHome, nowMs });
  if (!allowLive) return local;

  const yaml = await readFile(path.join(dshHome, '.credentials.yaml'), 'utf8').catch(() => '');
  const fields = credentialFields(yaml);
  const credential = platformCredential(fields);
  const refs = mapping(fields, 'refs', 0);
  const storedApiKey = refs.find(field => field.key === 'DEEPSEEK_API_KEY' && field.indent === refs[0].indent)?.value;
  const apiKey = validToken(storedApiKey) ? storedApiKey : env.DEEPSEEK_API_KEY;
  let balance = null;
  let balanceCurrency;
  let source;
  if (credential) {
    const result = await query(fetchImpl, credential.url, { 'x-dsh-auth-token': credential.token });
    ({ balance = null, balanceCurrency } = platformBalance(result));
    source = 'deepseek-platform';
  }
  if (balance === null && apiKey) {
    const result = await query(fetchImpl, 'https://api.deepseek.com/user/balance', { Authorization: 'Bearer ' + apiKey });
    const accounts = Array.isArray(result?.balance_infos) ? result.balance_infos : [];
    const usable = accounts.filter(row => currency(row?.currency) && amount(row?.total_balance) !== null);
    const selected = usable.find(row => currency(row.currency) === local.currency) ?? usable[0];
    balance = amount(selected?.total_balance);
    balanceCurrency = currency(selected?.currency);
    source = 'deepseek-api';
  }
  if (balance === null) return local;
  const resolvedCurrency = balanceCurrency ?? local.currency;
  return { ...local, balance, currency: resolvedCurrency, source,
    ...(resolvedCurrency !== local.currency && { usageCurrency: local.currency }) };
}
