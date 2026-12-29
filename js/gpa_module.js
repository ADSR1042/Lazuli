// Lazuli GPA 独立模块：只读查表 + 插 DOM，绝不修改原插件的 loadScoreData / data-score / 在线同步
let gpaLookup = null;
let gpaConfig = null;
let gpaStatus = '未载入';

const GPA_REMOTE_VERSION = 'https://cdn.jsdelivr.net/gh/yoyococo1234/Lazuli@feat/gpa-columns/gpa_version.json';
const GPA_REMOTE_LOOKUP = 'https://cdn.jsdelivr.net/gh/yoyococo1234/Lazuli@feat/gpa-columns/gpa_lookup.json.gz';
const GPA_BUILTIN_VERSION = '2026-12-30';
const GPA_UPDATE_INTERVAL = 1000 * 60 * 60 * 24; // 24 小时最多检查一次

function gpaLookupUrl() {
    try {
        if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function') {
            return chrome.runtime.getURL('gpa_lookup.json.gz');
        }
    } catch (e) {}
    return 'gpa_lookup.json.gz';
}

function gpaB64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

function gpaBytesToB64(bytes) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
}

async function gpaDecodeGz(buf) {
    const ds = new DecompressionStream('gzip');
    const text = await new Response(new Blob([buf]).stream().pipeThrough(ds)).text();
    return JSON.parse(text);
}

// 后台静默更新：先读几十字节版本文件；仅当远端日期更新时才下载 gzip 查表并缓存
// 下载失败/超时一律静默保留内置表；缓存以 gzip base64 存储，仅约 1.53 MB 配额
function gpaCheckRemoteUpdate(force) {
    try {
        const now = Date.now();
        chrome.storage.local.get(['gpaVersion', 'gpaLastCheck'], (res) => {
            const lastCheck = Number(res && res.gpaLastCheck) || 0;
            if (!force && now - lastCheck < GPA_UPDATE_INTERVAL) return;
            chrome.storage.local.set({ gpaLastCheck: now });

            const c1 = typeof AbortController !== 'undefined' ? new AbortController() : null;
            const t1 = c1 ? setTimeout(() => c1.abort(), 8000) : null;
            const stop1 = () => { if (t1) clearTimeout(t1); };

            fetch(GPA_REMOTE_VERSION, { cache: 'no-store', signal: c1 && c1.signal })
                .then(r => { if (!r.ok) throw new Error('version HTTP ' + r.status); return r.json(); })
                .then(v => {
                    stop1();
                    const remote = String(v && v.updatedAt || '');
                    if (!remote || remote <= GPA_BUILTIN_VERSION) return;
                    if (remote === (res && res.gpaVersion)) return;
                    const c2 = typeof AbortController !== 'undefined' ? new AbortController() : null;
                    const t2 = c2 ? setTimeout(() => c2.abort(), 20000) : null;
                    fetch(GPA_REMOTE_LOOKUP, { cache: 'no-store', signal: c2 && c2.signal })
                        .then(r => { if (!r.ok) throw new Error('lookup HTTP ' + r.status); return r.arrayBuffer(); })
                        .then(async (buf) => {
                            const data = await gpaDecodeGz(buf);
                            if (t2) clearTimeout(t2);
                            if (!data || !data.codeGpa || Object.keys(data.codeGpa).length < 1000) throw new Error('invalid lookup');
                            chrome.storage.local.set({ gpaVersion: remote, gpaLookupCacheGz: gpaBytesToB64(new Uint8Array(buf)) }, () => {
                                console.info('[lazuli-gpa] 远端均绩表已更新至', remote);
                            });
                        })
                        .catch(e => { if (t2) clearTimeout(t2); console.warn('[lazuli-gpa] remote lookup failed', e); });
                })
                .catch(e => { stop1(); console.warn('[lazuli-gpa] version check failed', e); });
        });
    } catch (e) {}
}

// 优先用 gzip 缓存的新版查表，否则读包内 gzip；无论如何先触发后台版本检查
function loadGpaLookup(done) {
    if (gpaLookup) { done && done(); return; }
    gpaStatus = '载入中';
    const repaint = () => {};
    const apply = (data) => { gpaLookup = data; gpaStatus = '已载入'; repaint(); done && done(); };
    const fail = (e) => { gpaStatus = '失败:' + String(e && e.message || e).slice(0, 40); repaint(); console.warn('[lazuli-gpa] load failed', e); };
    const loadBuiltin = () => {
        fetch(gpaLookupUrl()).then(r => {
            if (!r.ok) throw new Error('gpa lookup HTTP ' + r.status);
            return r.arrayBuffer();
        }).then(gpaDecodeGz).then(apply).catch(fail);
    };
    chrome.storage.local.get('gpaLookupCacheGz', (res) => {
        const b64 = res && res.gpaLookupCacheGz;
        if (b64) {
            gpaDecodeGz(gpaB64ToBytes(b64)).then(apply).catch(loadBuiltin);
        } else {
            loadBuiltin();
        }
        gpaCheckRemoteUpdate(false);
    });
}

