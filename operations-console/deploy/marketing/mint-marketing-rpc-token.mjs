#!/usr/bin/env node
/**
 * 监督用途：为 role=marketing_bff 签发 Supabase 兼容 HS256 JWT（仅本机运行，不落盘到仓库、不打印令牌）。
 *
 * 用法（在受控终端交互输入；绝不把密钥写入命令行参数/仓库/日志）：
 *   node deploy/marketing/mint-marketing-rpc-token.mjs --env-out ~/.config/marketing-bff/marketing.env
 *
 * 输入（任选其一，优先级从低到高）：
 *   - 终端隐藏输入 Supabase 项目 Settings → API → JWT Secret；
 *   - 环境变量 SUPABASE_JWT_SECRET_FILE 指向 root-only 密钥文件；
 *   - 环境变量 SUPABASE_JWT_SECRET（不推荐，避免进入 shell 历史/进程环境列表）。
 *
 * 输出：仅把最小权限令牌写入 0600 文件（默认 ~/.config/marketing-bff/marketing.env）：
 *   MARKETING_STORE_MODE=postgrest
 *   MARKETING_UPSTREAM_TOKEN=<role=marketing_bff 的 JWT>
 * 标准输出只打印布尔/过期时间/目标路径，绝不打印令牌或 JWT Secret。
 *
 * 之后由运维把同一行 MARKETING_UPSTREAM_TOKEN 写入服务器 /etc/coachmate-operations.env（root-only），
 * 并配置 MARKETING_STORE_MODE=postgrest（上游地址/密钥沿用 PERFORMANCE_UPSTREAM_BASE/API_KEY 或 MARKETING_UPSTREAM_*），
 * 重启 4179 后核对启动日志 marketingStore=postgrest 且无令牌明文。详见 docs/S7-MARKETING-LAUNCH.md。
 */
import { randomBytes, createHmac } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, chmodSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

function arg(name, fallback = '') {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}
function b64url(input) { return Buffer.from(input).toString('base64url'); }
function hiddenQuestion(question) {
  return new Promise((resolvePrompt) => {
    if (!process.stdin.isTTY) {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => { data += chunk; });
      process.stdin.on('end', () => resolvePrompt(data.trim().split(/\r?\n/)[0] || ''));
      return;
    }
    process.stdout.write(question);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    let buf = '';
    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.off('data', onData);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') { cleanup(); process.stdout.write('\n'); resolvePrompt(buf.trim()); return; }
        if (ch === '\u0003') { cleanup(); process.stdout.write('\n'); process.exit(130); }
        if (ch === '\u007f' || ch === '\b') { buf = buf.slice(0, -1); continue; }
        buf += ch;
      }
    };
    process.stdin.on('data', onData);
  });
}

async function main() {
  const projectRef = arg('--project-ref', process.env.SUPABASE_PROJECT_REF || 'usmedbudspjieioerwis');
  const envOut = resolve(arg('--env-out', `${process.env.HOME || '.'}/.config/marketing-bff/marketing.env`));
  const days = Number(arg('--days', '180'));
  if (!Number.isFinite(days) || days < 1 || days > 3650) throw new Error('--days 须为 1–3650 的整数');

  let secret = '';
  if (process.env.SUPABASE_JWT_SECRET_FILE && existsSync(process.env.SUPABASE_JWT_SECRET_FILE)) {
    secret = readFileSync(process.env.SUPABASE_JWT_SECRET_FILE, 'utf8').trim();
  }
  if (!secret && process.env.SUPABASE_JWT_SECRET) secret = process.env.SUPABASE_JWT_SECRET.trim();
  if (!secret) secret = await hiddenQuestion('Supabase JWT Secret（隐藏输入，不会回显/落盘/打印）：');
  if (!secret || secret.length < 16) throw new Error('缺少有效的 Supabase JWT Secret');

  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + Math.max(1, Math.floor(days)) * 86400;
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = { role: 'marketing_bff', iss: 'supabase', iat, exp, ref: projectRef };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
  const token = `${signingInput}.${signature}`;
  const decoded = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  if (decoded.role !== 'marketing_bff') throw new Error('令牌 role 生成异常');

  mkdirSync(dirname(envOut), { recursive: true, mode: 0o700 });
  const content = [
    '# 营销增长中心 BFF 持久化凭据（由 mint-marketing-rpc-token.mjs 生成；权限 600；勿入 Git/日志）',
    'MARKETING_STORE_MODE=postgrest',
    `MARKETING_UPSTREAM_TOKEN=${token}`,
    ''
  ].join('\n');
  writeFileSync(envOut, content, { encoding: 'utf8', mode: 0o600 });
  chmodSync(envOut, 0o600);
  console.log(JSON.stringify({
    ok: true,
    envOut,
    role: decoded.role,
    ref: decoded.ref,
    expiresAt: new Date(exp * 1000).toISOString(),
    tokenLength: token.length,
    warning: '请勿打印/提交该文件；服务器 /etc/coachmate-operations.env 需写入相同的 MARKETING_UPSTREAM_TOKEN 与 MARKETING_STORE_MODE=postgrest'
  }));
}

main().catch((error) => {
  console.error('mint_marketing_token_failed:', String(error?.message || error).replace(/(eyJ[A-Za-z0-9._-]+|[A-Fa-f0-9]{32,})/g, '[REDACTED]'));
  process.exit(1);
});
