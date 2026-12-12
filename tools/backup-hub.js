/* =============================================================
 *  efficiency-hub · 统一数据备份中心  (BackupHub v1.0)
 *  -------------------------------------------------------------
 *  集中管理本站点全部工具的数据备份 / 恢复 / 快照 / 体检。
 *  - 工具页：BackupHub.mount({id,name,icon})  注入悬浮入口
 *  - 导航页：自动在侧边栏挂载「数据备份」常驻入口
 *  所有工具同域（localStorage 共享），因此可跨工具全量备份。
 * ============================================================= */
(function () {
    'use strict';

    var VERSION = '1.8.4';
    var META_KEY = '__hub_meta_v1__';          // 记录每个 key 的最后写入时间
    var LAST_SNAP_KEY = '__hub_last_snap_v1__'; // 每日自动快照标记
    var ACT_KEY = '__hub_activity_v1__';        // 最近一次备份 / 同步的时间与项目
    var FP_KEY = '__hub_bkfp_v1__';             // 上次备份的内容指纹（判断「备份后是否有改动」）
    var IDB_NAME = 'efficiency_hub_backup';
    var IDB_STORE = 'snapshots';
    var MAX_SNAPSHOTS = 5;
    var QUOTA = 5 * 1024 * 1024;               // localStorage 常规上限 5MB
    var FORMAT = 'efficiency-hub-backup';

    /* ---- 每日自动快照：调度参数与状态 ----
       声明放在这里、而不是紧挨下面的函数，是因为 localStorage.setItem 的 hook 在本文件
       靠前的位置就装好了，之后任何一次写入都会调用 scheduleAutoSnapshot()。
       若这几个变量声明在下面，早期调用会读到 undefined：
       常量 undefined → Math.min(undefined, x) = NaN → setTimeout(fn, NaN) 当作 0ms，
       结果是「立刻封存」，正好退回 v1.8.1 要修掉的老行为。 */
    var AUTO_SNAP_IDLE_MS = 20000;      // 静默期：最后一次写入后 20s 无新写入才封存
    var AUTO_SNAP_MAX_WAIT_MS = 120000; // 兜底：自首次调度起最多等 2 分钟
    var autoSnapTimer = null, autoSnapDeadline = 0;

    /* ============ 模块清单：keys=精确键，prefixes=前缀键 ============ */
    var MANIFEST = [
        // ⚠️ exclude 里的 5 个键是 **CPA 工具页**借用的 hub_ 前缀键（高亮浮条 / 调色板），
        //   不是本导航页的设置。不排除的话，本条目（排 MANIFEST[0]）的 'hub_' 前缀
        //   会先于 cpa 条目把它们吃掉，备份里就归错模块了（L305 取第一个命中）。
        { id: 'hub', name: '工作台设置', icon: '⚙️', keys: [], prefixes: ['hub_'],
          exclude: ['hub_cpa', 'hub_deco_v1', 'hub_swatches_v1', 'hub_swatch_def_v1', 'hub_text_v1'],
          internal: true },
        { id: 'cpa', name: '考证学习进度', icon: '📚',
          // ★ 2026-10-10 与 index.html 的 MODULES 对齐（memory §8 缺口②）：
          //   原先只登记 5 个，其余 10 个靠运行时并集兜 —— 单独打开工具页（无 MODULES）
          //   时会掉进「未归类」。这里补齐，并把 hub_* 那几个「工具页借用 hub_ 前缀」的
          //   键也显式登记（否则会被排在前面的 hub 条目的 hub_ 前缀截胡）。
          keys: ['cpa_learning_data_v3', 'cpa_study_projects_v1', 'cpa_study_current_project_v1',
                 'cpa_appearance_v1', 'accCheck_v3_migrated',
                 'cpa_font_scale', 'cpa_sidebar_folded_v1', 'cpa_user_guide_v1',
                 'kp_outline_no_v1',
                 'hub_cpa', 'hub_deco_v1', 'hub_swatches_v1', 'hub_swatch_def_v1', 'hub_text_v1',
                 'accCheck_v3', 'accWrong_v3', 'accMods_v3', 'accPlan_v3'],
          prefixes: ['cpa_learning_data_v3_', 'cpa_study_', 'cpa_', 'hub_cpa_', 'accCheck_v3',
                     'accWrong_v3', 'accMods_v3', 'accPlan_v3'] },
        { id: 'studybk', name: '备考学习工作台', icon: '📐',
          keys: ['cpaMasteryTree_v1', 'cpaMasteryScore_v1', 'cpaMasterySub_v1',
                 'cpaTreeEditMode_v1', 'cpaTreeLv_v1', 'cpaScoreCols_v1'],
          prefixes: ['wb_bk_', 'cpaMastery', 'cpaTree', 'cpaScore'] },
        { id: 'work', name: '工作管理系统', icon: '🗂️',
          keys: ['workLogs', 'workTodos', 'workWeekly', 'workStaff', 'workCategories'] },
        { id: 'taskcal', name: '个人任务看板', icon: '📅',
          keys: ['personalTaskCalendar_v1', 'taskBoardProjects_v1', 'taskBoardTypes_v1'] },
        { id: 'diary', name: '日记', icon: '📝',
          keys: ['diary_app_data', 'diary_app_draft', 'diary_editor_font'] },
        { id: 'time', name: '时间统计', icon: '⏱️',
          keys: ['timeRecords', 'timeTodos', 'timeCategoriesV2', 'timeTimerState',
                 'timeTimerHistory', 'timeDoneFolded'] },
        { id: 'info', name: '信息研判', icon: '📡',
          keys: ['multi_info_records', 'info_categories'] },
        { id: 'reading', name: '阅读·思享', icon: '📖',
          keys: ['reading_think_system_v1'], prefixes: ['reading_think_'] },
        { id: 'life', name: '生活工作台', icon: '🏠',
          // organizer_* / storage_categories 原属已删除的 box（收纳盒）条目，
          //   2026-09-23 并入 life 时只写了注释、没落进 keys ⇒ 靠运行时并集兜。
          keys: ['wb_life_v1', 'organizer_items_v2', 'organizer_theme', 'storage_categories'],
          prefixes: ['wb_life_', 'organizer_', 'storage_'] },
        { id: 'star', name: '恒星时间管理法', icon: '🪐',
          keys: ['stellar_tag_system_v2', 'stellar_time_records'], prefixes: ['stellar_'] },
        { id: 'idle', name: '琐碎时间记录', icon: '🧩',
          keys: ['idleManagerData_v15'], prefixes: ['idleManagerData_'] },
        { id: 'idol', name: '偶像学习', icon: '🎯',
          keys: ['imitation_targets', 'good_habits', 'daily_checklist', 'bad_habits'] },
        { id: 'health', name: '健康管理', icon: '💪',
          keys: ['mySleepData', 'mySportData', 'myWeightData', 'myBpData',
                 'myWaterData', 'myDietData', 'healthFoodDB'] },
        { id: 'social', name: '人际交往与沟通', icon: '🤝',
          // ★ 与 index.html 的 MODULES 对齐（2026-09-18 审计）：comm_ 前缀只覆盖前三个，
          //   后面这些是同一工具的业务键，漏登记会让它们掉进「未归类」。
          keys: ['comm_daily', 'comm_week', 'comm_month', 'tool_dialog', 'tool_relation', 'tool_script',
                 'action_plan_data', 'action_categories', 'wisdom_data', 'if_then_plans', 'if_then_categories'],
          prefixes: ['comm_'] },
        { id: 'learning', name: '学习目标管理', icon: '🎯',
          // wb_goal / wb_ex 是「主键」，不带尾下划线 ⇒ 下面的 'wb_goal_' / 'wb_ex_' 前缀
          //   匹配不到它们（startswith('wb_goal_') 为 False）。必须精确登记。
          keys: ['wb_goal', 'wb_ex', 'wb_goal_seeded', 'wb_ex_seeded'],
          prefixes: ['wb_goal_db_', 'wb_goal_draft_', 'wb_goal_', 'wb_ex_'] },
        { id: 'previewer', name: '代码预览器', icon: '💻',
          keys: ['previewer_html', 'previewer_css', 'previewer_js'] },
        { id: 'travel', name: '旅行助手', icon: '🧭',
          keys: ['roam_last_tab'], prefixes: ['roam_assistant_', 'roam_'] },
        { id: 'chaomu', name: '朝暮计', icon: '🌅',
          // zmv_ / __zmq_：朝暮计的视图模式与压缩块（__zmq_<字节数>），
          //   键名不带 chaomuji_ 前缀，只靠前缀匹配会掉进「未归类」。
          keys: ['zmv_view_mode', '__zmq', 'chaomuji_diary_v1'],
          prefixes: ['chaomuji_', '__zmq_', 'zmv_'],
          exclude: ['chaomuji_backups_v1'] },   // 旧版自带备份仓，避免体积翻倍
        { id: 'team', name: '成员管理', icon: '👥', keys: ['teamMembers_v1'] }
    ];
    /* ★ 2026-09-23：删掉两条失效条目 ——
       · dream（梦想成真）：工具 2026-09-23 已从库删除，留个条目只会让备份面板出现空卡片；
       · box（收纳盒）：导航页 MODULES 已把它并入 life（生活工作台），
         下面的并集逻辑会把 organizer_items_v2 / organizer_theme / storage_categories
         从 MODULES.life 带过来，所以 organizer_* 现在归 life，不需要再单列。
       team（成员管理）**保留**：工具页不在导航注册表里，但用户可能真有 teamMembers_v1 数据，
       删掉条目会把它推进「未归类」（并集只加不减，所以留着是安全的）。 */

    /* ---- 与导航页 index.html 的 MODULES 对齐：消掉「两份清单漂移」 ----
       本文件要能独自在工具页里加载（那里没有 MODULES），所以自留一份 MANIFEST；
       但 MANIFEST 与 index.html 的 MODULES 是同一个事实的两份抄写 ——
       MODULES 决定「同步后该重载哪个工具页」，MANIFEST 决定「备份按模块怎么分组」，
       两者不一致就会出现「备份算在 A、同步却重载 B」这种谁也想不通的现象。
       2026-09-18 一次审计就查出 index.html 侧漏登记了 18 个键。
       所以：导航页在场时以 MODULES 为准做**并集**（只加不减，绝不删掉本地独有的规则）；
       MODULES 里有、MANIFEST 里没有的模块 id，就地补一个空壳条目，
       否则并集来的键会找不到落点、全部掉进「未归类」。 */
    try {
        if (typeof MODULES !== 'undefined' && Array.isArray(MODULES)) {
            var _byId = {}, _i, _j;
            for (_i = 0; _i < MANIFEST.length; _i++) _byId[MANIFEST[_i].id] = MANIFEST[_i];
            for (_i = 0; _i < MODULES.length; _i++) {
                var _m = MODULES[_i];
                if (!_m || !_m.id) continue;
                var _g = _byId[_m.id];
                if (!_g) {
                    _g = _byId[_m.id] = { id: _m.id, name: _m.name || _m.id, icon: _m.icon || '📦',
                                          keys: [], prefixes: [] };
                    MANIFEST.push(_g);
                }
                var _ks = _m.keys || [];
                for (_j = 0; _j < _ks.length; _j++) {
                    if (_g.keys.indexOf(_ks[_j]) < 0) _g.keys.push(_ks[_j]);
                }
            }
        }
    } catch (e) { /* 并集失败不影响既有能力：退回 MANIFEST 单清单 */ }

    /* ============ 工具函数 ============ */
    function bytesOf(s) {
        try { return new Blob([s]).size; } catch (e) { return (s || '').length; }
    }
    function fmtBytes(b) {
        if (b < 1024) return b + ' B';
        if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
        return (b / 1024 / 1024).toFixed(2) + ' MB';
    }
    function fmtTime(ts) {
        if (!ts) return '—';
        var d = new Date(ts), p = function (n) { return String(n).padStart(2, '0'); };
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
               ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }
    function pad2(n) { return String(n).padStart(2, '0'); }
    function stamp() {
        var d = new Date();
        return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '-' +
               pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
    }
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function isInternalKey(k) {
        return k === META_KEY || k === LAST_SNAP_KEY || k.indexOf('__hub_') === 0;
    }
    // 第三方统计/监控 SDK 的键：与用户数据无关，不备份也不计入体检
    var IGNORE_PREFIXES = ['__BEACON_', 'beacon_', '__hmt', '_hmt', 'sentry', 'gtm_', '__tdid'];
    function isIgnoredKey(k) {
        for (var i = 0; i < IGNORE_PREFIXES.length; i++) {
            if (k.indexOf(IGNORE_PREFIXES[i]) === 0) return true;
        }
        return false;
    }
    /* ---- 不纳入备份的键（2026-09-23 新增）------------------------------------
       为什么必须有这张表：备份文件与快照是**会被搬出浏览器的** —— 界面上就引导用户
       「导出一份 JSON 存到网盘或微信收藏」。而在此之前，这里只排除了 __hub_* 与埋点前缀，
       实测（2026-09-23 线上探针）的结果是：
         ★ GitHub / Gitee 令牌的明文被写进了导出文件与快照 ★
       云同步那边早就有一张 EXCLUDE_KEYS（令牌绝不出口），备份侧只是漏了同一个决定。

       两类排除：
         ① SECRET_KEYS  —— 凭据与同步技术键：换设备/换人拿到都没有意义，反而危险；
         ② HEAVY_*      —— 背景大图与朝暮计自带快照仓：动辄几百 KB～几 MB，
                           备份走 IndexedDB（QUOTA = 5MB、最多留 5 份），会把额度吃光。

       ⚠️ 设置类与业务数据**一律保留**（主题 / 字色 / 便签 / 各工具业务键都在其中）——
          它们正是备份存在的意义，别顺手一起排掉。
          判据只有一条：**这个键搬出这台机器之后，还成立吗？** 不成立才排。 */
    var SECRET_KEYS = {
        // 凭据：令牌 + 仓库坐标 + Gist id
        github_token: 1, gitee_token: 1, gitee_owner: 1, gitee_repo: 1, gitee_branch: 1,
        github_gist_id: 1, github_cloud_state: 1, cloud_backend: 1,
        // 同步技术键：本机记录，带过去只会与另一端互相覆盖
        sync_last_sync: 1, sync_timestamps: 1, sync_key_ts_v1: 1, ehub_autosync_v1: 1
    };
    var HEAVY_PREFIXES = [
        'chaomuji_web_v27_bg',        // 朝暮计·页面背景（data:image 大图）
        'chaomuji_web_v27_cardbg',    // 朝暮计·卡片背景
        'chaomuji_web_v27_hcardbg',   // 朝暮计·习惯卡背景
        'zmv_bg_'                     // 朝暮计·背景质量等设置（与背景同族，一起走）
    ];
    var HEAVY_KEYS = { chaomuji_backups_v1: 1 };   // 朝暮计 v27 内置快照仓（单独就 600KB+）
    var HEAVY_MIN = 30 * 1024;                     // 超过 30KB 的内嵌图片视为背景资源

    function isSecretOrHeavy(k, v) {
        if (SECRET_KEYS[k] || HEAVY_KEYS[k]) return true;
        for (var i = 0; i < HEAVY_PREFIXES.length; i++) {
            if (k.indexOf(HEAVY_PREFIXES[i]) === 0) return true;
        }
        if (v && v.length > HEAVY_MIN && v.slice(0, 11) === 'data:image/') return true;
        return false;
    }
    // 供 UI/测试复用：这个键会不会被备份排除（内部读一次值以判大图兜底）
    function isBackupExcluded(k) {
        var v = null; try { v = localStorage.getItem(k); } catch (e) { }
        return !!isSecretOrHeavy(k, v);
    }
    // 纯界面偏好键：值变了不代表「你的数据还没备份」，不计入 pendingChanges。
    //
    // hub_*（单下划线，不是 __hub_）是导航页自身的 UI 状态：hub_theme、hub_lastModule、
    // hub_sidebar_pref、hub_tools_collapsed、hub_nav_order、hub_custom_modules…
    // 这些键的特点是：只要在导航页点一下（切模块、收侧边栏、换主题）就被重写，
    // 而它们的变化对「数据是否已经有一份备份」毫无信息量。把它们算进 pending，
    // 橙字警告几乎永远亮着，真正的内容差异（比如日记、工作日志改了）反而被淹没。
    //
    // ⚠️ 注意这里只是「不参与待备份统计」，不是「不备份」：
    //    hub_* 仍归 hub 模块、照旧进快照与导出，换设备照样能带走主题和侧边栏偏好。
    var UI_ONLY_PREFIXES = ['hub_'];
    function isUiOnlyKey(k) {
        for (var i = 0; i < UI_ONLY_PREFIXES.length; i++) {
            if (k.indexOf(UI_ONLY_PREFIXES[i]) === 0) return true;
        }
        return false;
    }

    /* ============ 写入时间埋点（节流写 meta） ============ */
    var meta = {}, metaDirty = false, metaTimer = null;
    try { meta = JSON.parse(localStorage.getItem(META_KEY) || '{}') || {}; } catch (e) { meta = {}; }

    function flushMeta() {
        metaTimer = null;
        if (!metaDirty) return;
        metaDirty = false;
        try { localStorage.setItem(META_KEY, JSON.stringify(meta)); } catch (e) {}
    }
    // 关页 / 切后台前把时间埋点落盘，否则"备份后又有改动"会漏判
    try {
        window.addEventListener('beforeunload', flushMeta);
        window.addEventListener('pagehide', function () {
            flushMeta();
            // 补一次当天备份：新策略是「静默期后封存」，只开几秒就关掉的访问等不到静默期，
            // 不能因此整天没有备份。这里做兜底（runAutoSnapshot 内部会先查当天是否已备份）。
            try { if (!autoSnapshotDone()) runAutoSnapshot(); } catch (e) {}
        });
    } catch (e) {}

    // 数据一改动就顺带刷新侧边栏（节流，避免频繁 scan）
    var sideTimer = null;
    function scheduleSideRefresh() {
        if (sideTimer) return;
        sideTimer = setTimeout(function () {
            sideTimer = null;
            if (!document.getElementById('bhSideStat')) return;
            try { renderSideStat(); updateBadge(); } catch (e) {}
        }, 2500);
    }

    var _setItem = null;
    try {
        _setItem = localStorage.setItem;
        localStorage.setItem = function (k, v) {
            var r = _setItem.apply(localStorage, arguments);
            try {
                if (!isInternalKey(k)) { meta[k] = Date.now(); metaDirty = true; }
                if (!metaTimer) metaTimer = setTimeout(flushMeta, 2000);
                scheduleSideRefresh();
                // 数据还在动 → 把「每日自动快照」往后推，等页面安静下来再拍，
                // 否则拍到的永远是「刚打开那一秒」的状态（见 scheduleAutoSnapshot 注释）
                scheduleAutoSnapshot();
            } catch (e) {}
            return r;
        };
    } catch (e) {}

    /* ============ 扫描：把 localStorage 按模块归类 ============ */
    function allKeys() {
        var out = [];
        try {
            for (var i = 0; i < localStorage.length; i++) {
                var k = localStorage.key(i);
                if (!k || isInternalKey(k) || isIgnoredKey(k)) continue;
                // 凭据 / 巨型资源不进备份（见 SECRET_KEYS 上方注释）：
                // 这里必须带上值判断，否则 >30KB 的 data:image 兜底规则没法生效。
                try { if (isSecretOrHeavy(k, localStorage.getItem(k))) continue; } catch (e) { }
                out.push(k);
            }
        } catch (e) {}
        return out;
    }

    function scan() {
        var keys = allKeys();
        var groups = {}, used = {};
        MANIFEST.forEach(function (m) {
            groups[m.id] = { def: m, keys: [], bytes: 0 };
        });
        var other = { def: { id: '_other', name: '未归类数据', icon: '🗃️' }, keys: [], bytes: 0 };

        keys.forEach(function (k) {
            var size = 0;
            try { size = bytesOf(localStorage.getItem(k) || ''); } catch (e) {}
            var hit = null;
            for (var i = 0; i < MANIFEST.length; i++) {
                var m = MANIFEST[i];
                if (m.exclude && m.exclude.indexOf(k) >= 0) continue;
                if (used[k]) break;
                var ok = (m.keys && m.keys.indexOf(k) >= 0);
                if (!ok && m.prefixes) {
                    for (var p = 0; p < m.prefixes.length; p++) {
                        if (k.indexOf(m.prefixes[p]) === 0) { ok = true; break; }
                    }
                }
                if (ok) { hit = m; break; }
            }
            var g = hit ? groups[hit.id] : other;
            if (hit) used[k] = hit.id;
            g.keys.push({ key: k, bytes: size, ts: meta[k] || 0 });
            g.bytes += size;
        });

        var list = MANIFEST.map(function (m) { return groups[m.id]; });
        list.push(other);
        var total = 0;
        list.forEach(function (g) { total += g.bytes; });
        return { groups: list, total: total, keyCount: keys.length };
    }

    /* ============ 最近备份 / 同步记录（供侧边栏展示） ============ */
    // 只记录"什么时候做了什么、涉及哪些模块"，不存数据本身，因此体积可忽略。
    function getAct() {
        try { return JSON.parse(localStorage.getItem(ACT_KEY) || '{}') || {}; } catch (e) { return {}; }
    }
    // 单个键归属到哪个模块（与 scan() 的归类规则保持一致）
    function moduleOfKey(k) {
        for (var i = 0; i < MANIFEST.length; i++) {
            var m = MANIFEST[i];
            if (m.exclude && m.exclude.indexOf(k) >= 0) continue;
            if (m.keys && m.keys.indexOf(k) >= 0) return m;
            if (m.prefixes) {
                for (var p = 0; p < m.prefixes.length; p++) {
                    if (k.indexOf(m.prefixes[p]) === 0) return m;
                }
            }
        }
        return { id: '_other', name: '未归类', icon: '🗃️' };
    }
    // 把一组键汇总成「模块 → 项数」，按项数降序，取前 4
    function summarizeKeys(keys) {
        var map = {}, order = [];
        (keys || []).forEach(function (k) {
            if (!k || isInternalKey(k) || isIgnoredKey(k)) return;
            var m = moduleOfKey(k);
            if (!map[m.id]) { map[m.id] = { id: m.id, name: m.name, icon: m.icon, n: 0 }; order.push(m.id); }
            map[m.id].n++;
        });
        var arr = order.map(function (id) { return map[id]; });
        arr.sort(function (a, b) { return b.n - a.n; });
        return arr.slice(0, 4);
    }
    function summarizePayload(payload) {
        var items = [];
        (payload && payload.modules ? payload.modules : []).forEach(function (m) {
            if (!m) return;
            var n = Object.keys(m.data || {}).length;
            if (n > 0) items.push({ id: m.id, name: m.name, icon: m.icon || '🗂️', n: n });
        });
        var un = Object.keys((payload && payload.unmatched) || {}).length;
        if (un) items.push({ id: '_other', name: '未归类', icon: '🗃️', n: un });
        items.sort(function (a, b) { return b.n - a.n; });
        return items.slice(0, 4);
    }
    // type: 'backup'（本地导出 / 快照 / 恢复） | 'sync'（云端上传 / 下载）
    // info.ts：可选。数据收集耗时较长时，调用方应传入「开始收集那一刻」的时间戳，
    //          否则记录里的时间会晚于数据本身，导致 pendingChanges 误判为「备份后有改动」。
    function recordAct(type, info) {
        try {
            var act = getAct();
            act[type] = {
                ts: info.ts || Date.now(),
                kind: info.kind || '',
                count: info.count || 0,
                items: (info.items || []).slice(0, 4)
            };
            localStorage.setItem(ACT_KEY, JSON.stringify(act));
        } catch (e) {}
        // 值指纹存到独立 key。
        // ⚠️ 曾经把它塞进 act[type].fp 并「只放内存」——那是错的：getAct() 每次都从
        //    localStorage 重新解析，内存里的临时对象函数一返回就丢了，下一轮读回来的
        //    act 根本没有 fp，指纹比对永远不生效，只能悄悄退回时间戳判断。
        //    所以指纹必须落盘。用独立的 key 是为了不把 ACT_KEY 撑大，也方便清理。
        if (info && info.fp) {
            try {
                localStorage.setItem(FP_KEY, JSON.stringify({ ts: info.ts || Date.now(), fp: info.fp }));
            } catch (e) {
                // 指纹太大写不下（极端情况）：清掉它，退回时间戳判断，不能影响备份本身
                try { localStorage.removeItem(FP_KEY); } catch (e2) {}
            }
        }
        try { renderSideStat(); } catch (e) {}
    }
    // 其它标签页 / iframe 写入的时间埋点在内存里看不到，展示前先合并一次
    function refreshMeta() {
        try {
            var disk = JSON.parse(localStorage.getItem(META_KEY) || '{}') || {};
            for (var k in disk) {
                if (!Object.prototype.hasOwnProperty.call(disk, k)) continue;
                if ((disk[k] || 0) > (meta[k] || 0)) meta[k] = disk[k];
            }
        } catch (e) {}
    }
    // 自上次本地备份之后又发生过改动的键（按模块汇总）
    //
    // ⚠️ 为什么不能只看时间戳：
    // 备份动作本身要花时间（collect 序列化全部数据，用户现场 4.9MB 时可达数秒）。
    // 在这段时间里写进来的数据，其埋点时间戳必然晚于「备份封存时刻」，于是刚备份完
    // 就会报出「⚠️ 备份后有改动 N 项」——用户看到的就是「明明刚备份，却提示没备份」。
    // 时间戳在这里是错的判据：它无法区分「备份之后改的」和「备份进行中改的」。
    //
    // 正确判据是**内容**：备份时记下每个键的值指纹（见 snapshotFingerprint），
    // 比较时逐个比对当前值与指纹。指纹不同 = 这份备份确实已经不代表当前数据。
    // 这样无论写入发生在备份前、备份中还是备份后，判断都准确。
    function pendingChanges() {
        var act = getAct();
        var since = (act.backup && act.backup.ts) || 0;
        var fp = null;
        try {
            var rec = JSON.parse(localStorage.getItem(FP_KEY) || 'null');
            // 指纹必须与最近一次备份对得上，否则是过期数据，宁可用时间戳兜底
            if (rec && rec.fp && rec.ts === since) fp = rec.fp;
        } catch (e) { fp = null; }
        var keys = [];
        var k;
        try {
            if (fp) {
                // 有指纹：以「值是否变化」为准。遍历的是 localStorage 的当前全量业务键，
                // **不依赖 meta 埋点**。
                //
                // 为什么不依赖 meta：meta 是靠给 localStorage.setItem 打 hook 记写入时间的，
                // 而这个 hook 有可能**静默装不上**——比如浏览器把 Storage 包成 Proxy、
                // 隐私模式下 Storage 被冻结、实例属性赋值被忽略。hook 一失效 meta 就是空的，
                // 旧实现会永远报「0 项改动」：不是少报，是**永远不报**。
                // 用户看到「备份后有改动 0 项」，会以为全都备份好了——这是最危险的一类静默失效。
                // 而指纹比对本来只需要「当前值 + 备份时的指纹」，根本用不到写入时间。
                //
                // 为什么指纹比时间戳准：备份过程本身要花时间，期间被重写但内容没变的键
                // （业务代码无脑重写很常见）时间戳会晚于锚点，用时间戳就会误报
                // 「备份后有改动」；比对内容则不会。
                var cur = allKeys();
                for (var i = 0; i < cur.length; i++) {
                    k = cur[i];
                    if (isIgnoredKey(k) || isUiOnlyKey(k)) continue;
                    if (valueFingerprint(k) !== fp[k]) keys.push(k);
                }
            } else {
                // 没有可用指纹（首次使用、指纹写不下）：只能退回时间戳判断，
                // 此时 meta 是唯一依据，hook 失效就确实无能为力。
                for (k in meta) {
                    if (!Object.prototype.hasOwnProperty.call(meta, k)) continue;
                    if (isInternalKey(k) || isIgnoredKey(k) || isUiOnlyKey(k)) continue;
                    if ((meta[k] || 0) > since) keys.push(k);
                }
            }
        } catch (e) {}
        return { n: keys.length, items: summarizeKeys(keys), since: since };
    }

    // 单个键的值指纹：长度 + 头尾片段，够区分内容变化又几乎不占体积。
    // 只存指纹不存原值，是为了不把备份记录（会写到 localStorage）撑大。
    function valueFingerprint(k) {
        try {
            var v = localStorage.getItem(k);
            if (v == null) return 'null';
            var n = v.length;
            if (n <= 64) return n + ':' + v;
            return n + ':' + v.slice(0, 32) + '~' + v.slice(-32);
        } catch (e) { return 'err'; }
    }
    // 给一批键生成指纹表（备份封存时调用）
    function fingerprintKeys(keys) {
        var out = {};
        (keys || []).forEach(function (k) {
            if (!k || isInternalKey(k) || isIgnoredKey(k)) return;
            out[k] = valueFingerprint(k);
        });
        return out;
    }
    // 当前需要考虑的全部业务键（排除内部键与统计 SDK 的键）
    function objectKeys(obj) {
        var out = [];
        try {
            for (var k in obj) {
                if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
                if (isInternalKey(k) || isIgnoredKey(k)) continue;
                out.push(k);
            }
        } catch (e) {}
        return out;
    }

    /* ============ 快照存储（IndexedDB，降级 localStorage） ============ */
    var idbOk = true;
    function idbOpen() {
        return new Promise(function (res, rej) {
            if (!window.indexedDB) { idbOk = false; return rej('no-idb'); }
            var r;
            try { r = indexedDB.open(IDB_NAME, 1); } catch (e) { idbOk = false; return rej(e); }
            r.onupgradeneeded = function () {
                var db = r.result;
                if (!db.objectStoreNames.contains(IDB_STORE)) {
                    db.createObjectStore(IDB_STORE, { keyPath: 'id' });
                }
            };
            r.onsuccess = function () { res(r.result); };
            r.onerror = function () { idbOk = false; rej(r.error); };
        });
    }
    function idbTx(mode, fn) {
        return idbOpen().then(function (db) {
            return new Promise(function (res, rej) {
                var tx = db.transaction(IDB_STORE, mode);
                var out = fn(tx.objectStore(IDB_STORE));
                tx.oncomplete = function () { res(out); };
                tx.onerror = function () { rej(tx.error); };
            });
        });
    }
    function snapLocalGet() {
        try { return JSON.parse(localStorage.getItem('__hub_snapshots_v1__') || '[]') || []; }
        catch (e) { return []; }
    }
    function snapLocalSet(arr) {
        try { localStorage.setItem('__hub_snapshots_v1__', JSON.stringify(arr.slice(0, 2))); }
        catch (e) {}
    }

    function listSnapshots() {
        if (idbOk) {
            return idbTx('readonly', function (st) {
                return new Promise(function (res) {
                    var req = st.getAll();
                    req.onsuccess = function () {
                        var arr = req.result || [];
                        arr.sort(function (a, b) { return b.ts - a.ts; });
                        res(arr);
                    };
                    req.onerror = function () { res(snapLocalGet()); };
                });
            }).catch(function () { return snapLocalGet(); });
        }
        return Promise.resolve(snapLocalGet());
    }

    function createSnapshot(note) {
        // ⚠️ 时间锚点为什么取在 collect 之后、而不是之前：
        //
        // 用户看到的是「备份完成后，还有多少东西没被备份进去」。所以这个锚点必须是
        // **备份真正完成并落盘的那一刻** —— collect(null) 要把全部数据序列化一遍
        //（用户现场 4.9MB / 103 键，低配设备上要几百毫秒到几秒），在这期间发生的
        // 写入已经来不及进这份快照了，但它们也不该让用户看到「刚备份完就欠 99 项」。
        //
        // 之前这个锚点用的是备份**开始**时间，于是备份过程中产生的写入，
        // 其 meta 时间戳落在锚点之后 → pendingChanges 报出来 → 侧边栏显示
        // 「⚠️ 备份后有改动 99 项」，而用户明明刚点完备份。
        // 锚点后移到 collect 结束（即快照定稿）时刻，语义就和用户的理解一致了：
        // 凡是「在这份快照封存之后」发生的改动才算待备份。
        var payload = collect(null);
        var sealedAt = Date.now();
        var snap = {
            id: 'snap_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
            ts: sealedAt,
            note: note || '手动快照',
            bytes: bytesOf(JSON.stringify(payload)),
            payload: payload
        };
        try {
            // 指纹在 collect 之后立刻取：它代表「这份快照实际封存了什么内容」。
            // 备份过程中写入的键，其指纹与快照里的值不同 → 会被正确识别为「有改动」；
            // 而备份过程中没有变化的键，即使时间戳晚了也不会误报。
            var fpKeys = [];
            (payload.modules || []).forEach(function (m) {
                Object.keys(m.data || {}).forEach(function (k) { fpKeys.push(k); });
            });
            Object.keys(payload.unmatched || {}).forEach(function (k) { fpKeys.push(k); });
            recordAct('backup', {
                kind: /自动/.test(note || '') ? '每日自动快照' : '本地快照',
                count: countPayload(payload),
                items: summarizePayload(payload),
                ts: sealedAt,               // 与快照封存时刻严格一致
                fp: fingerprintKeys(fpKeys) // 值指纹：判断「是否有改动」的准确依据
            });
        } catch (e) {}
        function trim(arr) {
            arr.sort(function (a, b) { return b.ts - a.ts; });
            return arr.slice(0, MAX_SNAPSHOTS);
        }
        if (idbOk) {
            return idbTx('readwrite', function (st) { st.put(snap); })
                .then(function () {
                    return idbTx('readwrite', function (st) {
                        return new Promise(function (res) {
                            var req = st.getAll();
                            req.onsuccess = function () {
                                var arr = trim(req.result || []);
                                var keep = {};
                                arr.forEach(function (s) { keep[s.id] = 1; });
                                var cur = st.openCursor();
                                cur.onsuccess = function (e) {
                                    var c = e.target.result;
                                    if (!c) return res(arr);
                                    if (!keep[c.value.id]) c.delete();
                                    c.continue();
                                };
                                if ((req.result || []).length <= MAX_SNAPSHOTS) res(arr);
                            };
                            req.onerror = function () { res([]); };
                        });
                    });
                })
                .then(function () { return snap; })
                .catch(function () {
                    var arr = trim(snapLocalGet().concat([snap]));
                    snapLocalSet(arr); return snap;
                });
        }
        var arr = trim(snapLocalGet().concat([snap]));
        snapLocalSet(arr);
        return Promise.resolve(snap);
    }

    function deleteSnapshot(id) {
        if (idbOk) {
            return idbTx('readwrite', function (st) { st.delete(id); })
                .catch(function () {
                    snapLocalSet(snapLocalGet().filter(function (s) { return s.id !== id; }));
                });
        }
        snapLocalSet(snapLocalGet().filter(function (s) { return s.id !== id; }));
        return Promise.resolve();
    }

    /* ============ 收集 / 应用数据 ============ */
    // moduleIds 为 null 或空 → 全部
    function collect(moduleIds) {
        var s = scan();
        var want = {};
        if (moduleIds && moduleIds.length) {
            moduleIds.forEach(function (id) { want[id] = 1; });
        }
        var modules = [], unmatched = {};
        s.groups.forEach(function (g) {
            var id = g.def.id;
            if (id === '_other') {
                g.keys.forEach(function (it) {
                    if (!moduleIds || moduleIds.length === 0) {
                        try { unmatched[it.key] = localStorage.getItem(it.key); } catch (e) {}
                    }
                });
                return;
            }
            if (moduleIds && moduleIds.length && !want[id]) return;
            if (g.keys.length === 0) return;
            var data = {};
            g.keys.forEach(function (it) {
                try { data[it.key] = localStorage.getItem(it.key); } catch (e) {}
            });
            modules.push({ id: id, name: g.def.name, icon: g.def.icon, bytes: g.bytes, data: data });
        });
        return {
            format: FORMAT,
            version: 1,
            exportedAt: new Date().toISOString(),
            origin: location.origin,
            generator: 'BackupHub v' + VERSION,
            scope: (moduleIds && moduleIds.length) ? moduleIds : 'all',
            modules: modules,
            unmatched: unmatched
        };
    }

    function applyBackup(obj, mode) {
        // mode: 'replace' 覆盖 | 'merge' 合并（仅补空缺）
        if (!obj || (obj.format !== FORMAT && !obj.modules && !obj._data)) {
            throw new Error('不是有效的备份文件');
        }
        var pairs = {};
        function put(k, v) { if (k && v != null) pairs[k] = v; }
        if (obj.modules) {
            obj.modules.forEach(function (m) {
                Object.keys(m.data || {}).forEach(function (k) { put(k, m.data[k]); });
            });
        }
        if (obj.unmatched) {
            Object.keys(obj.unmatched).forEach(function (k) { put(k, obj.unmatched[k]); });
        }
        if (obj._data) {           // 兼容旧版导航页导出的裸数据
            Object.keys(obj._data).forEach(function (k) { put(k, obj._data[k]); });
        }
        var written = 0, skipped = 0;
        Object.keys(pairs).forEach(function (k) {
            if (isInternalKey(k)) return;
            if (mode === 'merge') {
                var cur = null;
                try { cur = localStorage.getItem(k); } catch (e) {}
                if (cur !== null && cur !== '' && cur !== '[]' && cur !== '{}') { skipped++; return; }
            }
            try { localStorage.setItem(k, pairs[k]); written++; } catch (e) {}
        });
        try {
            recordAct('backup', {
                kind: mode === 'merge' ? '合并恢复数据' : '恢复数据',
                count: written,
                items: summarizeKeys(Object.keys(pairs)),
                ts: Date.now(),                     // 恢复完成后才封存
                fp: fingerprintKeys(Object.keys(pairs))
            });
        } catch (e) {}
        return { written: written, skipped: skipped, total: Object.keys(pairs).length };
    }

    function clearModules(ids) {
        var s = scan();
        var n = 0;
        s.groups.forEach(function (g) {
            if (ids.indexOf(g.def.id) < 0) return;
            g.keys.forEach(function (it) {
                try { localStorage.removeItem(it.key); n++; } catch (e) {}
            });
        });
        return n;
    }

    function download(name, text) {
        var url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        var a = document.createElement('a');
        a.href = url; a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    }

    function countPayload(payload) {
        var n = 0;
        (payload && payload.modules ? payload.modules : []).forEach(function (m) {
            n += Object.keys((m && m.data) || {}).length;
        });
        return n + Object.keys((payload && payload.unmatched) || {}).length;
    }

    function exportNow(ids) {
        var payload = collect(ids && ids.length ? ids : null);
        var tag = (ids && ids.length) ? ('部分-' + ids.length + '个模块') : '全部';
        download('效率中心备份-' + tag + '-' + stamp() + '.json', JSON.stringify(payload, null, 2));
        try {
            recordAct('backup', {
                kind: (ids && ids.length) ? '导出部分模块' : '导出全部备份',
                count: countPayload(payload),
                items: summarizePayload(payload),
                ts: Date.now(),                     // 导出完成后才封存
                fp: fingerprintKeys((function () {
                    var ks = [];
                    (payload.modules || []).forEach(function (m) {
                        Object.keys(m.data || {}).forEach(function (k) { ks.push(k); });
                    });
                    Object.keys(payload.unmatched || {}).forEach(function (k) { ks.push(k); });
                    return ks;
                })())
            });
        } catch (e) {}
        return payload;
    }

    /* ============ UI ============ */
    var STYLE_ID = 'bh-style', ROOT_ID = 'bh-root';
    var CSS = [
        // 关键：关闭时必须置 pointer-events:none，否则这层透明遮罩(z-index 999997)会持续拦截整页点击，
        // 导致云端同步的「确定覆盖」确认框等低层级弹窗全部点不动。
        '.bh-mask{position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:999997;opacity:0;visibility:hidden;pointer-events:none;transition:opacity .2s,visibility .2s}',
        '.bh-mask.show{opacity:1;visibility:visible;pointer-events:auto}',
        '.bh-panel{position:fixed;top:0;right:0;height:100%;width:min(560px,100%);background:#fff;color:#1e2533;',
        'z-index:999998;box-shadow:-8px 0 32px rgba(15,23,42,.18);transform:translateX(100%);transition:transform .25s cubic-bezier(.4,0,.2,1);',
        'display:flex;flex-direction:column;pointer-events:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}',
        '.bh-panel.show{transform:translateX(0);pointer-events:auto}',
        '.bh-head{display:flex;align-items:center;gap:10px;padding:16px 18px;border-bottom:1px solid #e6e8ef;flex:0 0 auto}',
        '.bh-head h3{margin:0;font-size:16px;font-weight:700;flex:1}',
        '.bh-head .bh-ver{font-size:11px;color:#94a3b8;font-weight:500;margin-left:6px}',
        '.bh-x{border:none;background:#f1f5f9;color:#475569;width:30px;height:30px;border-radius:8px;cursor:pointer;font-size:18px;line-height:1}',
        '.bh-x:hover{background:#e2e8f0}',
        '.bh-body{flex:1;overflow-y:auto;padding:14px 18px 30px}',
        '.bh-sec{margin-bottom:18px}',
        '.bh-cloud{background:#f8fafc;border:1px solid #e6e8ef;border-radius:12px;padding:12px 13px}',
        '.bh-cloud .bh-cs{font-size:13px;line-height:1.6;color:#334155;margin-bottom:10px}',
        '.bh-cloud .bh-cs b{color:#0f172a}',
        '.bh-cloud .bh-cw{background:#fffbeb;border:1px solid #fde68a;color:#92400e;border-radius:9px;',
        'padding:9px 11px;font-size:12px;line-height:1.65;margin-bottom:10px}',
        '.bh-cloud .bh-ca{display:flex;gap:8px}',
        '.bh-cloud .bh-ca button{flex:1;padding:10px;border:none;border-radius:9px;cursor:pointer;font-size:13px;font-weight:600}',
        '.bh-cloud .bh-up{background:#08bd74;color:#fff}',
        '.bh-cloud .bh-dl{background:#3b82f6;color:#fff}',
        '.bh-cloud .bh-cfg{background:#f1f5f9;color:#475569;border:1px solid #e2e8f0}',
        'html[data-theme="dark"] .bh-cloud{background:#0f172a;border-color:#1f2c47}',
        'html[data-theme="dark"] .bh-cloud .bh-cs{color:#cbd5e1}',
        'html[data-theme="dark"] .bh-cloud .bh-cs b{color:#f1f5f9}',
        '.bh-sec-t{font-size:12px;font-weight:700;color:#64748b;letter-spacing:.5px;margin:0 0 8px;display:flex;align-items:center;gap:6px}',
        '.bh-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:10px}',
        '.bh-stat{background:#f8fafc;border:1px solid #e6e8ef;border-radius:10px;padding:9px 10px}',
        '.bh-stat b{display:block;font-size:16px;line-height:1.3}',
        '.bh-stat span{font-size:11px;color:#64748b}',
        '.bh-bar{height:8px;background:#eef2f7;border-radius:999px;overflow:hidden}',
        '.bh-bar i{display:block;height:100%;background:#6366f1;transition:width .3s}',
        '.bh-bar.warn i{background:#f59e0b}.bh-bar.danger i{background:#ef4444}',
        '.bh-note{font-size:12px;color:#64748b;margin-top:6px}',
        '.bh-note.danger{color:#dc2626;font-weight:600}',
        '.bh-acts{display:flex;flex-wrap:wrap;gap:8px}',
        '.bh-btn{border:1px solid #e2e8f0;background:#fff;color:#334155;border-radius:9px;padding:8px 13px;font-size:13px;cursor:pointer;transition:.15s}',
        '.bh-btn:hover{border-color:#c7d2fe;background:#f5f7ff}',
        '.bh-btn.pri{background:#6366f1;border-color:#6366f1;color:#fff}',
        '.bh-btn.pri:hover{background:#4f46e5}',
        '.bh-btn.dgr{background:#fff;border-color:#fecaca;color:#dc2626}',
        '.bh-btn.dgr:hover{background:#fef2f2}',
        '.bh-btn.sm{padding:5px 9px;font-size:12px}',
        '.bh-opts{display:flex;align-items:center;gap:12px;font-size:12px;color:#475569;margin-top:8px}',
        '.bh-mod{display:flex;align-items:center;gap:9px;padding:8px 10px;border:1px solid #e6e8ef;border-radius:10px;margin-bottom:6px;background:#fff}',
        '.bh-mod:hover{border-color:#c7d2fe;background:#fbfcff}',
        '.bh-mod .bh-mi{font-size:16px;width:20px;text-align:center;flex:0 0 20px}',
        '.bh-mod .bh-mn{font-size:13px;font-weight:600;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.bh-mod .bh-mm{font-size:11px;color:#94a3b8;flex:0 0 auto}',
        '.bh-mod.empty{opacity:.55}',
        '.bh-snap{display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid #e6e8ef;border-radius:10px;margin-bottom:6px}',
        '.bh-snap .bh-si{flex:1;min-width:0}',
        '.bh-snap .bh-st{font-size:12px;font-weight:600}',
        '.bh-snap .bh-ss{font-size:11px;color:#94a3b8}',
        '.bh-empty{font-size:12px;color:#94a3b8;padding:10px;text-align:center;background:#f8fafc;border-radius:10px}',
        '.bh-nav-exp{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;',
        'margin-left:6px;border:none;border-radius:6px;background:#eef2ff;color:#4f46e5;cursor:pointer;',
        'font-size:12px;line-height:1;flex:0 0 auto;padding:0}',
        '.bh-nav-exp:hover{background:#4f46e5;color:#fff}',
        'html[data-theme="dark"] .bh-nav-exp{background:#1e293b;color:#818cf8}',
        // v1.6.2：侧边栏状态条已移除（备份/同步状态只在云端同步面板内展示）
        '.bh-float{position:fixed;right:16px;bottom:16px;z-index:999996;display:flex;align-items:center;gap:6px;',
        'background:#fff;color:#334155;border:1px solid #e2e8f0;border-radius:999px;padding:8px 14px;font-size:13px;',
        'cursor:pointer;box-shadow:0 4px 14px rgba(15,23,42,.12);font-family:inherit;transition:.15s}',
        '.bh-float:hover{transform:translateY(-1px);box-shadow:0 6px 18px rgba(15,23,42,.18);border-color:#c7d2fe}',
        '.bh-toast{position:fixed;left:50%;transform:translateX(-50%);bottom:34px;background:#0f172a;color:#fff;',
        'padding:9px 18px;border-radius:999px;font-size:13px;z-index:999999;opacity:0;transition:opacity .2s,transform .2s;pointer-events:none}',
        '.bh-toast.show{opacity:1;transform:translateX(-50%) translateY(-6px)}',
        // 成功提醒卡：备份 / 同步成功后的明确反馈，带详情与自动消失进度条
        '.bh-notify{position:fixed;top:16px;right:16px;z-index:2147483000;width:min(340px,calc(100vw - 32px));',
        'background:#fff;border:1px solid #e2e8f0;border-left:4px solid #10b981;border-radius:12px;',
        'box-shadow:0 10px 30px rgba(15,23,42,.16);padding:12px 13px;display:flex;gap:10px;align-items:flex-start;',
        'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;',
        'opacity:0;transform:translateX(20px);transition:opacity .22s,transform .22s;pointer-events:none}',
        '.bh-notify.show{opacity:1;transform:translateX(0);pointer-events:auto}',
        '.bh-notify.warn{border-left-color:#f59e0b}',
        '.bh-notify .bh-ni{font-size:20px;line-height:1.25;flex:0 0 auto}',
        '.bh-notify .bh-nb{flex:1;min-width:0}',
        '.bh-notify .bh-nt{font-size:14px;font-weight:700;color:#0f172a}',
        '.bh-notify .bh-nd{font-size:12.5px;color:#64748b;margin-top:3px;line-height:1.55;word-break:break-word;white-space:pre-line}',
        '.bh-notify .bh-nx{border:none;background:none;color:#94a3b8;cursor:pointer;font-size:17px;line-height:1;padding:0 2px;flex:0 0 auto}',
        '.bh-notify .bh-nx:hover{color:#475569}',
        '.bh-notify .bh-np{position:absolute;left:0;bottom:0;height:2px;background:#10b981;opacity:.5;border-radius:0 0 0 10px}',
        '.bh-notify.warn .bh-np{background:#f59e0b}',
        // 备份面板打开时（右侧 560px 抽屉），提醒卡要避让，否则会盖住面板右上角的关闭按钮
        '.bh-notify.atbot{top:auto;bottom:16px;left:50%;right:auto;width:min(340px,calc(100vw - 32px));transform:translateX(-50%) translateY(12px)}',
        '.bh-notify.atbot.show{transform:translateX(-50%) translateY(0)}',
        '@media(max-width:520px){.bh-notify{top:10px;right:10px;left:10px;width:auto}}',
        'html[data-theme="dark"] .bh-panel{background:#111a2e;color:#e5e9f2;border-left:1px solid #1f2c47}',
        'html[data-theme="dark"] .bh-head{border-color:#1f2c47}',
        'html[data-theme="dark"] .bh-stat,html[data-theme="dark"] .bh-empty{background:#0f1a30;border-color:#1f2c47}',
        'html[data-theme="dark"] .bh-mod,html[data-theme="dark"] .bh-snap{background:#0f1a30;border-color:#1f2c47;color:#e5e9f2}',
        'html[data-theme="dark"] .bh-btn{background:#16223c;border-color:#24334f;color:#cbd5e1}',
        'html[data-theme="dark"] .bh-btn:hover{border-color:#4f46e5;background:#1b2947}',
        'html[data-theme="dark"] .bh-x{background:#1b2947;color:#cbd5e1}',
        'html[data-theme="dark"] .bh-float{background:#16223c;border-color:#24334f;color:#e5e9f2}',
        '@media(max-width:520px){.bh-stats{grid-template-columns:repeat(2,1fr)}}'
    ].join('\n');

    var el = {}, selected = {}, curScope = null, panelBuilt = false;

    function ensureStyle() {
        if (document.getElementById(STYLE_ID)) return;
        var s = document.createElement('style');
        s.id = STYLE_ID; s.textContent = CSS;
        document.head.appendChild(s);
    }

    function toast(msg) {
        var t = document.getElementById('bh-toast');
        if (!t) {
            t = document.createElement('div');
            t.id = 'bh-toast'; t.className = 'bh-toast';
            document.body.appendChild(t);
        }
        t.textContent = msg;
        requestAnimationFrame(function () { t.classList.add('show'); });
        clearTimeout(t._tm);
        t._tm = setTimeout(function () { t.classList.remove('show'); }, 2200);
    }

    /* ============ 成功提醒卡（备份 / 同步等重点操作） ============ */
    // toast 一闪而过、且不带数据量，用户常常不确定到底成没成功。
    // 重点操作统一走这里：图标 + 标题 + 详情 + 自动消失进度条。
    function notify(o) {
        o = o || {};
        var box = document.getElementById('bh-notify');
        if (!box) {
            box = document.createElement('div');
            box.id = 'bh-notify';
            box.className = 'bh-notify';
            document.body.appendChild(box);
        }
        var ms = o.ms || 4200;
        // 面板打开时避让：宽屏挪到抽屉左侧，窄屏改到底部居中
        var panelOpen = panelBuilt && el.panel && el.panel.classList.contains('show');
        if (panelOpen && window.innerWidth > 620) {
            box.className = 'bh-notify' + (o.type === 'warn' ? ' warn' : '');
            box.style.right = (Math.min(560, window.innerWidth) + 24) + 'px';
        } else {
            box.className = 'bh-notify' + (o.type === 'warn' ? ' warn' : '') + (panelOpen ? ' atbot' : '');
            box.style.right = '';
        }
        box.innerHTML =
            '<span class="bh-ni">' + esc(o.icon || '✅') + '</span>' +
            '<div class="bh-nb">' +
              '<div class="bh-nt">' + esc(o.title || '操作成功') + '</div>' +
              (o.detail ? '<div class="bh-nd">' + esc(o.detail) + '</div>' : '') +
            '</div>' +
            '<button class="bh-nx" title="关闭">×</button>' +
            '<div class="bh-np"></div>';
        var bar = box.querySelector('.bh-np');
        box.querySelector('.bh-nx').onclick = function () { hide(); };
        box.onclick = function (e) { if (e.target === box) hide(); };

        function hide() {
            box.classList.remove('show');
            clearTimeout(box._tm);
        }
        box._hide = hide;
        requestAnimationFrame(function () {
            box.classList.add('show');
            if (bar) { bar.style.transition = 'none'; bar.style.width = '100%'; }
            requestAnimationFrame(function () {
                if (bar) { bar.style.transition = 'width ' + ms + 'ms linear'; bar.style.width = '0%'; }
            });
        });
        clearTimeout(box._tm);
        box._tm = setTimeout(hide, ms);
    }

    // 便于其它模块（云端同步）复用同一套提醒
    function bhNotify(icon, title, detail) { notify({ icon: icon, title: title, detail: detail }); }

    function buildPanel() {
        if (panelBuilt) return;
        ensureStyle();
        var root = document.createElement('div');
        root.id = ROOT_ID;
        root.innerHTML =
            '<div class="bh-mask" id="bhMask"></div>' +
            '<div class="bh-panel" id="bhPanel">' +
              '<div class="bh-head">' +
                '<h3>💾 数据备份中心<span class="bh-ver">v' + VERSION + '</span></h3>' +
                '<button class="bh-x" id="bhClose" title="关闭">×</button>' +
              '</div>' +
              '<div class="bh-body">' +
                '<div class="bh-sec"><p class="bh-sec-t">📊 数据体检</p>' +
                  '<div class="bh-stats" id="bhStats"></div>' +
                  '<div class="bh-bar" id="bhBar"><i></i></div>' +
                  '<div class="bh-note" id="bhNote"></div>' +
                '</div>' +
                '<div class="bh-sec"><p class="bh-sec-t">⚡ 一键操作</p>' +
                  '<div class="bh-acts">' +
                    '<button class="bh-btn pri" id="bhExpAll">导出全部备份</button>' +
                    '<button class="bh-btn" id="bhImp">导入备份文件</button>' +
                    '<button class="bh-btn" id="bhSnap">创建快照</button>' +
                  '</div>' +
                  '<div class="bh-opts"><label><input type="radio" name="bhMode" value="merge" checked> 合并（保留现有）</label>' +
                  '<label><input type="radio" name="bhMode" value="replace"> 覆盖（以备份为准）</label></div>' +
                  '<input type="file" id="bhFile" accept="application/json,.json" style="display:none">' +
                  '<div class="bh-note" style="margin-top:9px">⚠️ 导出的备份文件<b>只存在这台设备</b>。点导出后会问你要不要<b>顺带上传云端</b>，跨设备同步请用下方「跨设备同步」。</div>' +
                '</div>' +
                '<div class="bh-sec"><p class="bh-sec-t">☁️ 跨设备同步（手机 ⇄ 电脑）</p>' +
                  '<div class="bh-cloud" id="bhCloud"></div>' +
                '</div>' +
                '<div class="bh-sec"><p class="bh-sec-t">🧩 按模块备份</p>' +
                  '<div class="bh-acts" style="margin-bottom:8px">' +
                    '<button class="bh-btn sm" id="bhSelAll">全选</button>' +
                    '<button class="bh-btn sm" id="bhSelNone">清空选择</button>' +
                    '<button class="bh-btn sm" id="bhExpSel">导出所选</button>' +
                    '<button class="bh-btn sm dgr" id="bhClrSel">清除所选</button>' +
                  '</div>' +
                  '<div id="bhMods"></div>' +
                '</div>' +
                '<div class="bh-sec"><p class="bh-sec-t">🕓 自动快照（最近 ' + MAX_SNAPSHOTS + ' 份）</p>' +
                  '<div id="bhSnaps"></div>' +
                '</div>' +
              '</div>' +
            '</div>';
        document.body.appendChild(root);

        el.mask = root.querySelector('#bhMask');
        el.panel = root.querySelector('#bhPanel');
        el.stats = root.querySelector('#bhStats');
        el.bar = root.querySelector('#bhBar');
        el.note = root.querySelector('#bhNote');
        el.mods = root.querySelector('#bhMods');
        el.snaps = root.querySelector('#bhSnaps');
        el.file = root.querySelector('#bhFile');
        el.cloud = root.querySelector('#bhCloud');

        el.mask.addEventListener('click', close);
        root.querySelector('#bhClose').addEventListener('click', close);
        root.querySelector('#bhExpAll').addEventListener('click', exportThenAskCloud);
        root.querySelector('#bhImp').addEventListener('click', function () { el.file.click(); });
        el.file.addEventListener('change', function (e) {
            var f = e.target.files && e.target.files[0];
            e.target.value = '';
            if (f) doImport(f);
        });
        root.querySelector('#bhSnap').addEventListener('click', function () {
            createSnapshot('手动快照').then(function () {
                renderSnaps();
                var s = scan();
                notify({ icon: '📌', title: '快照已保存', detail: '已保存 ' + s.keyCount + ' 个数据键（' + fmtBytes(s.total) + '），需要时可一键回滚。' });
            });
        });
        root.querySelector('#bhSelAll').addEventListener('click', function () {
            scan().groups.forEach(function (g) { selected[g.def.id] = true; });
            renderMods();
        });
        root.querySelector('#bhSelNone').addEventListener('click', function () {
            selected = {}; renderMods();
        });
        root.querySelector('#bhExpSel').addEventListener('click', function () {
            var ids = selIds();
            if (!ids.length) return toast('请先选择模块');
            exportNow(ids);
            notify({ icon: '📦', title: '已导出 ' + ids.length + ' 个模块',
                     detail: '备份文件已存到本机，不会自动同步到手机 / 其他电脑。' });
        });
        root.querySelector('#bhClrSel').addEventListener('click', function () {
            var ids = selIds();
            if (!ids.length) return toast('请先选择模块');
            if (!confirm('确定清除所选 ' + ids.length + ' 个模块的数据？此操作不可恢复，建议先创建快照。')) return;
            createSnapshot('清除前自动快照').then(function () {
                var n = clearModules(ids);
                refresh();
                notify({ icon: '🧹', title: '已清除 ' + n + ' 项数据', detail: '清除前已自动存了一份快照，误删可在下方「本地快照」里回滚。' });
            });
        });
        panelBuilt = true;
    }

    function selIds() {
        return Object.keys(selected).filter(function (k) { return selected[k]; });
    }

    function doImport(file) {
        var mode = (document.querySelector('input[name="bhMode"]:checked') || {}).value || 'merge';
        var reader = new FileReader();
        reader.onload = function (e) {
            var obj;
            try { obj = JSON.parse(e.target.result); }
            catch (err) { return toast('文件解析失败：不是合法 JSON'); }
            createSnapshot('导入前自动快照').then(function () {
                var r;
                try { r = applyBackup(obj, mode); }
                catch (err2) { return toast('导入失败：' + err2.message); }
                refresh();
                notify({ icon: '📥', title: (mode === 'replace' ? '已覆盖恢复 ' : '已合并恢复 ') + r.written + ' 项数据',
                         detail: (r.skipped ? '跳过 ' + r.skipped + ' 项。' : '') +
                                 (mode === 'replace' ? '已用备份文件覆盖原有数据。' : '已合并到现有数据，原有内容保留。') +
                                 '导入前已自动存了一份快照。' });
            });
        };
        reader.readAsText(file);
    }

    function renderStats() {
        var s = scan();
        var pct = Math.min(100, (s.total / QUOTA) * 100);
        var usedModules = s.groups.filter(function (g) { return g.keys.length > 0; }).length;
        el.stats.innerHTML =
            '<div class="bh-stat"><b>' + fmtBytes(s.total) + '</b><span>已用空间</span></div>' +
            '<div class="bh-stat"><b>' + s.keyCount + '</b><span>数据键数</span></div>' +
            '<div class="bh-stat"><b>' + usedModules + '</b><span>有数据模块</span></div>';
        el.bar.className = 'bh-bar' + (pct > 92 ? ' danger' : (pct > 80 ? ' warn' : ''));
        el.bar.querySelector('i').style.width = Math.max(1.5, pct) + '%';
        var note = '占用上限约 5MB 的 ' + pct.toFixed(1) + '%';
        if (pct > 92) note = '⚠️ 存储空间即将写满（' + pct.toFixed(1) + '%），请立即导出备份并清理旧数据';
        else if (pct > 80) note = '⚠️ 存储空间已用 ' + pct.toFixed(1) + '%，建议导出备份';
        el.note.className = 'bh-note' + (pct > 80 ? ' danger' : '');
        el.note.textContent = note;
    }

    function renderMods() {
        var s = scan();
        var html = '';
        s.groups.forEach(function (g) {
            var last = 0;
            g.keys.forEach(function (it) { if (it.ts > last) last = it.ts; });
            var chk = selected[g.def.id] ? 'checked' : '';
            html += '<label class="bh-mod' + (g.keys.length ? '' : ' empty') + '">' +
                '<input type="checkbox" data-id="' + esc(g.def.id) + '" ' + chk + '>' +
                '<span class="bh-mi">' + (g.def.icon || '📦') + '</span>' +
                '<span class="bh-mn">' + esc(g.def.name) + '</span>' +
                '<span class="bh-mm">' + (g.keys.length ? (g.keys.length + ' 键 · ' + fmtBytes(g.bytes) +
                    (last ? ' · ' + fmtTime(last) : '')) : '无数据') + '</span>' +
                '</label>';
        });
        el.mods.innerHTML = html;
        Array.prototype.forEach.call(el.mods.querySelectorAll('input[type=checkbox]'), function (cb) {
            cb.addEventListener('change', function () {
                selected[cb.dataset.id] = cb.checked;
            });
        });
    }

    /* ============ 跨设备同步（复用 sync-github.js 的 CloudSync） ============ */
    // 云端模块只在导航页加载；工具页在 iframe 里时需透过 parent 访问
    function cloudApi() {
        try {
            if (window.CloudSync) return window.CloudSync;
            if (window.parent && window.parent !== window && window.parent.CloudSync) return window.parent.CloudSync;
        } catch (e) {}
        return null;
    }

    function renderCloud() {
        var box = el.cloud;
        if (!box) return;
        var cs = cloudApi();
        if (!cs) {
            box.innerHTML = '<div class="bh-cs">跨设备同步由<b>导航页</b>提供。请回到效率中心首页再打开这里，' +
                '即可把数据上传到云端、并在另一台设备下载下来。</div>';
            return;
        }
        var last = '';
        try { last = localStorage.getItem('sync_last_sync') || ''; } catch (e) {}

        box.innerHTML =
            '<div class="bh-cs" id="bhCloudState">正在读取云端状态…</div>' +
            '<div class="bh-ca" style="margin-top:10px">' +
              '<button class="bh-up" id="bhCloudUp">⬆️ 本机 → 云端</button>' +
              '<button class="bh-dl" id="bhCloudDown">⬇️ 云端 → 本机</button>' +
            '</div>';
        var state = box.querySelector('#bhCloudState');
        var setTxt = function (t) { if (state) state.innerHTML = t; };

        var hint = '想让手机和电脑一致：<b>先在有数据的那台点「本机 → 云端」</b>，' +
                   '再到另一台点「云端 → 本机」。';

        if (typeof cs.peek === 'function') {
            Promise.resolve(cs.peek()).then(function (r) {
                if (!r || !r.connected) {
                    setTxt('尚未连接云端（' + esc((r && r.reason) || '未配置 Token') + '）。<br>' + hint);
                    return;
                }
                var cnt = r.cloudCount || 0;
                if (cnt) {
                    setTxt('☁️ 云端已有 <b>' + cnt + '</b> 项数据' +
                        (r.updatedAt ? '，更新于 <b>' + fmtTime(r.updatedAt) + '</b>' : '') + '。<br>' +
                        '本机 <b>' + scan().keyCount + '</b> 个数据键' +
                        (last ? '，上次同步 ' + fmtTime(last) : '') + '。<br>' + hint);
                } else {
                    setTxt('☁️ 云端<b>还没有数据</b>。<br>请先点「本机 → 云端」把这台设备的数据传上去，' +
                        '再到另一台设备点「云端 → 本机」。');
                }
            }).catch(function (e) {
                setTxt('云端状态读取失败：' + esc((e && e.message) || e) + '。请检查网络或 Token 是否有效。');
            });
        } else {
            setTxt('云端同步模块版本较旧，请在导航页使用完整功能。');
        }

        var up = box.querySelector('#bhCloudUp');
        var down = box.querySelector('#bhCloudDown');
        // 先关掉备份面板：云端弹窗 z-index 较低，否则会被本面板盖住
        if (up) up.addEventListener('click', function () {
            close();
            Promise.resolve(cs.upload()).catch(function () {}).then(function () { refresh(); });
        });
        if (down) down.addEventListener('click', function () {
            close();
            Promise.resolve(cs.download()).catch(function () {}).then(function () { refresh(); });
        });
    }

    /* v1.7.0：快照恢复三选一（覆盖 / 合并 / 取消），替代单选 confirm */
    function askRestoreMode(ts) {
        return new Promise(function (resolve) {
            var mask = document.createElement('div');
            mask.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(15,23,42,.45);z-index:2147483000;display:flex;align-items:center;justify-content:center';
            var box = document.createElement('div');
            box.style.cssText = 'background:#fff;border-radius:14px;padding:22px;max-width:440px;width:88%;box-shadow:0 8px 32px rgba(0,0,0,.22);font-family:inherit';
            box.innerHTML = '<h3 style="margin:0 0 8px;font-size:16px;color:#1e293b">恢复到 ' + fmtTime(ts) + ' 的快照？</h3>' +
                '<p style="margin:0 0 16px;font-size:13px;color:#64748b;line-height:1.7">恢复前会先自动快照当前状态，随时可再恢复回来。<br>' +
                '<b>合并恢复</b>：只补齐本机缺失的数据，已有内容一律不动；<br><b>覆盖恢复</b>：用快照替换本机全部数据。</p>' +
                '<div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap">' +
                '<button data-v="cancel" style="padding:9px 18px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;cursor:pointer;font-size:13px">取消</button>' +
                '<button data-v="merge" style="padding:9px 18px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;cursor:pointer;font-size:13px">合并恢复</button>' +
                '<button data-v="replace" style="padding:9px 18px;border:none;border-radius:8px;background:#4f46e5;color:#fff;cursor:pointer;font-size:13px;font-weight:600">覆盖恢复</button></div>';
            mask.appendChild(box);
            document.body.appendChild(mask);
            mask.addEventListener('click', function (e) { if (e.target === mask) { mask.remove(); resolve(null); } });
            Array.prototype.forEach.call(box.querySelectorAll('button'), function (b) {
                b.addEventListener('click', function () {
                    var v = b.dataset.v;
                    mask.remove();
                    resolve(v === 'cancel' ? null : v);
                });
            });
        });
    }

    function renderSnaps() {
        el.snaps.innerHTML = '<div class="bh-empty">加载中…</div>';
        listSnapshots().then(function (arr) {
            if (!arr.length) {
                el.snaps.innerHTML = '<div class="bh-empty">暂无快照。点上方「创建快照」保存当前状态，最多保留 ' + MAX_SNAPSHOTS + ' 份。</div>';
                return;
            }
            el.snaps.innerHTML = arr.map(function (sn) {
                return '<div class="bh-snap"><div class="bh-si">' +
                    '<div class="bh-st">' + fmtTime(sn.ts) + '</div>' +
                    '<div class="bh-ss">' + esc(sn.note) + ' · ' + fmtBytes(sn.bytes || 0) + '</div>' +
                    '</div>' +
                    '<button class="bh-btn sm" data-act="restore" data-id="' + sn.id + '">恢复</button>' +
                    '<button class="bh-btn sm" data-act="down" data-id="' + sn.id + '">下载</button>' +
                    '<button class="bh-btn sm dgr" data-act="del" data-id="' + sn.id + '">删除</button>' +
                    '</div>';
            }).join('');
            Array.prototype.forEach.call(el.snaps.querySelectorAll('button'), function (b) {
                b.addEventListener('click', function () {
                    var id = b.dataset.id, act = b.dataset.act;
                    listSnapshots().then(function (arr2) {
                        var sn = arr2.filter(function (x) { return x.id === id; })[0];
                        if (!sn) return toast('快照不存在');
                        if (act === 'restore') {
                            askRestoreMode(sn.ts).then(function (mode) {
                                if (!mode) return;
                                createSnapshot('恢复前自动快照').then(function () {
                                    var r = applyBackup(sn.payload, mode);
                                    refresh();
                                    notify({ icon: '⏪', title: (mode === 'merge' ? '已合并恢复到该快照' : '已恢复到该快照'),
                                             detail: (mode === 'merge'
                                                 ? '已补齐本机缺失的 ' + r.written + ' 项（已有内容未动），可随时再覆盖恢复。'
                                                 : '数据已回滚到 ' + fmtTime(sn.ts) + ' 的状态。') });
                                });
                            });
                        } else if (act === 'down') {
                            download('效率中心快照-' + stamp() + '.json', JSON.stringify(sn.payload, null, 2));
                        } else {
                            deleteSnapshot(id).then(function () { renderSnaps(); toast('快照已删除'); });
                        }
                    });
                });
            });
        });
    }

    function refresh() {
        if (!panelBuilt) return;
        renderStats(); renderMods(); renderSnaps(); renderCloud();
        renderSideStat(); updateBadge();
    }

    function open(scopeModuleId) {
        buildPanel();
        curScope = scopeModuleId || null;
        if (scopeModuleId) {
            selected = {}; selected[scopeModuleId] = true;
        }
        refresh();
        requestAnimationFrame(function () {
            el.mask.classList.add('show');
            el.panel.classList.add('show');
        });
        if (scopeModuleId) {
            setTimeout(function () {
                var t = el.mods.querySelector('input[data-id="' + scopeModuleId + '"]');
                if (t && t.closest('.bh-mod')) {
                    t.closest('.bh-mod').scrollIntoView({ block: 'center', behavior: 'smooth' });
                }
            }, 320);
        }
    }
    function close() {
        if (!panelBuilt) return;
        el.mask.classList.remove('show');
        el.panel.classList.remove('show');
    }

    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && panelBuilt && el.panel.classList.contains('show')) close();
    });

    /* ============ 每日自动快照（仅导航页执行） ============ */
    //
    // v1.8.1 起改为「静默期封存」，不再在 DOMContentLoaded 立刻执行。
    //
    // 为什么改：导航页自身的初始化（恢复侧边栏折叠、主题、上次停留模块）以及各工具
    // iframe 的懒加载启动，会在页面打开后的几秒到几十秒里持续写 localStorage。
    // 原来一加载就封存，等于拍下「开机第一秒」的照片——之后全部的开机写入都落在锚点
    // 之后，pendingChanges 于是每次都稳定报出「⚠️ 备份后有改动 N 项」。
    // 后果不是误报某一项，而是**提示整体失效**：用户发现它天天亮，就不再看了，
    // 真正需要被看见的差异（日记/工作日志没进备份）也跟着被忽略。
    //
    // 现在：最后一次数据写入之后静默 AUTO_SNAP_IDLE_MS 才封存；数据一直在动就顺延，
    // 但自首次调度起最迟不超过 AUTO_SNAP_MAX_WAIT_MS（否则只开几秒的访问永远备份不了）。
    // 页面被关闭 / 切后台时由 pagehide 补一次（见文件上方的 pagehide 监听）。
    // 调度参数与状态变量（AUTO_SNAP_IDLE_MS / AUTO_SNAP_MAX_WAIT_MS / autoSnapTimer /
    // autoSnapDeadline）声明在文件顶部的常量区，原因见那里的注释。

    function autoSnapshotDone() {
        try { return localStorage.getItem(LAST_SNAP_KEY) === new Date().toDateString(); }
        catch (e) { return true; }   // 读不到就当已完成，宁可漏一次也不重复拍
    }
    // 真正封存。先落日期标记，保证同一天不会重复执行（createSnapshot 是异步落盘的）。
    function runAutoSnapshot() {
        if (autoSnapTimer) { clearTimeout(autoSnapTimer); autoSnapTimer = null; }
        autoSnapDeadline = 0;
        if (autoSnapshotDone()) return;
        try { localStorage.setItem(LAST_SNAP_KEY, new Date().toDateString()); } catch (e) {}
        try { createSnapshot('每日自动快照'); } catch (e) {}
    }
    // 数据每变动一次就调用：重设静默计时器，把封存时刻往后推。
    function scheduleAutoSnapshot() {
        if (autoSnapshotDone()) return;
        var now = Date.now();
        if (!autoSnapDeadline) autoSnapDeadline = now + AUTO_SNAP_MAX_WAIT_MS;
        var wait = Math.min(AUTO_SNAP_IDLE_MS, Math.max(1000, autoSnapDeadline - now));
        if (autoSnapTimer) clearTimeout(autoSnapTimer);
        autoSnapTimer = setTimeout(runAutoSnapshot, wait);
    }

    /* ============ 侧边栏入口（导航页） ============ */
    var SIDEBAR_ID = 'bh-nav-item';
    /* ============ 导出备份 → 询问是否同时上传云端 ============ */
    // 只导出文件到本机是不够的：很多人误以为"备份成功"就等于手机/别的电脑能看到了。
    // 所以导出后主动问一次要不要顺带上传云端，把两件事串成一条路径。
    function cloudReady() {
        var cs = cloudApi();
        if (!cs) return null;
        var connected = false;
        try { connected = !!(cs.isConnected && cs.isConnected()); } catch (e) {}
        if (!connected) {
            // 已配过 Token 就算可用（initSync 是异步的，状态可能还没回来）
            var token = '';
            try { token = localStorage.getItem('github_token') || ''; } catch (e) {}
            if (token) connected = true;
        }
        return connected ? cs : null;
    }

    function exportThenAskCloud() {
        var payload = exportNow(null);
        var n = 0;
        if (payload) {
            (payload.modules || []).forEach(function (m) { n += Object.keys(m.data || {}).length; });
            n += Object.keys(payload.unmatched || {}).length;
        }
        if (!n) n = scan().keyCount;
        var saved = function (extra) {
            notify({ icon: '💾', title: '备份已保存（' + n + ' 项数据）',
                     detail: '文件已下载到本机' + (extra ? '。' + extra : '。') });
        };
        var cs = cloudApi();
        if (!cs) {
            saved('跨设备同步请回到效率中心首页操作');
            return;
        }
        if (!cloudReady()) {
            var goCfg = window.confirm(
                '备份文件已保存到本机（' + n + ' 项数据）。\n\n' +
                '但当前还没连接云端，所以手机 / 其他电脑看不到这份备份。\n\n' +
                '点「确定」去连接云端并上传；\n点「取消」就只留在这台设备。');
            if (goCfg) {
                close();
                Promise.resolve(cs.upload()).catch(function () {}).then(function () { refresh(); });
            } else {
                notify({ type: 'warn', icon: '💾', title: '备份已存本机（' + n + ' 项数据）',
                         detail: n + ' 项数据已保存到本机，但未上传云端，手机 / 其他电脑看不到。' });
            }
            return;
        }
        var go = window.confirm(
            '备份文件已保存到本机（' + n + ' 项数据）。\n\n' +
            '要同时把这份数据上传到云端吗？\n' +
            '上传后，在手机 / 其他电脑点「云端 → 本机」就能同步过去。');
        if (go) {
            close();
            Promise.resolve(cs.upload()).catch(function () {}).then(function () { refresh(); });
        } else {
            notify({ type: 'warn', icon: '💾', title: '备份已存本机（' + n + ' 项数据）',
                     detail: n + ' 项数据已保存到本机，未上传云端。' });
        }
    }

    // 侧边栏只保留「云端同步」一个入口，备份状态挂在这个入口下面，
    // 不再单独占一条「数据备份」导航项。
    function openCloudOrHub() {
        var cs = cloudApi();
        if (cs && typeof cs.openPanel === 'function') { try { cs.openPanel(); return; } catch (e) {} }
        var btn = document.getElementById('syncStatusBtn');
        if (btn) { try { btn.click(); return; } catch (e) {} }
        open();   // 兜底：直接开备份中心
    }

    function sidebarEntry() {
        // v1.6.2：侧边栏只保留「云端同步」一个入口，备份状态不再常驻侧边栏，
        // 只在点开云端同步面板时展示（activityHTML）。这里只负责清掉历史残留节点。
        var legacy = document.getElementById(SIDEBAR_ID);
        if (legacy) legacy.remove();
        var legacyStat = document.getElementById('bhSideStat');
        if (legacyStat) legacyStat.remove();
    }

    // 侧边栏常驻容量图表
    function renderSideStat() {
        var box = document.getElementById('bhSideStat');
        if (!box) return;
        refreshMeta();
        var s = scan();
        var used = s.groups.filter(function (g) { return g.keys.length > 0; }).length;
        var pct = Math.min(100, s.total / QUOTA * 100);
        var setTxt = function (id, v) { var n = document.getElementById(id); if (n) n.textContent = v; };
        setTxt('bhSsSize', fmtBytes(s.total));
        setTxt('bhSsKeys', s.keyCount);
        setTxt('bhSsMods', used);
        var bar = document.getElementById('bhSsBar');
        if (bar) {
            bar.className = 'bh-ss-bar' + (pct > 92 ? ' danger' : (pct > 80 ? ' warn' : ''));
            var i = bar.querySelector('i');
            if (i) i.style.width = Math.max(2, pct) + '%';
            bar.title = '已用 ' + fmtBytes(s.total) + ' / 约 5MB（' + pct.toFixed(1) + '%）';
        }
        box.title = '已用 ' + fmtBytes(s.total) + '，' + s.keyCount + ' 个数据键，' +
            used + ' 个模块有数据。点此打开云端同步（含备份 / 恢复 / 快照）';
        renderActLines();
    }

    // 相对时间：今天 / 昨天 / 具体日期，越近越好读
    function relTime(ts) {
        if (!ts) return '';
        var d = new Date(ts), now = new Date();
        var diff = now - ts;
        if (diff < 60000) return '刚刚';
        if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
        var sameDay = d.toDateString() === now.toDateString();
        var y = new Date(now.getTime() - 86400000);
        var hh = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
        if (sameDay) return '今天 ' + hh;
        if (d.toDateString() === y.toDateString()) return '昨天 ' + hh;
        return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hh;
    }
    function itemsText(rec) {
        if (!rec) return '';
        var parts = (rec.items || []).map(function (it) {
            return (it.icon || '🗂️') + ' ' + it.name + ' ' + it.n;
        });
        var sum = 0;
        (rec.items || []).forEach(function (it) { sum += it.n; });
        var rest = (rec.count || 0) - sum;
        if (rest > 0) parts.push('等 ' + (rec.count || 0) + ' 项');
        return parts.join(' · ');
    }

    // 备份 / 同步状态模型：侧边栏与云端同步面板共用
    function actModel() {
        refreshMeta();
        var s = scan();
        var act = getAct();
        var bk = act.backup, sy = act.sync;
        // 兼容旧记录：之前同步过但没留明细，用时间戳 + 当前数据补一条
        if (!sy || !sy.ts) {
            var lastTs = 0;
            try { lastTs = parseInt(localStorage.getItem('sync_last_sync') || '0', 10); } catch (e) {}
            if (lastTs) {
                sy = {
                    ts: lastTs, kind: '云端同步', count: s.keyCount,
                    items: s.groups.filter(function (g) { return g.keys.length > 0; })
                        .map(function (g) { return { id: g.def.id, name: g.def.name, icon: g.def.icon, n: g.keys.length }; })
                        .sort(function (a, b) { return b.n - a.n; }).slice(0, 4)
                };
            }
        }
        return {
            backup: bk, sync: sy, pending: pendingChanges(),
            size: s.total, keys: s.keyCount,
            mods: s.groups.filter(function (g) { return g.keys.length > 0; }).length
        };
    }

    // 侧边栏：最近一次备份 / 同步的时间与更新项目
    function renderActLines() {
        var m = actModel();
        var bk = m.backup, sy = m.sync;
        var setLine = function (id, rec, icon, label, emptyTxt, extra) {
            var n = document.getElementById(id);
            if (!n) return;
            if (!rec || !rec.ts) {
                n.innerHTML = '<span class="lb">' + icon + ' ' + label + '</span>' +
                              '<span class="lt none">' + emptyTxt + '</span>';
                n.title = emptyTxt;
                return;
            }
            var txt = itemsText(rec);
            n.innerHTML = '<span class="lb">' + icon + ' ' + label + '</span>' +
                          '<span class="lt">' + relTime(rec.ts) + (rec.kind ? ' · ' + esc(rec.kind) : '') + '</span>' +
                          ((txt || extra) ? '<span class="li">' + esc(txt) + (extra ? (txt ? ' · ' : '') + esc(extra) : '') + '</span>' : '');
            n.title = label + '：' + fmtTime(rec.ts) +
                      (rec.count ? '，共 ' + rec.count + ' 项数据' : '') +
                      (txt ? '\n' + txt : '');
        };
        setLine('bhSsBk', bk, '💾', '备份', '尚未备份 · 点此立即备份',
                m.keys + ' 项 / ' + fmtBytes(m.size));
        setLine('bhSsSy', sy, '☁️', '同步', '尚未同步 · 点此上传云端');
        // 备份后又改了什么 —— 这是最容易漏掉的一环
        var pd = document.getElementById('bhSsPd');
        if (pd) {
            var p = m.pending;
            if (!p.n) { pd.style.display = 'none'; return; }
            pd.style.display = '';
            var t = p.items.map(function (it) { return (it.icon || '🗂️') + ' ' + it.name + ' ' + it.n; }).join(' · ');
            pd.innerHTML = '<span class="lb">⚠️ ' + (p.since ? '备份后有改动' : '尚未备份') + '</span>' +
                           '<span class="lt">' + p.n + ' 项</span>' +
                           (t ? '<span class="li">' + esc(t) + '</span>' : '');
            pd.title = p.since
                ? (fmtTime(p.since) + ' 备份之后，有 ' + p.n + ' 项数据又改动过' + (t ? '：' + t : '') + '。点此立即备份')
                : ('本机已有 ' + p.n + ' 项数据，但还没备份过。点此立即备份');
        }
    }
    function updateBadge() {
        var b = document.getElementById('bhNavBadge');
        if (!b) return;
        var s = scan();
        b.textContent = fmtBytes(s.total);
        b.className = 'badge' + (s.total > QUOTA * 0.8 ? '' : ' empty');
        b.title = '已用 ' + fmtBytes(s.total) + ' / 约 5MB';
    }
    function watchSidebar() {
        // v1.6.2：侧边栏不再注入任何备份节点，只清理历史残留，无需监听重建
        sidebarEntry();
    }

    /* ============ 工具页入口 ============ */
    function parentHub() {
        try {
            if (window.parent && window.parent !== window && window.parent.BackupHub) return window.parent.BackupHub;
        } catch (e) {}
        return null;
    }

    // 把页面里"备份类"按钮统一指向备份中心（业务性 CSV/模板导出保留不动）
    var BUSINESS = /CSV|csv|Excel|excel|xlsx|XLSX|模板|打印|图片|PDF|pdf|截图|报告|大纲|知识点|课程|章节|行程|清单|卡片|背景|主题/;
    function absorbBackupButtons(opener) {
        var nodes = document.querySelectorAll('button, a.btn, [role="button"], input[type="button"]');
        var n = 0;
        Array.prototype.forEach.call(nodes, function (b) {
            if (b.id === 'bhFloat' || b.closest('#' + ROOT_ID)) return;
            if (b.dataset && b.dataset.bhAbsorbed) return;
            var txt = (b.innerText || b.textContent || b.value || '').trim();
            if (!txt || txt.length > 20) return;
            if (txt.indexOf('备份') < 0) return;
            if (BUSINESS.test(txt)) return;
            var style = window.getComputedStyle(b);
            if (style && style.display === 'none') return;
            b.dataset.bhAbsorbed = '1';
            b.title = '已统一到侧边栏「数据备份」中心';
            b.addEventListener('click', function (e) {
                e.preventDefault(); e.stopPropagation();
                opener();
            }, true);
            n++;
        });
        return n;
    }

    function addFloat(moduleId, label) {
        if (document.getElementById('bhFloat')) return;
        ensureStyle();
        var b = document.createElement('button');
        b.id = 'bhFloat';
        b.className = 'bh-float';
        b.type = 'button';
        b.innerHTML = '💾 <span>' + esc(label || '数据备份') + '</span>';
        b.title = '打开统一数据备份中心';
        b.addEventListener('click', function () { open(moduleId); });
        document.body.appendChild(b);
    }

    /* ============ 对外 API ============ */
    var API = {
        version: VERSION,
        manifest: MANIFEST,
        scan: scan,
        collect: collect,
        applyBackup: applyBackup,
        exportNow: exportNow,
        exportThenAskCloud: exportThenAskCloud,
        createSnapshot: createSnapshot,
        listSnapshots: listSnapshots,
        deleteSnapshot: deleteSnapshot,
        askRestoreMode: askRestoreMode,   // v1.7.0：快照恢复三选一弹窗
        open: open,
        close: close,
        toast: toast,
        notify: notify,
        // 供 sync-github.js 调用：记录一次云端同步的时间与项目
        // opts.auto：来自自动同步（页面上并没有人点按钮）。
        // 记录里必须区分开 —— 否则用户在「最近活动」里看到一条双向同步，
        // 会以为是自己手动点的，无法判断这其实是后台自动跑的结果。
        markSync: function (dir, keys, opts) {
            var ks = keys || [];
            var auto = !!(opts && opts.auto);
            recordAct('sync', {
                kind: (auto ? '自动' : '') + (dir === 'down' ? '云端 → 本机' : (dir === 'both' ? '双向同步（两端合并）' : '本机 → 云端')),
                count: ks.length,
                items: summarizeKeys(ks)
            });
            // 同步也顺带更新一次备份校验基准。
            //
            // 为什么：同步（尤其是「云端 → 本机」的合并）会把远端数据逐个写回
            // localStorage，这会刷新这些键的写入时间埋点。若基准还停留在上一次
            // 「本机备份」，界面就会显示「⚠️ 备份后有改动 99 项」——可这些数据
            // 云端有、本机也有，用户完全没丢东西，提示纯属噪音。
            // 同步成功意味着「这份数据在云端有一份」，等价于已备份，所以刷新基准。
            if (dir === 'down' || dir === 'both') {
                try {
                    var act0 = getAct();
                    var ts0 = (act0.backup && act0.backup.ts) || 0;
                    localStorage.setItem(FP_KEY, JSON.stringify({ ts: ts0, fp: fingerprintKeys(objectKeys(meta)) }));
                } catch (e) {}
            }
        },
        getActivity: function () { return { act: getAct(), pending: pendingChanges() }; },
        // 供云端同步面板内嵌：备份 / 同步的时间与更新项目
        activityHTML: function () {
            var m = actModel();
            var row = function (icon, label, rec, emptyTxt) {
                if (!rec || !rec.ts) {
                    return '<div style="margin-bottom:6px;font-size:13px;color:#444">' +
                           icon + ' <b>' + label + '</b> <span style="color:#b45309">' + emptyTxt + '</span></div>';
                }
                var txt = itemsText(rec);
                return '<div style="margin-bottom:6px;font-size:13px;color:#444">' + icon +
                       ' <b>' + label + '</b> <span style="color:#666">' + relTime(rec.ts) +
                       (rec.kind ? ' · ' + esc(rec.kind) : '') + '</span>' +
                       (txt ? '<div style="font-size:12px;color:#888;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' +
                              esc(txt) + '</div>' : '') + '</div>';
            };
            var html = row('💾', '本机备份', m.backup, '尚未备份') +
                       row('☁️', '云端同步', m.sync, '尚未同步');
            if (m.pending.n) {
                var t = m.pending.items.map(function (it) {
                    return (it.icon || '') + ' ' + it.name + ' ' + it.n;
                }).join(' · ');
                html += '<div style="font-size:13px;color:#b45309">⚠️ ' +
                        (m.pending.since ? '备份后有改动' : '尚未备份') + ' <b>' + m.pending.n + '</b> 项' +
                        (t ? '<div style="font-size:12px;color:#888;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' +
                             esc(t) + '</div>' : '') + '</div>';
            }
            html += '<div style="margin-top:6px;font-size:12px;color:#888">已用 ' + fmtBytes(m.size) +
                    ' · ' + m.keys + ' 个数据键 · ' + m.mods + ' 个模块有数据</div>';
            return html;
        },
        // 导航页调用
        initHub: function (opts) {
            opts = opts || {};
            var boot = function () {
                watchSidebar();
                // v1.8.1：不再立刻封存，改为「静默期后封存」（数据写入会不断顺延）。
                // 若此刻还没有任何写入，scheduleAutoSnapshot 会在 20s 后拍下第一张。
                scheduleAutoSnapshot();
                // v1.6.2：侧边栏无常驻状态条，备份/同步状态只在云端同步面板内展示
                window.addEventListener('storage', function () { updateBadge(); });
                // 导航页不再加右下角悬浮按钮：侧边栏已有常驻入口 + 容量卡，悬浮按钮重复碍事
                // （工具页独立打开时没有侧边栏，仍由 mount() 提供悬浮入口）
                var legacy = document.getElementById('bhFloat');
                if (legacy) legacy.remove();
            };
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', boot);
            } else { boot(); }
            // 现有「数据管理」入口也统一指向备份中心
            var dataBtn = document.getElementById('dataBtn');
            if (dataBtn && !dataBtn.dataset.bhAbsorbed) {
                dataBtn.dataset.bhAbsorbed = '1';
                dataBtn.addEventListener('click', function (e) {
                    e.preventDefault(); e.stopPropagation();
                    open();
                }, true);
            }
            setInterval(updateBadge, 20000);
        },
        // 工具页调用
        mount: function (opts) {
            opts = opts || {};
            var id = opts.id || '';
            var run = function () {
                var ph = parentHub();
                var opener = function () {
                    if (ph) { try { ph.open(id || null); return; } catch (e) {} }
                    open(id || null);
                };
                window.__bhOpen = opener;
                // iframe 内：入口已集中在父级侧边栏/悬浮按钮，此处不再重复渲染
                if (!ph) {
                    addFloat(id, opts.label || '数据备份');
                    var fb = document.getElementById('bhFloat');
                    if (fb) fb.onclick = opener;
                }
                if (opts.absorb !== false) {
                    absorbBackupButtons(opener);
                    setTimeout(function () { absorbBackupButtons(opener); }, 1500);
                }
            };
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', run);
            } else { run(); }
        }
    };

    window.BackupHub = API;

    // 导航页自动初始化（存在 #navList 即为工作台）
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () {
            if (document.getElementById('navList')) API.initHub();
        });
    } else if (document.getElementById('navList')) {
        API.initHub();
    }
})();