function gpaNormName(s) {
    if (!s) return '';
    return String(s).normalize('NFKC').replace(/[\s（）()\[\]【】·・\-—–]+/g, '').toLowerCase();
}

function gpaReadHeading(headingEl) {
    const hText = (headingEl.textContent || '').replace(/\s+/g, ' ');
    const name = ((headingEl.querySelector('.kcmc a') || {}).textContent || '').trim()
        || (hText.split(/[（(]/)[1] || '').split(/[）)]/)[0] || '';
    const codeMatch = /([A-Z]{2,}\d+[A-Z0-9]*|(?:\d{6,8}))\s*[（(]([A-Za-z0-9]+)[）)]/.exec(hText)
        || /([A-Z]{2,}\d+[A-Z0-9]*|(?:\d{6,8}))/.exec(hText);
    const code = codeMatch ? codeMatch[1] : '';
    const oldCode = codeMatch && codeMatch[2] ? codeMatch[2] : '';
    return { code, oldCode, name, normName: gpaNormName(name) };
}

// 课程均绩：优先双码精确，歧义用蓝条课程名在 choices 中选
function gpaCourseAvg(info) {
    if (!gpaLookup) return null;
    const entries = [info.code, info.oldCode].filter(Boolean)
        .map(c => gpaLookup.codeGpa[c]).filter(Boolean);
    for (const e of entries) {
        if (!e.ambiguous) return e.avgGpa;
        const hit = (e.choices || []).find(x => gpaNormName(x.name) === info.normName);
        if (hit) return hit.avgGpa;
    }
    const byName = gpaLookup.headingGpa[info.normName];
    return byName ? byName.avgGpa : null;
}

// 老师×课程均绩：按查老师 tid 查离线算好的课程表
function gpaTeacherAvg(tid, info, courseName) {
    if (!gpaLookup || !tid) return null;
    const m = gpaLookup.teacherCourse[String(tid)];
    if (!m) return null;
    return m[gpaNormName(courseName || info.name)] || m[info.code] || null;
}

// 把顶部蓝条开关渲染出来（挂在 #topButton 所在 .navbar-header，稳定不被 AJAX 冲掉）
function renderGpaToolbar() {
    const header = document.querySelector('.navbar-header');
    if (!header || header.querySelector('.lazuli-gpa-toolbar')) return;
    const box = document.createElement('span');
    box.className = 'lazuli-gpa-toolbar';
    box.style.cssText = 'display:inline-flex;align-items:center;gap:6px;margin-left:14px;vertical-align:middle;font-size:12px;';
    header.appendChild(box);
    const paint = () => {
        const states = [
            ['showCourseGpa', '课程均绩'],
            ['showTeacherGpa', '老师均绩'],
        ];
        box.innerHTML = states.map(([key, label]) => {
            const on = Boolean(gpaConfig && gpaConfig[key]);
            const style = `cursor:pointer;border:1px solid ${on ? '#7ee0a0' : 'rgba(255,255,255,.35)'};border-radius:4px;padding:2px 8px;background:${on ? 'rgba(126,224,160,.22)' : 'transparent'};color:${on ? '#b7f5cf' : '#c8d6e5'};font-size:12px;font-weight:${on ? '600' : '400'};`;
            return `<button type="button" class="lazuli-gpa-btn" data-key="${key}" style="${style}">${label} ${on ? '✓ 已开' : '○ 关'}</button>`;
        }).join('');
        box.querySelectorAll('.lazuli-gpa-btn').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.preventDefault(); e.stopPropagation();
                const key = btn.getAttribute('data-key');
                if (!gpaConfig) gpaConfig = {};
                gpaConfig[key] = !gpaConfig[key];
                chrome.storage.local.set({ config: gpaConfig });
                paint();
                if (gpaConfig[key]) {
                    if (!gpaLookup) loadGpaLookup(() => applyGpaToPage());
                    else applyGpaToPage();
                    gpaCheckRemoteUpdate(true);
                } else {
                    clearGpaFromPage();
                }
            });
        });
    };
    paint();
}

