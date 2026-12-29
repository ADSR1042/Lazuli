const defaultConfig = {
    enableDataExpirationReminders: true,
    scoreDataExpirationTime: 1000 * 60 * 60 * 24 * 7, //7天
    scoreDateUrl: 'https://chalaoshi.xhuya.cn/api/v2/teachers',
    scoreDataUpdateMethod: 'online',
    chaLaoShiUrl: 'https://chalaoshi.xhuya.cn',
    showCourseGpa: false,
    showTeacherGpa: false,
    gpaDataUrl: 'https://github.com/yoyococo1234/Lazuli/releases/download/gpa-data-20261229/gpa_data.json.gz',
};



/**
 * 插件配置相关
 */
async function loadConfig() {

    //设置页加载时需要先加载配置
    let config = await loadExtensionStorage('config');
    console.log('配置', config);
    //校验config是否为空对象
    if (!config || Object.keys(config).length === 0) {
        //如果为空对象 使用默认配置 并丢出警告
        console.warn('配置为空对象 使用默认配置');
        //并写入
        await saveExtensionStorage('config', defaultConfig);
        return defaultConfig;
    }

    let configValid = true;
    //校验config是否有缺失属性
    for (let key in defaultConfig) {
        if (!(key in config)) {
            console.warn('配置缺失属性', key);
            config[key] = defaultConfig[key];
            configValid = false;
        }
    }
    // 旧版本默认的查老师链接域名已无法访问，迁移到可用的镜像站
    if (config.chaLaoShiUrl === 'https://chalaoshi.click') {
        config.chaLaoShiUrl = defaultConfig.chaLaoShiUrl;
        configValid = false;
    }
    if (config.scoreDateUrl === 'https://cha-lao-shi.2467656.xyz/') {
        config.scoreDateUrl = defaultConfig.scoreDateUrl;
        configValid = false;
    }
    for (const key of ['showCourseGpa', 'showTeacherGpa']) {
        if (typeof config[key] !== 'boolean') {
            config[key] = defaultConfig[key];
            configValid = false;
        }
    }
    if (typeof config.gpaDataUrl !== 'string') {
        config.gpaDataUrl = defaultConfig.gpaDataUrl;
        configValid = false;
    }
    if (!configValid) {
        await saveExtensionStorage('config', config);
    }
    return config;

}


/**
 * 插件缓存读写相关
 */
async function loadExtensionStorage(key) {
    return new Promise((resolve, reject) => {
        chrome.storage.local.get(key, (result) => {
            //如果result是空对象
            if (Object.keys(result).length === 0) {
                resolve(null);
                return;
            }
            resolve(result[key]);
        });
    });
}

async function saveExtensionStorage(key, data) {
    return new Promise((resolve, reject) => {
        chrome.storage.local.set({ [key]: data }, () => {
            resolve();
        });
    });
}

/**
 * 数据获取与校验相关
 */

function checkScoreData(data) {
    //data是一个对象 必须要有colleges和teachers两个属性
    if (!data || !data.colleges || !data.teachers) {
        return false;
    }
    //检查colleges是否是数组 
    if (!Array.isArray(data.colleges)) {
        return false;
    }
    //遍历colleges 检查每一个元素是否是对象 且对象包含id和name两个属性
    for (let college of data.colleges) {
        if (!college || !('id' in college) || !('name' in college)) {
            return false;
        }
    }
    //检查teachers是否是数组
    if (!Array.isArray(data.teachers)) {
        return false;
    }
    //遍历teachers 检查每一个元素是否是对象 且对象包含hot id name rate py sx xy
    for (let teacher of data.teachers) {
        if (!teacher || !('hot' in teacher) || !('id' in teacher) || !('name' in teacher) || !('rate' in teacher) || !('py' in teacher) || !('sx' in teacher) || !('xy' in teacher)) {
            return false;
        }
    }
    return true;
}

