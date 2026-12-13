// worker.js —— 云备份 + 离线主动推送（v2）
// 与旧版的区别：
//  1. 新增 /api/heartbeat：页面切后台的瞬间告诉 Worker“我走了”以及最新的主动消息设置，Worker 立刻知道该接手。
//  2. 主动消息间隔单位改为“分钟”（和网页设置一致；旧版当成了秒，导致间隔不对）。
//  3. 定时任务只读取很小的 meta:<设备ID>，不再解析整包聊天备份（带图片的大 JSON 很容易超出 Worker 的 CPU 限制而静默失败）。
//  4. 离线消息单独存在 pending:<设备ID>，不再和整包备份互相覆盖。
//  5. 推送加上高优先级和有效期。
//  6. 回复保底：/api/reply-schedule、/api/reply-cancel —— 你发消息后页面切走，也保证对方的回复有弹窗。
//
// 环境变量不变：RELAY_SECRET / ONESIGNAL_APP_ID / ONESIGNAL_REST_API_KEY / SITE_URL，KV 绑定 CHAT_BACKUPS。
// 重要：Cron 触发器请设为每分钟一次：  * * * * *
// 可选变量 HIDDEN_GRACE_SECONDS：切后台后等多久再接手，默认 60 秒。

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Relay-Secret'
};
const json = (data, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...CORS_HEADERS } });

const checkSecret = (request, env) => {
    if (!env.RELAY_SECRET) return true;
    return request.headers.get('X-Relay-Secret') === env.RELAY_SECRET;
};

// KV 免费版每天只有 1000 次写入。下面这些“很短命”的状态（几秒内要发的代发、撤销标记）放在内存里，
// 不占 KV 写入额度；只有跨实例/长延迟的情况才落到 KV。
const memSched = new Map();   // sched key -> { cancelled }
const memCancel = new Map();  // sched key -> 撤销时间（用于撤销比登记先到的情况）
const markMemCancel = (key) => {
    const now = Date.now();
    for (const [k, t] of memCancel) if (now - t > 120000) memCancel.delete(k);
    memCancel.set(key, now);
};
const kvGetSafe = async (env, key) => { try { return await env.CHAT_BACKUPS.get(key); } catch (e) { return null; } };

const metaKey = (id) => 'meta:' + id;
const pendingKey = (id) => 'pending:' + id;
const kvGetJson = async (env, key) => {
    const raw = await env.CHAT_BACKUPS.get(key);
    return raw ? JSON.parse(raw) : null;
};

// ── OneSignal 发送 ──
const sendOneSignalPush = async (env, { subscriptionId, title, content, sendAfter, siteUrl }) => {
    const payload = {
        app_id: env.ONESIGNAL_APP_ID,
        include_subscription_ids: [subscriptionId],
        headings: { en: title || '新消息' },
        contents: { en: content || '你有一条新消息' },
        priority: 10,          // 高优先级，尽量即时送达
        ttl: 86400,            // 手机离线时最多保留 24 小时
        ...(sendAfter ? { send_after: sendAfter } : {}),
        ...(siteUrl ? { url: `${siteUrl}/?openChat=1` } : {})
    };
    return fetch('https://onesignal.com/api/v1/notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Key ${env.ONESIGNAL_REST_API_KEY}` },
        body: JSON.stringify(payload)
    });
};

const pushResult = async (env, opts) => {
    try {
        const r = await sendOneSignalPush(env, opts);
        const data = await r.json().catch(() => ({}));
        const ok = r.ok && !(data && data.errors);
        if (!ok) console.warn('[push] 未发出', r.status, JSON.stringify(data).slice(0, 300));
        return { ok, status: r.status, data };
    } catch (e) {
        console.warn('[push] 请求失败', e);
        return { ok: false, status: 0, data: { error: String(e) } };
    }
};

// 从整包备份里提炼出定时任务要用的少量信息
const buildPool = (payload) => {
    const pool = [
        ...(payload.ungroupedReplies || []),
        ...((payload.replyGroups || []).flatMap(g => g.replies || []))
    ].map(r => (r && r.text ? String(r.text).slice(0, 200) : '')).filter(Boolean);
    return pool.slice(0, 300);
};

// 只在内容变化时才写 KV，节省写入额度
const saveMeta = async (env, deviceId, patch) => {
    const old = (await kvGetJson(env, metaKey(deviceId))) || {};
    const next = { ...old };
    for (const [k, v] of Object.entries(patch)) {
        if (v === undefined || v === null) continue;
        if (k === 'subscriptionId' && !v) continue; // 空订阅 ID 不覆盖已有的
        next[k] = v;
    }
    const a = JSON.stringify(old), b = JSON.stringify(next);
    if (a !== b) await env.CHAT_BACKUPS.put(metaKey(deviceId), b);
    return next;
};

