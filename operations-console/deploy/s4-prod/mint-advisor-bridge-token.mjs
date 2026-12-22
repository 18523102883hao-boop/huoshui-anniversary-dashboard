#!/usr/bin/env node
/**
 * 监督用途：为 role=assessment_advisor_bridge 签发 Supabase 兼容 HS256 JWT（仅本机运行，不落盘、不打印令牌）。
 *
 * 用法（在受控终端交互输入；绝不把密钥写入命令行参数/仓库/日志）：
 *   node mint-advisor-bridge-token.mjs --env-out ~/.config/sales28-advisor/advisor.env --hmac-from-stdin
 *
 * 需要的输入：
 *   - Supabase 项目 Settings → API → JWT Secret（从标准输入隐藏读取；只用于签名，不保存）
 *   - 可选 --project-ref <ref>（默认 usmedbudspjieioerwis）用于签发 aud/iss/ref/exp
 * 输出：
 *   - 令牌与 HMAC 密钥写入受控文件（0600）：
 *       ADVISOR_BRIDGE_TOKEN=<role=assessment_advisor_bridge 的 JWT>
 *       ADVISOR_BRIDGE_HMAC_SECRET=<--hmac 参数或随机生成/传入>
 *       ADVISOR_BRIDGE_BASE=https://www.cqbuddy.com/assessment
 *   - 标准输出仅打印布尔/过期时间与目标文件路径，绝不打印令牌或密钥。
 *
 * 之后由运维在服务器 /etc/coachmate-operations.env 写入同一对 ADVISOR_BRIDGE_TOKEN / ADVISOR_BRIDGE_HMAC_SECRET 并重启 4179。
 */
import { randomBytes, createHmac } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';

function arg(name, fallback = '') {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}
function hasFlag(name) { return process.argv.includes(name); }
function b64url(input) { return Buffer.from(input).toString('base64url'); }
function hiddenQuestion(question) {
  return new Promise((resolvePrompt) => {
    if (!process.stdin.isTTY) {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => { data += chunk; });
      process.stdin.on('end', () => resolvePrompt(data.trim().split(/\r?\n/)[0]));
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
  const envOut = resolve(arg('--env-out', `${process.env.HOME}/.config/sales28-advisor/advisor.env`));
  const base = arg('--base', 'https://www.cqbuddy.com/assessment');
  const days = Number(arg('--days', '180'));
  let secret = arg('--jwt-secret', process.env.SUPABASE_JWT_SECRET || '');
  if (!secret && process.env.SUPABASE_JWT_SECRET_FILE && existsSync(process.env.SUPABASE_JWT_SECRET_FILE)) {
    secret = readFileSync(process.env.SUPABASE_JWT_SECRET_FILE, 'utf8').trim();
  }
  if (!secret) secret = await hiddenQuestion('Supabase JWT Secret（隐藏输入，不会回显/落盘/打印）：');
  if (!secret || secret.length < 16) throw new Error('缺少有效的 Supabase JWT Secret');
  let hmac = arg('--hmac', process.env.ADVISOR_BRIDGE_HMAC_SECRET || '');
  if (!hmac) {
    const existing = existsSync(envOut) ? readFileSync(envOut, 'utf8') : '';
    const match = existing.match(/^ADVISOR_BRIDGE_HMAC_SECRET=(.+)$/m);
    if (match) hmac = match[1].trim();
  }
  if (!hmac) hmac = randomBytes(32).toString('hex');
  if (hmac.length < 32) throw new Error('ADVISOR_BRIDGE_HMAC_SECRET 至少 32 个字符');

  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + Math.max(1, days) * 86400;
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = { role: 'assessment_advisor_bridge', iss: 'supabase', iat, exp, ref: projectRef };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
  const token = `${signingInput}.${signature}`;

  // 先验证令牌可解码且 role 正确（不打印令牌内容）
  const decoded = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  if (decoded.role !== 'assessment_advisor_bridge') throw new Error('令牌 role 生成异常');

  mkdirSync(dirname(envOut), { recursive: true, mode: 0o700 });
  const content = [
    '# Sales 28 参谋本机 Worker 配置（由 mint-advisor-bridge-token.mjs 生成；权限 600；勿入 Git/日志）',
    `ADVISOR_BRIDGE_BASE=${base}`,
    `ADVISOR_BRIDGE_HMAC_SECRET=${hmac}`,
    `ADVISOR_BRIDGE_TOKEN=${token}`,
    'ADVISOR_RESPONDER=orca',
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
    hmacConfigured: Boolean(hmac),
    warning: '请勿打印/提交该文件；服务端 /etc/coachmate-operations.env 需写入相同的 ADVISOR_BRIDGE_TOKEN 与 ADVISOR_BRIDGE_HMAC_SECRET'
  }));
}

main().catch((error) => {
  console.error('mint_advisory_token_failed:', String(error?.message || error).replace(/(eyJ[A-Za-z0-9._-]+|[A-Fa-f0-9]{32,})/g, '[REDACTED]'));
  process.exit(1);
});
