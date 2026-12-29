// Lazuli GPA 独立模块：内置查表秒开 + 从查老师镜像自动增量更新，不碰原评分注入流程
let gpaLookup = null;
let gpaConfig = null;
const GPA_API = 'https://chalaoshi.xhuya.cn/api/v2';
const GPA_SYNC_INTERVAL = 1000 * 60 * 60 * 24 * 7; // 与老师评分一致：7 天
const GPA_TEACHER_CHUNK = 800;   // 每次打开选课页最多增量拉取 800 位老师，断点续传
const GPA_CONCURRENCY = 4;       // 小并发，避免触发镜像限流
const GPA_REQ_GAP = 150;         // 请求间隔 ms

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
    return JSON.parse(await new Response(new Blob([buf]).stream().pipeThrough(ds)).text());
}

async function gpaEncodeGz(obj) {
    const raw = new TextEncoder().encode(JSON.stringify(obj));
    const ds = new CompressionStream('gzip');
    const buf = await new Response(new Blob([raw]).stream().pipeThrough(ds)).arrayBuffer();
    return gpaBytesToB64(new Uint8Array(buf));
}

function gpaStorageGet(keys) {
    return new Promise((resolve) => chrome.storage.local.get(keys, resolve));
}
function gpaStorageSet(obj) {
    return new Promise((resolve) => chrome.storage.local.set(obj, resolve));
}

function gpaNormName(s) {
    if (!s) return '';
    return String(s).normalize('NFKC').replace(/[\s（）()\[\]【】·・\-—–]+/g, '').toLowerCase();
}

// ---------- 与离线 build_lookup.py 一致的查表构造 ----------
function gpaBuildCourseTables(courses) {
    const codeMap = new Map();
    const nameMap = {};
    for (const c of courses) {
        const cid = String(c.id);
        if (!c.name || c.avgGpa == null || c.avgGpa === 'N/A') continue;
        const rec = { cid, name: c.name, mainCode: c.code || '', avgGpa: c.avgGpa };
        nameMap[gpaNormName(c.name)] = { name: c.name, avgGpa: c.avgGpa, cid };
        const aliases = new Set([...(c.codes || []), c.code, c.oldCode].filter(Boolean));
        for (const code of aliases) {
            if (!codeMap.has(code)) codeMap.set(code, new Map());
            codeMap.get(code).set(cid, rec);
        }
    }
    const codeGpa = {};
    for (const [code, uniq] of codeMap) {
        if (uniq.size === 1) {
            codeGpa[code] = uniq.values().next().value;
        } else {
            const exact = Array.from(uniq.values()).filter(r => r.mainCode === code);
            if (exact.length === 1) {
                codeGpa[code] = exact[0];
            } else {
                codeGpa[code] = { ambiguous: true, choices: Array.from(uniq.values()) };
            }
        }
    }
    return { codeGpa, headingGpa: nameMap };
}

function gpaBuildTeacherMap(detail) {
    const m = {};
    for (const c of (detail.courses || [])) {
        const gpa = c.gpa;
        if (!gpa || gpa === 'N/A') continue;
        m[gpaNormName(c.name)] = gpa;
        if (c.code) m[c.code] = gpa;
    }
    return m;
}

async function gpaFetchJson(url, retries = 3) {
    for (let attempt = 0; attempt < retries; attempt++) {
        try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 15000);
            const r = await fetch(url, { signal: ctrl.signal });
            clearTimeout(timer);
            if (r.status === 429) throw new Error('rate limited');
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return await r.json();
        } catch (e) {
            if (attempt === retries - 1) throw e;
            await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
        }
    }
}

// ---------- 自动增量同步：与老师评分同样的 7 天过期检查，断点续传，绝不阻塞页面 ----------
let gpaSyncing = false;
async function gpaAutoSync() {
    if (gpaSyncing) return;
    gpaSyncing = true;
    try {
        const st = await gpaStorageGet(['gpaSyncTime', 'gpaCoursesSyncTime', 'gpaSyncCursor', 'gpaCoursesCacheGz', 'gpaTeacherOverlayGz', 'config']);
        const cfg = st.config || {};
        if (cfg.scoreDataUpdateMethod === 'manual') return;
        const now = Date.now();
        const last = Number(st.gpaSyncTime) || 0;
        const lastCourses = Number(st.gpaCoursesSyncTime) || 0;
        const coursesDue = !st.gpaCoursesCacheGz || now - lastCourses >= GPA_SYNC_INTERVAL;
        if (last && !coursesDue && now - last < GPA_SYNC_INTERVAL) return;

        // 阶段 1：课程均绩（89 页 × 60，约 30 秒）
        if (coursesDue) {
            const courses = [];
            for (let offset = 0; offset < 6000; offset += 60) {
                const page = await gpaFetchJson(`${GPA_API}/courses?limit=60&offset=${offset}`);
                const rows = page.courses || [];
                courses.push(...rows);
                if (!page.hasMore || rows.length === 0) break;
                await new Promise(r => setTimeout(r, 250));
            }
            if (courses.length > 1000) {
                const tables = gpaBuildCourseTables(courses);
                const gz = await gpaEncodeGz(tables);
                await gpaStorageSet({ gpaCoursesCacheGz: gz, gpaCoursesSyncTime: now });
                if (gpaLookup) {
                    gpaLookup.codeGpa = tables.codeGpa;
                    gpaLookup.headingGpa = tables.headingGpa;
                }
            }
        }

        // 阶段 2：老师×课程均绩（断点续传，每次最多 800 位，约 30 秒）
        const list = await gpaFetchJson(`${GPA_API}/teachers?limit=100&offset=0`);
        const total = Number(list.total) || 0;
        let cursor = Number(st.gpaSyncCursor) || 0;
        if (total > 0 && cursor < total) {
            // 拉取本轮要处理的 tid 列表
            const tids = [];
            for (let offset = cursor; offset < Math.min(total, cursor + GPA_TEACHER_CHUNK); offset += 100) {
                const page = await gpaFetchJson(`${GPA_API}/teachers?limit=100&offset=${offset}`);
                for (const t of (page.teachers || [])) tids.push(String(t.tid));
                await new Promise(r => setTimeout(r, 200));
            }
            const overlay = st.gpaTeacherOverlayGz ? await gpaDecodeGz(gpaB64ToBytes(st.gpaTeacherOverlayGz)) : {};
            let idx = 0;
            while (idx < tids.length) {
                const batch = tids.slice(idx, idx + GPA_CONCURRENCY);
                await Promise.all(batch.map(async (tid) => {
                    try {
                        const detail = await gpaFetchJson(`${GPA_API}/teachers/${tid}`, 2);
                        const m = gpaBuildTeacherMap(detail);
                        if (Object.keys(m).length) overlay[tid] = m;
                    } catch (e) {}
                }));
                idx += batch.length;
                cursor += batch.length;
                await new Promise(r => setTimeout(r, GPA_REQ_GAP));
                // 每 100 位保存一次进度
                if (idx % 100 === 0 || idx >= tids.length) {
                    try { await gpaStorageSet({ gpaSyncCursor: cursor, gpaTeacherOverlayGz: await gpaEncodeGz(overlay) }); } catch (e) {}
                }
            }
            if (gpaLookup) {
                gpaLookup.teacherCourse = Object.assign({}, gpaLookup.teacherCourse, overlay);
            }
        }
        if (total > 0 && cursor >= total) {
            await gpaStorageSet({ gpaSyncTime: now, gpaSyncCursor: 0, gpaTeacherOverlayGz: null });
        }
    } catch (e) {
        console.warn('[lazuli-gpa] 增量同步暂停，下次打开选课页续传', e);
    } finally {
        gpaSyncing = false;
    }
}