// ── /api/sync-save：整包备份 ──
const handleSyncSave = async (request, env) => {
    let payload;
    try { payload = await request.json(); } catch (e) { return json({ error: 'invalid json' }, 400); }
    const deviceId = payload.deviceId;
    if (!deviceId) return json({ error: 'missing deviceId' }, 400);
    try {
        await env.CHAT_BACKUPS.put(deviceId, JSON.stringify({ ...payload, _updatedAt: Date.now() }));
        await saveMeta(env, deviceId, {
            subscriptionId: payload.subscriptionId || '',
            activeMsg: !!(payload.settings && payload.settings.activeMsg),
            activeInterval: Math.max(1, Number(payload.settings && payload.settings.activeInterval) || 5),
            pushNotify: !(payload.settings && payload.settings.pushNotify === false),
            name: (payload.profiles && payload.profiles.them && (payload.profiles.them.remark || payload.profiles.them.name)) || '',
            pool: buildPool(payload)
        });
        return json({ ok: true });
    } catch (e) {
        return json({ error: String(e) }, 500);
    }
};

// ── /api/heartbeat：很小的状态上报 ──
const handleHeartbeat = async (request, env) => {
    let b;
    try { b = await request.json(); } catch (e) { return json({ error: 'invalid json' }, 400); }
    if (!b.deviceId) return json({ error: 'missing deviceId' }, 400);
    try {
        const now = Date.now();
        const state = b.state === 'hidden' ? 'hidden' : 'visible';
        const old = (await kvGetJson(env, metaKey(b.deviceId))) || {};
        // lastSeenAt 每次都会变，会白白消耗写入额度：只在状态变化，或距上次记录超过 10 分钟时才更新
        const touch = old.state !== state || now - (old.lastSeenAt || 0) > 10 * 60 * 1000;
        await saveMeta(env, b.deviceId, {
            state,
            ...(touch ? { lastSeenAt: now } : {}),
            subscriptionId: b.subscriptionId || '',
            activeMsg: !!b.activeMsg,
            activeInterval: Math.max(1, Number(b.activeInterval) || 5),
            nextFireAt: Number(b.nextFireAt) || 0,
            pushNotify: b.pushNotify !== false,
            name: b.name || undefined
        });
        return json({ ok: true });
    } catch (e) {
        return json({ error: String(e) }, 500);
    }
};

// ── /api/sync-load ──（pendingOnly=1 时只返回离线消息，很轻）
const handleSyncLoad = async (url, env) => {
    const deviceId = url.searchParams.get('deviceId');
    if (!deviceId) return json({ error: 'missing deviceId' }, 400);
    const pendingOnly = url.searchParams.get('pendingOnly') === '1';
    try {
        let pendingMessages = (await kvGetJson(env, pendingKey(deviceId))) || [];
        if (pendingMessages.length) await env.CHAT_BACKUPS.delete(pendingKey(deviceId));
        if (pendingOnly) return json({ pendingMessages });

        const raw = await env.CHAT_BACKUPS.get(deviceId);
        if (!raw) return json({ pendingMessages });
        const data = JSON.parse(raw);
        // 兼容旧版：旧数据里可能还躺着 _pendingMessages
        if (Array.isArray(data._pendingMessages) && data._pendingMessages.length) {
            pendingMessages = pendingMessages.concat(data._pendingMessages);
            data._pendingMessages = [];
            await env.CHAT_BACKUPS.put(deviceId, JSON.stringify(data));
        }
        return json({ ...data, pendingMessages });
    } catch (e) {
        return json({ error: String(e) }, 500);
    }
};

// ── /api/push：日记/信件的延迟推送 ──
const handlePush = async (request, env) => {
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'invalid json' }, 400); }
    const { title, body: content, delayMinutes, subscriptionId } = body;
    if (!subscriptionId) return json({ error: 'missing subscriptionId' }, 400);
    if (!env.ONESIGNAL_APP_ID || !env.ONESIGNAL_REST_API_KEY) {
        return json({ error: 'server missing ONESIGNAL_APP_ID / ONESIGNAL_REST_API_KEY' }, 500);
    }
    const sendAfter = new Date(Date.now() + Math.max(1, delayMinutes || 1) * 60000).toISOString();
    try {
        const r = await sendOneSignalPush(env, { subscriptionId, title, content, sendAfter, siteUrl: env.SITE_URL || '' });
        const data = await r.json();
        return json(data, r.ok ? 200 : 500);
    } catch (e) {
        return json({ error: String(e) }, 500);
    }
};