function clearGpaFromPage() {
    document.querySelectorAll('.lazuli-course-gpa').forEach(e => e.remove());
    document.querySelectorAll('th.lazuli-gpa-th, td.lazuli-gpa-td').forEach(e => e.remove());
}

// 只在页面已有评分列旁边插均绩；不触碰 data-score / loadScoreData
function applyGpaToPage() {
    if (!gpaLookup || !gpaConfig) return;
    document.querySelectorAll('.panel-heading.kc_head').forEach((headingEl) => {
        const info = gpaReadHeading(headingEl);
        if (gpaConfig.showCourseGpa) {
            let badge = headingEl.querySelector('.lazuli-course-gpa');
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'lazuli-course-gpa';
                badge.style.cssText = 'margin-left:10px;font-size:12px;font-weight:600;';
                (headingEl.querySelector('.panel-title') || headingEl).appendChild(badge);
            }
            const avg = gpaCourseAvg(info);
            badge.textContent = avg != null ? `课程均绩 ${Number(avg).toFixed(2)}` : '课程均绩 N/A';
            badge.style.color = avg != null ? '#1f9140' : '#999';
        }
        // 老师×课程均绩列：跟随评分列（th 文本 == '评分'）
        const panel = headingEl.closest('.panel');
        if (!panel) return;
        const table = panel.querySelector('table');
        if (!table) return;
        const thead = table.querySelector('thead tr');
        let scoreIdx = -1;
        if (thead) {
            Array.from(thead.querySelectorAll('th')).forEach((th, i) => {
                if ((th.textContent || '').trim() === '评分') scoreIdx = i;
            });
        }
        if (scoreIdx < 0) return;
        let gpaTh = table.querySelector('th.lazuli-gpa-th');
        if (gpaConfig.showTeacherGpa) {
            if (!gpaTh) {
                gpaTh = document.createElement('th');
                gpaTh.className = 'lazuli-gpa-th';
                gpaTh.width = '6%';
                gpaTh.textContent = '均绩';
                thead.querySelectorAll('th')[scoreIdx].after(gpaTh);
            }
            const rows = table.querySelectorAll('tbody tr');
            rows.forEach((tr) => {
                if (!tr.id) return;
                // tbody 首列是隐藏的教学班号，索引与 thead 错位；直接按评分链接定位
                const tds = Array.from(tr.querySelectorAll('td'));
                const scoreTd = tds.find(td => td.querySelector('a[href*="/teacher/"]'));
                if (!scoreTd) return;
                let gpaTd = tr.querySelector('td.lazuli-gpa-td');
                if (!gpaTd) {
                    gpaTd = document.createElement('td');
                    gpaTd.className = 'lazuli-gpa-td';
                    scoreTd.after(gpaTd);
                }
                // 老师 tid 从评分列链接 href 取 /teacher/<tid>
                const links = scoreTd.querySelectorAll('a[href*="/teacher/"]');
                const tids = Array.from(links).map(a => (/teacher\/(\d+)/.exec(a.href) || [])[1]).filter(Boolean);
                const teacherTd = tds.indexOf(scoreTd) > 0 ? tds[tds.indexOf(scoreTd) - 1] : scoreTd;
                const teacherNames = Array.from((teacherTd.querySelectorAll('a')))
                    .map(a => (a.textContent || '').trim()).filter(Boolean);
                if (tids.length) {
                    gpaTd.innerHTML = tids.map((tid, i) => {
                        const g = gpaTeacherAvg(tid, info, teacherNames[i] || info.name);
                        return g ? `${g}<br>` : 'N/A<br>';
                    }).join('');
                } else {
                    gpaTd.innerHTML = 'N/A';
                }
            });
        } else if (gpaTh) {
            gpaTh.remove();
            table.querySelectorAll('td.lazuli-gpa-td').forEach(e => e.remove());
        }
    });
}

// 启动：等原插件就绪后挂工具栏 + 注册轻量轮询（仅在开关打开时生效）
function startGpaModule() {
    const active = () => gpaConfig && (gpaConfig.showCourseGpa || gpaConfig.showTeacherGpa);
    $(document).ready(() => {
        try {
            chrome.storage.local.get('config', (res) => {
                gpaConfig = (res && res.config) || {};
                gpaStatus = '配置已读';
                renderGpaToolbar();
                // 开关全关时零查表开销，但后台仍可静默检查远端新版（24h 节流）
                gpaCheckRemoteUpdate(false);
                if (active()) loadGpaLookup(() => applyGpaToPage());
                setInterval(() => { if (active() && gpaLookup) applyGpaToPage(); }, 600);
            });
        } catch (e) {
            gpaStatus = '配置异常';
            renderGpaToolbar();
        }
    });
}
startGpaModule();
