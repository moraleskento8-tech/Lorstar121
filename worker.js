// worker.js —— 云备份 + 离线主动推送（v2）
// 与旧版的区别：
//  1. 新增 /api/heartbeat：页面切后台的瞬间告诉 Worker“我走了”以及最新的主动消息设置，Worker 立刻知道该接手。
//  2. 主动消息间隔单位改为“分钟”（和网页设置一致；旧版当成了秒，导致间隔不对）。
//  3. 定时任务只读取很小的 meta:<设备ID>，不再解析整包聊天备份（带图片的大 JSON 很容易超出 Worker 的 CPU 限制而静默失败）。
//  4. 离线消息单独存在 pending:<设备ID>，不再和整包备份互相覆盖。
//  5. 推送加上高优先级和有效期。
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
        await saveMeta(env, b.deviceId, {
            state: b.state === 'hidden' ? 'hidden' : 'visible',
            lastSeenAt: now,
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

// ── 定时任务（建议每分钟）：给已切到后台/长时间没打开的设备发主动消息 ──
const VISIBLE_STALE_MS = 10 * 60 * 1000; // 前台心跳每 5 分钟一次，超过 10 分钟没动静视为页面已死

const runProactiveCheck = async (env) => {
    if (!env.ONESIGNAL_APP_ID || !env.ONESIGNAL_REST_API_KEY) {
        console.warn('[scheduled] 缺少 ONESIGNAL 配置，跳过');
        return { checked: 0, sent: 0 };
    }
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
            const due = Math.max(m.nextFireAt || 0, (m.lastPushAt || 0) + gapMs);
            if (now < due) continue;

            const pool = m.pool || [];
            if (!pool.length) continue;
            const line = pool[Math.floor(Math.random() * pool.length)];

            try {
                const r = await sendOneSignalPush(env, { subscriptionId: m.subscriptionId, title: m.name || '新消息', content: line, siteUrl });
                if (!r.ok) { console.warn('[scheduled] OneSignal 返回错误', r.status, await r.text()); continue; }
            } catch (e) {
                console.warn('[scheduled] 推送失败', k.name, e);
                continue;
            }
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

export default {
    async scheduled(event, env, ctx) {
        ctx.waitUntil(runProactiveCheck(env));
    },

    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (request.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
        if (url.pathname === '/' || url.pathname === '/ping') {
            return json({ ok: true, message: 'lorstar0121 relay worker is running', version: 2 });
        }
        if (!checkSecret(request, env)) return json({ error: 'wrong or missing X-Relay-Secret' }, 401);

        if (url.pathname === '/api/sync-save' && request.method === 'POST') return handleSyncSave(request, env);
        if (url.pathname === '/api/heartbeat' && request.method === 'POST') return handleHeartbeat(request, env);
        if (url.pathname === '/api/sync-load' && request.method === 'GET') return handleSyncLoad(url, env);
        if (url.pathname === '/api/push' && request.method === 'POST') return handlePush(request, env);
        if (url.pathname === '/run-now') return json({ ok: true, ...(await runProactiveCheck(env)) });

        return json({ error: 'not found' }, 404);
    }
};