async function fetchScoreData(url) {
    try {
        // 查老师 Pro 镜像：分页限速拉取，并转成插件原有的 colleges/teachers 格式
        if (url.includes('chalaoshi.xhuya.cn/api/v2/teachers')) {
            return await fetchMirrorScoreData(url);
        }
        const response = await fetch(url, {
            method: 'GET',
        });
        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }
        const data = await response.json();
        return data;
    } catch (error) {
        console.error('Error fetching score data:', error);
        return null;
    }
}

async function fetchMirrorScoreData(url) {
    const base = url.split('?')[0];
    const limit = 100;
    const delay = 350;
    // 断点续传：读取上一次未完成的中间结果
    let partial = await loadExtensionStorage('mirror-sync-partial');
    let colleges = partial && Array.isArray(partial.colleges) ? partial.colleges : [];
    let teachers = partial && Array.isArray(partial.teachers) ? partial.teachers : [];
    let collegeIds = new Map(colleges.map((c) => [c.name, c.id]));
    let offset = partial && Number.isFinite(Number(partial.offset)) ? Number(partial.offset) : 0;
    while (true) {
        let page = null;
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                const response = await fetch(`${base}?limit=${limit}&offset=${offset}`, { method: 'GET' });
                if (response.status === 429) throw new Error('rate limited');
                if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
                page = await response.json();
                break;
            } catch (e) {
                console.warn('镜像分页获取失败，稍后重试', offset, e);
                await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
            }
        }
        if (!page) {
            // 保存进度，下次打开选课页时从当前 offset 继续
            await saveExtensionStorage('mirror-sync-partial', { colleges, teachers, offset });
            return null;
        }
        const rows = page.teachers || [];
        for (const t of rows) {
            const college = t.college || '';
            if (college && !collegeIds.has(college)) {
                collegeIds.set(college, colleges.length + 1);
                colleges.push({ id: colleges.length + 1, name: college });
            }
            const py = t.namePinyin || '';
            teachers.push({
                id: Number(t.tid),
                name: t.name,
                py,
                sx: '',
                xy: collegeIds.get(college) || 0,
                hot: Number(t.ratingCount || 0),
                rate: (t.score && t.score !== 'N/A') ? String(t.score) : 'N/A',
            });
        }
        offset += limit;
        if (!page.hasMore || rows.length === 0) {
            await saveExtensionStorage('mirror-sync-partial', null);
    return { colleges, teachers };
}

// ---------- GPA dataset (course avgGpa + teacher-by-course gpa) ----------
function gpaNorm(s) {
    if (!s) return '';
    return String(s).normalize('NFKC').replace(/[\s（）()\[\]【】·・\-—–]+/g, '').toLowerCase();
}