// ── 回复保底：页面切后台时登记“预定回复”，到点页面没发就由这里代发推送 ──
const schedKey = (deviceId, id) => `sched:${deviceId}:${id}`;
const cancelKey = (deviceId, id) => `cancel:${deviceId}:${id}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 实际发送：先推送（最重要），再尽力把内容存给下次打开 App 时补进聊天记录
const deliverReply = async (env, s) => {
    const lines = (s.lines || []).filter(Boolean).slice(0, 5);
    if (!s.subscriptionId || !lines.length) return false;
    let any = false, last = null;
    for (let i = 0; i < lines.length; i++) {
        if (i > 0) await sleep(1500);
        const res = await pushResult(env, {
            subscriptionId: s.subscriptionId, title: s.title || '新消息', content: lines[i], siteUrl: env.SITE_URL || ''
        });
        last = res;
        if (res.ok) any = true;
    }
    try { // 以下全是“尽力而为”：KV 额度用完时也不能影响上面的弹窗
        const base = Date.now();
        const pending = (await kvGetJson(env, pendingKey(s.deviceId))) || [];
        lines.forEach((line, i) => pending.push({
            id: 'rp_' + s.id + '_' + i, type: 'text', content: line, timestamp: base + i * 1500
        }));
        await env.CHAT_BACKUPS.put(pendingKey(s.deviceId), JSON.stringify(pending.slice(-50)));
    } catch (e) { console.warn('[reply] 保存离线消息失败（可能是 KV 写入额度用完）', e); }
    // 只有测试或失败时才写诊断记录，省写入额度
    if (!any || String(s.id).startsWith('test_')) {
        try {
            await env.CHAT_BACKUPS.put('diag:' + s.deviceId, JSON.stringify({
                id: s.id, at: Date.now(), ok: any, status: last && last.status,
                detail: last && !last.ok ? JSON.stringify(last.data).slice(0, 200) : undefined
            }), { expirationTtl: 86400 });
        } catch (e) {}
    }
    return any;
};

// 长延迟（交给定时任务）才会走到这里：从 KV 取出记录并“认领”
const fireScheduledReply = async (env, key) => {
    const s = await kvGetJson(env, key);
    if (!s) return false;                    // 已被撤销或已发送
    await env.CHAT_BACKUPS.delete(key);
    return deliverReply(env, s);
};

const handleReplySchedule = async (request, env, ctx) => {
    let b;
    try { b = await request.json(); } catch (e) { return json({ error: 'invalid json' }, 400); }
    if (!b.deviceId || !b.id || !b.subscriptionId || !Array.isArray(b.lines) || !b.lines.length) {
        return json({ error: 'missing fields' }, 400);
    }
    // 优先用相对时间 inMs（不受手机时钟快慢影响）；兼容旧的绝对时间 fireAt
    const fireAt = b.inMs != null ? Date.now() + Math.max(0, Number(b.inMs) || 0)
                                  : (Number(b.fireAt) || (Date.now() + 8000));
    const key = schedKey(b.deviceId, b.id);
    // 撤销请求比登记请求先到的情况（网络乱序）：不再登记
    if (memCancel.has(key) || await kvGetSafe(env, cancelKey(b.deviceId, b.id))) return json({ ok: true, cancelled: true });
    const record = {
        deviceId: b.deviceId, id: b.id, subscriptionId: b.subscriptionId,
        title: String(b.title || '新消息').slice(0, 60),
        lines: b.lines.slice(0, 3).map((x) => String(x).slice(0, 300)), fireAt
    };
    const wait = fireAt - Date.now();
    if (wait <= 20000) {
        // 短延迟：响应返回后继续等到点（waitUntil 最多约 30 秒，含逐条发送的间隔）。全程不写 KV。
        const token = { cancelled: false };
        memSched.set(key, token);
        ctx.waitUntil((async () => {
            try {
                if (wait > 0) await sleep(wait);
                if (token.cancelled) return;
                if (await kvGetSafe(env, cancelKey(b.deviceId, b.id))) return; // 别的实例收到的撤销
                await deliverReply(env, record);
            } catch (e) { console.warn('[reply] 失败', e); }
            finally { memSched.delete(key); }
        })());
        return json({ ok: true, fireAt, mode: 'fast' });
    }
    // 长延迟：存进 KV，交给每分钟的定时任务
    await env.CHAT_BACKUPS.put(key, JSON.stringify(record), { expirationTtl: 3600 });
    return json({ ok: true, fireAt, mode: 'cron' });
};

const handleDiag = async (url, env) => {
    const id = url.searchParams.get('deviceId');
    if (!id) return json({ error: 'missing deviceId' }, 400);
    return json((await kvGetJson(env, 'diag:' + id)) || {});
};

const handleReplyCancel = async (request, env) => {
    let b;
    try { b = await request.json(); } catch (e) { return json({ error: 'invalid json' }, 400); }
    if (!b.deviceId || !b.id) return json({ error: 'missing fields' }, 400);
    const key = schedKey(b.deviceId, b.id);
    const tok = memSched.get(key);
    if (tok) { tok.cancelled = true; return json({ ok: true }); }          // 同一实例里：直接标记，不写 KV
    markMemCancel(key);                                                      // 乱序：登记还没到
    if (await kvGetSafe(env, key)) { try { await env.CHAT_BACKUPS.delete(key); } catch (e) {} }
    else { try { await env.CHAT_BACKUPS.put(cancelKey(b.deviceId, b.id), '1', { expirationTtl: 120 }); } catch (e) {} } // 可能在别的实例里等着
    return json({ ok: true });
};

const handleTestPush = async (request, env) => {
    let b;
    try { b = await request.json(); } catch (e) { return json({ error: 'invalid json' }, 400); }
    if (!b.subscriptionId) return json({ error: 'missing subscriptionId' }, 400);
    if (!env.ONESIGNAL_APP_ID || !env.ONESIGNAL_REST_API_KEY) {
        const missing = ['ONESIGNAL_APP_ID', 'ONESIGNAL_REST_API_KEY'].filter((k) => !env[k]);
        return json({ error: 'Worker 缺少变量：' + missing.join('、') + '（变量名必须完全一致，区分大小写）' }, 500);
    }
    const res = await pushResult(env, {
        subscriptionId: b.subscriptionId, title: String(b.title || '测试').slice(0, 60),
        content: String(b.body || '测试推送').slice(0, 200), siteUrl: env.SITE_URL || ''
    });
    return json({ ok: res.ok, status: res.status, detail: res.data }, res.ok ? 200 : 502);
};



const runDueReplies = async (env) => {
    let cursor, fired = 0;
    do {
        const page = await env.CHAT_BACKUPS.list({ prefix: 'sched:', cursor });
        cursor = page.list_complete ? undefined : page.cursor;
        for (const k of page.keys) {
            try {
                const s = await kvGetJson(env, k.name);
                if (s && s.fireAt <= Date.now() && await fireScheduledReply(env, k.name)) fired++;
            } catch (e) { console.warn('[reply] 定时补发失败', k.name, e); }
        }
    } while (cursor);
    return fired;
};

// ── 定时任务（建议每分钟）：给已切到后台/长时间没打开的设备发主动消息 ──
const VISIBLE_STALE_MS = 40 * 60 * 1000; // 前台心跳每 15 分钟一次，超过 40 分钟没动静视为页面已死

const runProactiveCheck = async (env) => {
    if (!env.ONESIGNAL_APP_ID || !env.ONESIGNAL_REST_API_KEY) {
        console.warn('[scheduled] 缺少 ONESIGNAL 配置，跳过');
        return { checked: 0, sent: 0 };
    }
    try { await runDueReplies(env); } catch (e) { console.warn('[scheduled] 补发回复出错', e); }
    const siteUrl = env.SITE_URL || '';
    const graceMs = Math.max(10, Number(env.HIDDEN_GRACE_SECONDS) || 60) * 1000;
    const now = Date.now();
    let checked = 0, sent = 0, cursor;
    do {
        const page = await env.CHAT_BACKUPS.list({ prefix: 'meta:', cursor });
        cursor = page.list_complete ? undefined : page.cursor;
        for (const k of page.keys) {
            let m;
            try { m = await kvGetJson(env, k.name); } catch (e) { continue; }
            checked++;
            if (!m || !m.activeMsg || m.pushNotify === false || !m.subscriptionId) continue;

            const lastSeen = m.lastSeenAt || 0;
            if (m.state === 'visible' && now - lastSeen < VISIBLE_STALE_MS) continue; // 人在前台，页面自己会发
            if (m.state === 'hidden' && now - lastSeen < graceMs) continue;           // 刚切后台，给页面一点缓冲

            const gapMs = Math.max(1, Number(m.activeInterval) || 5) * 60000;
            // 页面还活着时会自己准点发，并立刻上报新的 nextFireAt；超过 20 秒没更新才由这里代发
            const due = Math.max(m.nextFireAt ? m.nextFireAt + 20000 : 0, (m.lastPushAt || 0) + gapMs);
            if (now < due) continue;

            const pool = m.pool || [];
            if (!pool.length) continue;
            const line = pool[Math.floor(Math.random() * pool.length)];

            const res = await pushResult(env, { subscriptionId: m.subscriptionId, title: m.name || '新消息', content: line, siteUrl });
            if (!res.ok) {
                m.lastError = { at: now, status: res.status, detail: JSON.stringify(res.data).slice(0, 300) };
                await env.CHAT_BACKUPS.put(k.name, JSON.stringify(m));
                continue;
            }
            delete m.lastError;
            sent++;

            const deviceId = k.name.slice('meta:'.length);
            m.lastPushAt = now;
            m.nextFireAt = now + gapMs;
            await env.CHAT_BACKUPS.put(k.name, JSON.stringify(m));

            const pending = (await kvGetJson(env, pendingKey(deviceId))) || [];
            pending.push({ id: 'srv_' + now + '_' + Math.random().toString(36).slice(2, 6), type: 'text', content: line, timestamp: now });
            await env.CHAT_BACKUPS.put(pendingKey(deviceId), JSON.stringify(pending.slice(-50)));
        }
    } while (cursor);
    return { checked, sent };
};

const BEACON_PATHS = new Set(['/api/heartbeat', '/api/reply-schedule']);

export default {
    async scheduled(event, env, ctx) {
        ctx.waitUntil(runProactiveCheck(env));
    },

    async fetch(request, env, ctx) {
        try { return await handleRequest(request, env, ctx); }
        catch (e) {
            const msg = String((e && e.message) || e);
            const hint = /limit|quota|429/i.test(msg) ? '（Cloudflare KV 今日写入额度可能已用完，次日 UTC 0 点恢复）' : '';
            return json({ error: msg + hint }, 500);
        }
    }
};

async function handleRequest(request, env, ctx) {
    {
        const url = new URL(request.url);
        if (request.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
        if (url.pathname === '/' || url.pathname === '/ping') {
            // 只显示“有没有配置”，不会泄露任何值，方便检查变量是否真的生效
            return json({
                ok: true, message: 'lorstar0121 relay worker is running', version: 2,
                config: {
                    ONESIGNAL_APP_ID: !!env.ONESIGNAL_APP_ID,
                    ONESIGNAL_REST_API_KEY: !!env.ONESIGNAL_REST_API_KEY,
                    RELAY_SECRET: !!env.RELAY_SECRET,
                    CHAT_BACKUPS_KV: !!env.CHAT_BACKUPS,
                    SITE_URL: env.SITE_URL || null
                }
            });
        }
        let authed = checkSecret(request, env);
        // 页面切后台时用 sendBeacon 发送：它不能带自定义请求头，所以这几个接口也认请求内容里的 _secret
        if (!authed && request.method === 'POST' && BEACON_PATHS.has(url.pathname) && env.RELAY_SECRET) {
            try { const b = await request.clone().json(); authed = b && b._secret === env.RELAY_SECRET; } catch (e) {}
        }
        if (!authed) return json({ error: 'wrong or missing X-Relay-Secret' }, 401);

        if (url.pathname === '/api/sync-save' && request.method === 'POST') return handleSyncSave(request, env);
        if (url.pathname === '/api/heartbeat' && request.method === 'POST') return handleHeartbeat(request, env);
        if (url.pathname === '/api/reply-schedule' && request.method === 'POST') return handleReplySchedule(request, env, ctx);
        if (url.pathname === '/api/diag' && request.method === 'GET') return handleDiag(url, env);
        if (url.pathname === '/api/test-push' && request.method === 'POST') return handleTestPush(request, env);
        if (url.pathname === '/api/reply-cancel' && request.method === 'POST') return handleReplyCancel(request, env);
        if (url.pathname === '/api/sync-load' && request.method === 'GET') return handleSyncLoad(url, env);
        if (url.pathname === '/api/push' && request.method === 'POST') return handlePush(request, env);
        if (url.pathname === '/run-now') return json({ ok: true, ...(await runProactiveCheck(env)) });

        return json({ error: 'not found' }, 404);
    }
};