// ---------- 载入：内置 gzip 秒开，叠加已缓存的增量数据 ----------
function loadGpaLookup(done) {
    if (gpaLookup) { done && done(); return; }
    fetch(gpaLookupUrl()).then(r => {
        if (!r.ok) throw new Error('gpa lookup HTTP ' + r.status);
        return r.arrayBuffer();
    }).then(gpaDecodeGz).then(async (data) => {
        gpaLookup = data; // 先出页面，叠加缓存随后异步完成
        const st = await gpaStorageGet(['gpaCoursesCacheGz', 'gpaTeacherOverlayGz']);
        if (st.gpaCoursesCacheGz) {
            try {
                const fresh = await gpaDecodeGz(gpaB64ToBytes(st.gpaCoursesCacheGz));
                data.codeGpa = fresh.codeGpa;
                data.headingGpa = fresh.headingGpa;
            } catch (e) {}
        }
        if (st.gpaTeacherOverlayGz) {
            try {
                const overlay = await gpaDecodeGz(gpaB64ToBytes(st.gpaTeacherOverlayGz));
                data.teacherCourse = Object.assign({}, data.teacherCourse, overlay);
            } catch (e) {}
        }
        gpaLookup = data;
        done && done();
    }).catch(e => console.warn('[lazuli-gpa] load failed', e));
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

function gpaTeacherAvg(tid, info, courseName) {
    if (!gpaLookup || !tid) return null;
    const m = gpaLookup.teacherCourse[String(tid)];
    if (!m) return null;
    return m[gpaNormName(courseName || info.name)] || m[info.code] || null;
}

function renderGpaToolbar() {
    const header = document.querySelector('.navbar-header');
    if (!header || header.querySelector('.lazuli-gpa-toolbar')) return;
    const box = document.createElement('span');
    box.className = 'lazuli-gpa-toolbar';
    box.style.cssText = 'display:inline-flex;align-items:center;gap:6px;margin-left:14px;vertical-align:middle;font-size:12px;';
    header.appendChild(box);
    const paint = () => {
        const states = [['showCourseGpa', '课程均绩'], ['showTeacherGpa', '老师均绩']];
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
                const tds = Array.from(tr.querySelectorAll('td'));
                const scoreTd = tds.find(td => td.querySelector('a[href*="/teacher/"]'));
                if (!scoreTd) return;
                let gpaTd = tr.querySelector('td.lazuli-gpa-td');
                if (!gpaTd) {
                    gpaTd = document.createElement('td');
                    gpaTd.className = 'lazuli-gpa-td';
                    scoreTd.after(gpaTd);
                }
                const links = scoreTd.querySelectorAll('a[href*="/teacher/"]');
                const tids = Array.from(links).map(a => (/teacher\/(\d+)/.exec(a.href) || [])[1]).filter(Boolean);
                const teacherTd = tds.indexOf(scoreTd) > 0 ? tds[tds.indexOf(scoreTd) - 1] : scoreTd;
                const teacherNames = Array.from(teacherTd.querySelectorAll('a'))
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

// 启动：内置表先出页面；后台按 7 天过期检查从查老师镜像增量同步（与评分同一数据源）
function startGpaModule() {
    const active = () => gpaConfig && (gpaConfig.showCourseGpa || gpaConfig.showTeacherGpa);
    $(document).ready(() => {
        chrome.storage.local.get('config', (res) => {
            gpaConfig = (res && res.config) || {};
            renderGpaToolbar();
            setTimeout(() => {
                loadGpaLookup(() => { if (active()) applyGpaToPage(); });
                gpaAutoSync();
            }, 0);
            setInterval(() => { if (active() && gpaLookup) applyGpaToPage(); }, 600);
        });
    });
}
startGpaModule();