function parseXskcdm(xskcdm, kcdm) {
    const s = String(xskcdm || '');
    const m = /^\s*([A-Za-z0-9]+)\s*[（(]([A-Za-z0-9]+)\s*[）)]/.exec(s);
    if (m) return [...new Set([m[1], m[2]])];
    const only = s.replace(/[（(].*$/, '').trim();
    return [...new Set([kcdm, only].filter(Boolean).map(String))];
}

// gpaData: { courses, codeIndex, nameIndex, teacherGpa }
// row: { kcdm, xskcdm, kcmc, college?, credits? }
// 返回 { course, avgGpa, confidence, reason }
function matchCourseGpa(gpaData, row) {
    if (!gpaData || !gpaData.courses) return null;
    const codes = parseXskcdm(row.xskcdm, row.kcdm);
    const name = gpaNorm(row.kcmc);
    const college = gpaNorm(row.college);
    const credits = row.credits;
    const sets = codes.map(c => new Set(gpaData.codeIndex?.[c] || []));
    const inter = sets.length > 1 && sets.every(s => s.size)
        ? [...sets[0]].filter(id => sets.every(s => s.has(id))) : [];
    const union = [...new Set(sets.flatMap(s => [...s]))];
    let cand = null, conf = 'none', reason = 'no_candidate';
    if (inter.length === 1) {
        cand = inter[0]; conf = 'high'; reason = 'dual_code_intersection';
    } else {
        const scores = new Map();
        const add = (id, sc) => scores.set(id, (scores.get(id) || 0) + sc);
        for (const id of union) {
            const c = gpaData.courses[id];
            if (!c) continue;
            let sc = 0;
            if (gpaNorm(c.name) === name) sc += 10;
            if (college && gpaNorm(c.college) === college) sc += 4;
            if (credits != null && c.credits != null) {
                try { sc += Math.abs(Number(credits) - Number(c.credits)) < 0.01 ? 3 : -5; } catch (e) {}
            }
            if (sc > 0) add(id, sc);
        }
        for (const id of (gpaData.nameIndex?.[name] || [])) add(id, 10);
        const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
        if (ranked.length) {
            const top = ranked[0], second = ranked[1] ? ranked[1][1] : 0;
            if (top[1] >= 10 && top[1] - second >= 4) {
                cand = top[0]; conf = 'medium'; reason = 'scored';
            } else { reason = 'ambiguous'; }
        }
    }
    const course = cand ? gpaData.courses[cand] : null;
    return { course, avgGpa: course ? course.avgGpa : null, confidence: conf, reason };
}

// 老师×课程均绩：按老师 tid 的 courses 表，匹配课程实体别名或课程名
function matchTeacherCourseGpa(gpaData, tid, course) {
    if (!gpaData || !course || !tid) return null;
    const list = gpaData.teacherGpa?.[String(tid)];
    if (!Array.isArray(list)) return null;
    const aliases = new Set([...(course.codes || []), course.code, course.oldCode].filter(Boolean));
    for (const tc of list) {
        if (aliases.has(tc.code) || gpaNorm(tc.name) === gpaNorm(course.name)) return tc;
    }
    return null;
}

async function fetchGpaData(url) {
    try {
        const response = await fetch(url, { method: 'GET' });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        let data;
        if (/\.gz(\?|$)/i.test(url) && typeof DecompressionStream === 'function') {
            const stream = response.body.pipeThrough(new DecompressionStream('gzip'));
            data = await new Response(stream).json();
        } else {
            data = await response.json();
        }
        if (!data || !data.courses || !data.codeIndex || !data.teacherGpa) return null;
        return data;
    } catch (e) {
        console.warn('[lazuli] gpa data fetch failed', e);
        return null;
    }
}
        // 每页间隔 350ms，避免触发镜像限流
        await new Promise((r) => setTimeout(r, delay));
    }
}

/**
 * 初始化
 */

/**
 * 初始化函数
 */

//插件初始化函数
async function initalExtension() {
    //检查缓存中 isinit 是否为true
    let isinit = await loadExtensionStorage('isinit');
    if (isinit) {
        console.log("插件已初始化")
        return;
    }
    //执行初始化逻辑

    //先检查一下有没有数据
    let dataAlready = await loadExtensionStorage('search-data')

    if (!dataAlready) {
        //加载json文件至chrome缓存 位置 /data/default.json
        // 使用fetch加载json文件
        const response = await fetch(chrome.runtime.getURL('/data/default.json'));
        const data = await response.json();
        //这里没做错误处理 请求自己本地的json如果还能出错那是真的🐂🍺

        //将json文件写入chrome缓存
        console.log('加载默认数据至chrome缓存', data);
        await saveExtensionStorage('search-data', data);
        await saveExtensionStorage('search-last-update', 0);
    }

    let configAlready = await loadExtensionStorage('config')
    if (!configAlready) {
        //然后写入插件配置项
        await saveExtensionStorage('config', defaultConfig);
    }
    await saveExtensionStorage('isinit', true);

}



/**
 * 其他函数
 */
function validateURL(url) {
    // const pattern = new RegExp('(https?|ftp|file)://[-A-Za-z0-9+&@#/%?=~_|!:,.;]+[-A-Za-z0-9+&@#/%=~_|]');
    // return pattern.test(url);
    try {
        new URL(url);
        return true;
    } catch (e) {
        return false;
    }
}
