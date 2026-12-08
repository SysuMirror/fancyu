'use strict';
// UniSSO 接入（OAuth2 授权码 + PKCE S256，external client 模式）：
//   GET  /oauth/unisso/start     → 生成 PKCE/state 存短期 HttpOnly cookie，302 到 sso.ssemarket.cn/authorize
//   GET  /oauth/unisso/callback  → 验 state → 后端换 token → userinfo → 匹配/绑定/JIT 建号 → 签本地 JWT
//   POST /internal/unisso/verify → 供 unisso 上游代理验证 sysudate 账密（X-Unisso-Proxy 密钥头）
// 列是加法迁移（accounts.unisso_sub / auth_source），沿用 invite.js 的 ALTER 范式。
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

module.exports = function (app, { getPool, generateToken, secret, clientIp }) {
    const ISSUER = (process.env.UNISSO_ISSUER || 'https://sso.ssemarket.cn').replace(/\/+$/, '');
    const CLIENT_ID = process.env.UNISSO_CLIENT_ID || '';
    const CLIENT_SECRET = process.env.UNISSO_CLIENT_SECRET || '';
    const REDIRECT_URI = process.env.UNISSO_REDIRECT_URI || 'https://ssemarket.cn:23028/oauth/unisso/callback';
    const PROXY_SECRET = process.env.UNISSO_PROXY_SECRET || '';
    const SCOPE = 'openid profile:username profile:name email';
    const enabled = !!(CLIENT_ID && CLIENT_SECRET);
    const proxyEnabled = !!PROXY_SECRET;
    if (!enabled) console.log('[unisso-sso] UNISSO_CLIENT_ID/SECRET 未配置，SSO 登录入口停用');

    // 项目未引 cookie-parser，手动解析（只需要我们自己的一个 cookie）
    const readCookie = (req, name) => {
        const h = String(req.headers.cookie || '');
        for (const part of h.split(';')) {
            const i = part.indexOf('=');
            if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
        }
        return '';
    };
    const b64u = buf => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const safeJson = async (res) => { const t = await res.text(); try { return JSON.parse(t); } catch (e) { return null; } };
    // 回跳只允许站内路径（无协议、无 //、无反斜杠），防开放跳转
    const safeNext = p => (typeof p === 'string' && /^\/[A-Za-z0-9\-._~\/]*$/.test(p) && !p.includes('//') && p.length < 200) ? p : '/';

    let ready;
    async function ensureSchema() {
        if (!ready) ready = (async () => {
            const p = await getPool();
            const add = async (col, def) => {
                try { await p.query(`ALTER TABLE accounts ADD COLUMN ${col} ${def}`); }
                catch (e) { if (!/Duplicate|already/i.test(e.message)) throw e; }
            };
            await add('unisso_sub', 'VARCHAR(64) NULL');
            await add('auth_source', "VARCHAR(16) NULL DEFAULT 'password'");
            try { await p.query('CREATE UNIQUE INDEX uniq_unisso_sub ON accounts(unisso_sub)'); }
            catch (e) { if (e.errno !== 1061 && e.errno !== 1146) console.error('[unisso-sso] index:', e.code || e.name); }
        })().catch(e => { ready = null; throw e; });
        return ready;
    }

    const err = (res, to, tag) => { res.clearCookie('unisso_oauth', { path: '/oauth' }); res.redirect(302, safeNext(to) + (safeNext(to).includes('?') ? '&' : '?') + 'sso=' + tag); };

    // ---- 登录入口：签 10 分钟短 JWT（含 PKCE/state/回跳），HttpOnly cookie ----
    app.get('/oauth/unisso/start', async (req, res) => {
        if (!enabled) return res.status(503).send('UniSSO 登录未启用');
        try { await ensureSchema(); } catch (e) { return res.status(503).send('服务暂时不可用'); }
        const cv = b64u(crypto.randomBytes(48));
        const state = b64u(crypto.randomBytes(24));
        const jwt = require('jsonwebtoken');
        const token = jwt.sign({ cv, state, next: safeNext(req.query.next || req.query.redirect_to) }, secret, { expiresIn: '10m' });
        res.cookie('unisso_oauth', token, { httpOnly: true, sameSite: 'lax', secure: true, path: '/oauth', maxAge: 600000 });
        const url = ISSUER + '/authorize?' + new URLSearchParams({
            response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI,
            scope: SCOPE, state, code_challenge: b64u(crypto.createHash('sha256').update(cv).digest()),
            code_challenge_method: 'S256'
        }).toString();
        res.redirect(302, url);
    });

    // ---- 回调：换 token → userinfo → 匹配/绑定/JIT → 内联脚本写 localStorage 回跳（token 不走 URL）----
    app.get('/oauth/unisso/callback', async (req, res) => {
        if (!enabled) return res.status(503).send('UniSSO 登录未启用');
        const jwt = require('jsonwebtoken');
        let ctx;
        try { ctx = jwt.verify(readCookie(req, 'unisso_oauth'), secret); }
        catch (e) { ctx = null; }
        res.clearCookie('unisso_oauth', { path: '/oauth' });
        if (!ctx) return err(res, '/login', 'expired');
        const q = req.query || {};
        if (q.error) return err(res, '/login', q.error === 'access_denied' ? 'denied' : 'error');
        if (typeof q.state !== 'string' || !q.code || q.state !== ctx.state) return err(res, '/login', 'state');

        // 后端换 token（client_secret 不出后端）
        const tr = await fetch(ISSUER + '/api/oauth/token', {
            method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'authorization_code', code: String(q.code),
                redirect_uri: REDIRECT_URI, client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
                code_verifier: ctx.cv
            }).toString()
        });
        const tokens = await safeJson(tr);
        if (!tr.ok || !tokens?.access_token) return err(res, '/login', 'token');
        const ur = await fetch(ISSUER + '/api/oauth/userinfo', { headers: { authorization: 'Bearer ' + tokens.access_token } });
        const ui = await safeJson(ur);
        if (!ur.ok || !ui || !ui.sub) return err(res, '/login', 'userinfo');

        try { await ensureSchema(); } catch (e) { return err(res, '/login', 'db'); }
        const pool = await getPool();
        const email = String(ui.email || '').trim().toLowerCase() || null;
        const sub = String(ui.sub);

        // ① unisso_sub 命中：直接签发
        let [rows] = await pool.execute('SELECT id,email,username FROM accounts WHERE unisso_sub=? LIMIT 1', [sub]);
        let a = rows[0];
        // ② email 命中：绑定（并把该邮箱下旧密码登录事实失效——auth_source 标记）
        if (!a && email) {
            [rows] = await pool.execute('SELECT id,email,username FROM accounts WHERE LOWER(email)=? LIMIT 1', [email]);
            a = rows[0];
            if (a) await pool.execute('UPDATE accounts SET unisso_sub=?, auth_source=?, last_login_at=UTC_TIMESTAMP() WHERE id=?', [sub, 'unisso', a.id]).catch(() => {});
        }
        // ③ 都无：JIT 建号（随机密码 → 本地密码登录事实失效；auth_source='unisso'）
        if (!a) {
            let username = String(ui.username || ui.preferred_username || '').trim();
            username = username.replace(/[^\p{L}\p{N}_.\-]/gu, '');
            if (username.length < 2 || username.length > 30) username = 'u' + b64u(crypto.randomBytes(6)).toLowerCase();
            const pw = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10);
            let r;
            try { r = await pool.execute('INSERT INTO accounts(email,username,password_hash,email_verified,unisso_sub,auth_source,last_login_at) VALUES (?,?,?,1,?,?,UTC_TIMESTAMP())', [email, username, pw, sub, 'unisso']); }
            catch (e) {
                if (e.code !== 'ER_DUP_ENTRY') throw e;
                if (e.message && /email/i.test(e.message)) return err(res, '/login', 'emailconflict');
                username = username.slice(0, 22) + '_' + b64u(crypto.randomBytes(4)).toLowerCase();
                r = await pool.execute('INSERT INTO accounts(email,username,password_hash,email_verified,unisso_sub,auth_source,last_login_at) VALUES (?,?,?,1,?,?,UTC_TIMESTAMP())', [email, username, pw, sub, 'unisso']);
            }
            a = { id: r[0].insertId, email, username };
        } else {
            try { await pool.execute('UPDATE accounts SET last_login_at=UTC_TIMESTAMP() WHERE id=?', [a.id]); } catch (e) { /* 列缺失不影响 */ }
        }

        const token = generateToken(a);
        const user = { account_id: a.id, email: a.email, username: a.username };
        const next = safeNext(ctx.next);
        // 极小 HTML：token 只写 localStorage，不进 URL/history/日志
        res.set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', 'no-store').end(
            `<!doctype html><meta charset=utf-8><title>登录成功</title><script>` +
            `try{localStorage.setItem('token',${JSON.stringify(token)});localStorage.setItem('user',${JSON.stringify(JSON.stringify(user))});}catch(e){}` +
            `location.replace(${JSON.stringify(next)});</script><noscript>请启用 JavaScript 后重试登录</noscript>`
        );
    });

    // ---- 供 unisso 代理的账密验证（独立限流，不复用 /account/login 的全站额度）----
    const proxyAttempts = new Map();
    function proxyLimit(req, res, next) {
        const key = (typeof clientIp === 'function' ? clientIp(req) : '') || req.socket.remoteAddress;
        const now = Date.now();
        if (proxyAttempts.size > 5000) for (const [k, v] of proxyAttempts) if (now - v.start > 600000) proxyAttempts.delete(k);
        let v = proxyAttempts.get(key);
        if (!v || now - v.start > 600000) { v = { start: now, n: 0 }; proxyAttempts.set(key, v); }
        // unisso 代理来自集群内固定 IP，额度放宽（真实用户登录频率经 unisso 全走这一个 IP）
        if (++v.n > 300) return res.status(429).json({ code: 429, msg: 'too many requests' });
        next();
    }
    const okSecret = (given) => {
        const a = Buffer.from(String(given || ''));
        const b = Buffer.from(PROXY_SECRET);
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    };
    app.post('/internal/unisso/verify', proxyLimit, async (req, res) => {
        if (!proxyEnabled) return res.status(404).end();
        if (!okSecret(req.headers['x-unisso-proxy'])) return res.status(401).json({ code: 401, msg: 'unauthorized' });
        const { login, password } = req.body || {};
        if (typeof login !== 'string' || typeof password !== 'string' || !login.trim() || password.length > 200)
            return res.status(400).json({ code: 400, msg: 'bad request' });
        const pool = await getPool();
        const [rows] = await pool.execute('SELECT id,email,username,password_hash,banned FROM accounts WHERE email=? OR username=? LIMIT 1', [login.trim(), login.trim()]);
        const a = rows[0];
        if (!a || !(await bcrypt.compare(password, a.password_hash || ''))) return res.status(401).json({ code: 401, msg: 'invalid credentials' });
        if (a.banned) return res.status(403).json({ code: 403, msg: 'banned' });
        res.json({ code: 200, account: { id: a.id, email: a.email, username: a.username, email_verified: true } });
    });

    return { ensureSchema };
};
