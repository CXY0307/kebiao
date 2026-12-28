/* ==========================================================
   课表工作台 · 共享交互引擎
   数据模型：课程实体（星期/节次/课程/教师·班级/单双周）→ 课位映射
   班级网格（cls=初三（2）班）与教师网格（teacher=陈信亚）共用同一份
   “课程 → 课位”映射，任何拖拽/对调自动同步到两个课表页面。
   每周课表相互独立：未调整的周按单双周模板解析，调整过的周单独保存。
   ========================================================== */
(function () {
  'use strict';

  var SEED = window.KB_SEED;
  var PAGE = document.body.dataset.page === 'teacher' ? 'teacher' : 'class';
  var CLASS_NAME = SEED.semester.className;
  var OWNER = SEED.semester.owner;
  var LS_KEY = 'kbtt_v1';
  var UI_KEY = 'kbtt_ui_v1';
  var CLOUD_API = 'https://textdb.dev/api/data/';
  var DEFAULT_SHARE = 'kbtt-cj2-2026f-5e9b7c31a4f2';
  var MIRROR_SHARE = 'kbtt-cj2-2026f-m8w3q7x2n5v9'; // 双镜像备用通道：主通道/key 异常时自动切换
  var MANTLE_URL = 'https://mantledb.sh/v2/kbtt-cj2-2026f-v9x4kq2m7t5w/schedule'; // 主写通道（免注册KV，无闲置清除）
  var JSONSTORE_URL = 'https://jsonstorage.com/557x0IjdiFjlWQ'; // 第二写通道（独立服务商；免费档30天无写入过期→页面打开自动保活）
  var JSONSTORE_KEY = 'l7x9Khjqq-DbphChLBXxAj2A2_TGijjV'; // jsonstorage bin 覆盖密钥（创建时一次性发放）
  var DEVICE_LS = 'kbtt_device_id';
  var POLL_MS = 30000; // 三通道并行轮询，30秒兼顾实时性与免费配额
  var DAY_NAMES = { 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五' };
  var NUM_MAP = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };

  var PERIOD_BY_KEY = {};
  SEED.periods.forEach(function (p) { if (p.key) PERIOD_BY_KEY[p.key] = p; });

  function $(sel) { return document.querySelector(sel); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function timeNow() { var t = new Date(); return pad(t.getHours()) + ':' + pad(t.getMinutes()) + ':' + pad(t.getSeconds()); }

  /* ---------------- 状态与持久化 ---------------- */
  var deviceId = (function () {
    try {
      var d = localStorage.getItem(DEVICE_LS);
      if (!d) { d = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); localStorage.setItem(DEVICE_LS, d); }
      return d;
    } catch (e) { return 'd0'; }
  })();

  var state = loadState();
  function ensureMeta(s) {
    if (!s.meta || typeof s.meta.rev !== 'number') {
      s.meta = { rev: (s.meta && s.meta.rev) || 0, updatedAt: (s.meta && s.meta.updatedAt) || null, deviceId: (s.meta && s.meta.deviceId) || deviceId };
    }
    if (!s.meta.deviceId) s.meta.deviceId = deviceId;
    return s;
  }
  ensureMeta(state);
  var selectedWeek = null;
  var pickedId = null;
  var undoStack = [];

  function seedState() { return JSON.parse(JSON.stringify(SEED)); }
  var legacyData = null; // 升级前旧版本机数据（无云端元信息），首连云端时供用户选择保留或替换
  function loadState() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      if (raw) {
        var s = JSON.parse(raw);
        if (s && s.version === SEED.version && s.lessons && s.template && s.template.assign) {
          if (!s.meta) legacyData = s;
          return s;
        }
      }
    } catch (e) { console.warn('本地数据读取失败，使用初始课表', e); }
    return seedState();
  }
  var saveTimer = null;
  var pushTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      state.meta.rev = (state.meta.rev || 0) + 1;
      state.meta.updatedAt = new Date().toISOString();
      state.meta.deviceId = deviceId;
      try {
        localStorage.setItem(LS_KEY, JSON.stringify(state));
        setStatus('已保存本机 ' + timeNow() + ' · 正在同步云端…');
        setBadge('busy');
        queuePush();
      } catch (e) { toast('保存失败：浏览器本地存储不可用', 'error'); }
    }, 120);
  }
  function setStatus(text) { var el = $('#saveTime'); if (el) el.textContent = text; }

  function getUI() { try { return JSON.parse(localStorage.getItem(UI_KEY)) || {}; } catch (e) { return {}; } }
  function setUI(patch) { try { localStorage.setItem(UI_KEY, JSON.stringify(Object.assign(getUI(), patch))); } catch (e) {} }

  /* ---------------- 周与课位 ---------------- */
  function parityOfWeek(w) { return (w % 2 === 1) ? 'odd' : 'even'; }
  function weekMonday(w) {
    var d = new Date(SEED.semester.startDate + 'T00:00:00');
    d.setDate(d.getDate() + (w - 1) * 7);
    return d;
  }
  function fmtMD(d) { return (d.getMonth() + 1) + '.' + d.getDate(); }
  function currentWeekNum() {
    var start = new Date(SEED.semester.startDate + 'T00:00:00');
    var now = new Date(); now.setHours(0, 0, 0, 0);
    var w = Math.floor((now - start) / 86400000 / 7) + 1;
    return (w >= 1 && w <= SEED.semester.totalWeeks) ? w : null;
  }
  function sameDay(a, b) {
    return a && b && a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  function resolveTemplateWith(assign, lessons, w) {
    var p = parityOfWeek(w), out = {};
    for (var id in assign) {
      var l = lessons[id]; if (!l) continue;
      if (l.parity === 'all' || l.parity === p) out[id] = assign[id];
    }
    return out;
  }
  function resolveTemplate(w) { return resolveTemplateWith(state.template.assign, state.lessons, w); }
  function getAssign(w) { var ov = state.weeks[w]; return ov ? ov.assign : resolveTemplate(w); }
  function isEdited(w) { return !!state.weeks[w]; }
  function slotOf(w, id) { return getAssign(w)[id] || null; }
  function idAtSlot(assign, slot) {
    // 同一课位可能同时存在班级网格与教师网格的课程（如单双周并行/教师独有课），
    // 只取当前页面网格中的课程，保证拖拽/点选/指令操作的就是看到的卡片
    for (var id in assign) {
      var l = state.lessons[id]; if (!l) continue;
      if (PAGE === 'class' && l.cls !== CLASS_NAME) continue;
      if (PAGE === 'teacher' && l.teacher !== OWNER) continue;
      if (assign[id] === slot) return id;
    }
    return null;
  }
  function lessonOf(id) { return state.lessons[id] ? Object.assign({ id: id }, state.lessons[id]) : null; }
  function lessonAt(w, slot) { var id = idAtSlot(getAssign(w), slot); return id ? lessonOf(id) : null; }
  function slotLabel(slot) {
    var i = slot.indexOf(':'), d = slot.slice(0, i), pk = slot.slice(i + 1);
    var per = PERIOD_BY_KEY[pk];
    return (DAY_NAMES[d] || d) + (per ? per.name : pk);
  }
  function lessonLabel(id) {
    var l = lessonOf(id); if (!l) return '课程';
    return l.course + '（' + (PAGE === 'class' ? l.teacher : l.cls) + '）';
  }
  function subjectKey(c) { var n = String(c || '').replace(/\s+/g, ''); return n === '英语' ? '外语' : n; }

  /* ---------------- 撤销 / 变更 ---------------- */
  function mutate(fn) {
    undoStack.push(JSON.stringify(state));
    if (undoStack.length > 40) undoStack.shift();
    fn(state);
    save(); render();
  }
  function undo() {
    if (!undoStack.length) { toast('没有可撤销的操作', 'info'); return; }
    state = JSON.parse(undoStack.pop());
    save(); render(); setStatus('已撤销 ' + timeNow());
  }

  /* ---------------- 冲突检测（同一网格内同课位不重复） ---------------- */
  function findConflicts(assign, lessonsOverride) {
    var L = lessonsOverride || state.lessons;
    var byClass = {}, byTeacher = {}, out = [];
    for (var id in assign) {
      var l = L[id]; if (!l) continue;
      if (l.cls === CLASS_NAME) (byClass[assign[id]] = byClass[assign[id]] || []).push(l);
      if (l.teacher === OWNER) (byTeacher[assign[id]] = byTeacher[assign[id]] || []).push(l);
    }
    for (var s1 in byClass) if (byClass[s1].length > 1) out.push({ slot: s1, lessons: byClass[s1], grid: 'class' });
    for (var s2 in byTeacher) if (byTeacher[s2].length > 1) out.push({ slot: s2, lessons: byTeacher[s2], grid: 'teacher' });
    return out;
  }
  function conflictMessage(conf) {
    return conf.map(function (c) {
      return (c.grid === 'class' ? CLASS_NAME : OWNER + '老师') + '在【' + slotLabel(c.slot) + '】将出现重复排课：' +
        c.lessons.map(function (l) { return l.course + '（' + (c.grid === 'class' ? l.teacher : (l.cls === CLASS_NAME ? '本班' : l.cls)) + '）'; }).join(' 与 ');
    }).join('；');
  }

  /* ---------------- 编辑操作 ---------------- */
  function genId() { return 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5); }

  function commitWeek(w, assignFn, lessonFn, lessonsOverride) {
    var draft = Object.assign({}, getAssign(w));
    var err = assignFn(draft);
    if (err) return { ok: false, msg: err };
    var conf = findConflicts(draft, lessonsOverride);
    if (conf.length) return { ok: false, msg: '调整后' + conflictMessage(conf), conflicts: true };
    mutate(function (s) {
      if (lessonFn) lessonFn(s);
      if (!s.weeks[w]) s.weeks[w] = { assign: resolveTemplate(w) };
      s.weeks[w].assign = draft;
    });
    return { ok: true };
  }

  function opSwap(w, idA, idB) {
    if (!idA || !idB) return { ok: false, msg: '所选节次在本周没有课程' };
    if (idA === idB) return { ok: false, msg: '请选择两个不同的课程' };
    return commitWeek(w, function (d) {
      var t = d[idA]; d[idA] = d[idB]; d[idB] = t;
      return null;
    });
  }
  // 跨周对调：交换两个周各自课位上的课程，仅影响这两周（其余周不变）
  function opSwapAcrossWeeks(w1, slotA, w2, slotB) {
    var d1 = Object.assign({}, getAssign(w1));
    var d2 = Object.assign({}, getAssign(w2));
    var idA = idAtSlot(d1, slotA);
    var idB = idAtSlot(d2, slotB);
    if (!idA && !idB) return { ok: false, msg: '两周的这两个课位都没有课程' };
    if (idA === idB) return { ok: false, msg: '两个课位上本来就是同一门课（' + lessonLabel(idA) + '），无需对调' };
    var LO = Object.assign({}, state.lessons);
    // A 侧：第 w1 周 slotA 的课 → 第 w2 周 slotB（目标周已有该课时克隆副本，保留目标周原位置）
    if (idA) {
      delete d1[idA];
      if (d2[idA]) {
        var na = genId();
        LO[na] = Object.assign({}, state.lessons[idA], { id: na });
        d2[na] = slotB;
      } else d2[idA] = slotB;
    }
    // B 侧：第 w2 周 slotB 的课 → 第 w1 周 slotA
    if (idB) {
      delete d2[idB];
      if (d1[idB]) {
        var nb = genId();
        LO[nb] = Object.assign({}, state.lessons[idB], { id: nb });
        d1[nb] = slotA;
      } else d1[idB] = slotA;
    }
    var confs = [];
    var c1 = findConflicts(d1, LO), c2 = findConflicts(d2, LO);
    if (c1.length) confs.push('第' + w1 + '周' + conflictMessage(c1));
    if (c2.length) confs.push('第' + w2 + '周' + conflictMessage(c2));
    if (confs.length) return { ok: false, msg: '调整后' + confs.join('；'), conflicts: true };
    mutate(function (s) {
      for (var nid in LO) if (!s.lessons[nid]) s.lessons[nid] = LO[nid];
      if (!s.weeks[w1]) s.weeks[w1] = { assign: resolveTemplate(w1) };
      s.weeks[w1].assign = d1;
      if (w2 !== w1) {
        if (!s.weeks[w2]) s.weeks[w2] = { assign: resolveTemplate(w2) };
        s.weeks[w2].assign = d2;
      }
    });
    return { ok: true, idA: idA, idB: idB };
  }
  function opMove(w, id, targetSlot) {
    return commitWeek(w, function (d) {
      if (!d[id]) return '该课程本周没有排课';
      if (d[id] === targetSlot) return '课程已在该节次';
      d[id] = targetSlot;
      return null;
    });
  }
  function opRemove(w, id) {
    return commitWeek(w, function (d) { delete d[id]; return null; });
  }
  function opAddToWeek(w, slot, fields) {
    var id = genId();
    var nl = Object.assign({ id: id, parity: 'all' }, fields);
    var LO = Object.assign({}, state.lessons); LO[id] = nl;
    return commitWeek(w, function (d) { d[id] = slot; return null; }, function (s) { s.lessons[id] = nl; }, LO);
  }
  function opAddToTemplate(w, slot, fields) {
    var id = genId();
    var nl = Object.assign({ id: id, parity: 'all' }, fields);
    var LO = Object.assign({}, state.lessons); LO[id] = nl;
    var assignT = Object.assign({}, state.template.assign); assignT[id] = slot;
    for (var i = 1; i <= 2; i++) {
      var conf = findConflicts(resolveTemplateWith(assignT, LO, i), LO);
      if (conf.length) return { ok: false, msg: (i === 1 ? '单周' : '双周') + '模板该节已有课，无法每周生效；可改为「仅本周」' };
    }
    if (state.weeks[w]) {
      var c2 = findConflicts(Object.assign({}, state.weeks[w].assign, (function () { var o = {}; o[id] = slot; return o; })()), LO);
      if (c2.length) return { ok: false, msg: '本周已单独调整且该节已有课，无法同时加入模板' };
    }
    mutate(function (s) {
      s.lessons[id] = nl; s.template.assign[id] = slot;
      if (s.weeks[w]) s.weeks[w].assign[id] = slot;
    });
    return { ok: true };
  }
  function opSetLesson(w, slot, courseName) {
    var assign = getAssign(w);
    // 「该节改上某课」语义：该节上已有的初三（2）班课程让位（仅本周移除），
    // 其他班级/其他网格的课程（如教师自班课）不受影响
    var curId = null;
    for (var ci in assign) {
      var cl = state.lessons[ci]; if (!cl) continue;
      if (cl.cls === CLASS_NAME && assign[ci] === slot) { curId = ci; break; }
    }
    if (curId && state.lessons[curId] && state.lessons[curId].course === courseName) {
      return { ok: false, msg: slotLabel(slot) + '本周已经是「' + courseName + '」课，无需调整' };
    }
    var teacher = null;
    for (var id in state.lessons) {
      var l = state.lessons[id];
      if (l.cls === CLASS_NAME && l.course === courseName) { teacher = l.teacher; break; }
    }
    var newId = genId();
    var nl = { id: newId, course: courseName, teacher: teacher || '待定', cls: CLASS_NAME, parity: 'all' };
    var LO = Object.assign({}, state.lessons); LO[newId] = nl;
    var r = commitWeek(w, function (d) {
      if (curId) delete d[curId];
      d[newId] = slot;
      return null;
    }, function (s) { s.lessons[newId] = nl; }, LO);
    if (!r.ok) return r;
    return { ok: true, replaced: curId && state.lessons[curId] ? state.lessons[curId].course : null };
  }
  function opUpdateLesson(id, fields) {
    var draftL = Object.assign({}, state.lessons);
    draftL[id] = Object.assign({}, state.lessons[id], fields);
    for (var i = 1; i <= 2; i++) {
      var conf = findConflicts(resolveTemplateWith(state.template.assign, draftL, i), draftL);
      if (conf.length) return { ok: false, msg: '修改后将在' + (i === 1 ? '单周' : '双周') + '产生冲突：' + conflictMessage(conf) };
    }
    for (var w in state.weeks) {
      var c2 = findConflicts(state.weeks[w].assign, draftL);
      if (c2.length) return { ok: false, msg: '修改后将使第' + w + '周出现冲突：' + conflictMessage(c2) };
    }
    mutate(function (s) { Object.assign(s.lessons[id], fields); });
    return { ok: true };
  }
  function opResetWeek(w) {
    if (!state.weeks[w]) return { ok: false, msg: '本周未做过调整，无需恢复' };
    mutate(function (s) { delete s.weeks[w]; });
    return { ok: true };
  }
  function opSetNote(w, text) {
    mutate(function (s) {
      if (text) s.weekNotes[w] = text; else delete s.weekNotes[w];
    });
  }

  /* ---------------- 文本指令解析 ---------------- */
  function cnNum(raw) {
    raw = String(raw || '').replace(/\s+/g, '');
    if (/^[0-9]+$/.test(raw)) return parseInt(raw, 10);
    if (raw === '十') return 10;
    if (raw.indexOf('十') >= 0) {
      var pp = raw.split('十');
      var a = pp[0] ? NUM_MAP[pp[0]] : 1, b = pp[1] ? NUM_MAP[pp[1]] : 0;
      if (a == null || b == null) return null;
      return a * 10 + b;
    }
    return NUM_MAP[raw] || null;
  }
  function periodTokenToKey(tok) {
    tok = tok.replace(/\s+/g, '');
    if (tok === '晨会自习' || tok === '晨会') return 'chenhui';
    if (tok === '延时二') return 'p9';
    if (tok === '延时一') return 'p8';
    if (tok === '个辅') return 'gefu';
    var m = tok.match(/^第([0-9一二三四五六七八九十]+)节$/);
    if (!m) return null;
    var n = cnNum(m[1]);
    if (!n) return null;
    return PERIOD_BY_KEY['p' + n] ? ('p' + n) : null;
  }
  function parseCommand(text) {
    var t = String(text || '').trim()
      .replace(/星期|礼拜/g, '周')
      .replace(/的/g, '')
      .replace(/[，,。；;！!？?\s]+/g, ' ');
    if (!t) return { error: '请输入调整指令，例：周一第2节和周三第3节对调' };
    if (/不上|不排|取消|去掉|删除|清空/.test(t)) return { error: '暂不支持取消类指令：可双击课程卡片，用「从本周移除」处理' };
    var refRe = /(?:(第)?\s*([0-9一二三四五六七八九十]{1,3})\s*周)?\s*周\s*([一二三四五])\s*?(晨会自习|晨会|延时[一二]|个辅|第\s*[0-9一二三四五六七八九十]+\s*节)/g;
    var refs = [], m, firstEnd = -1, badWeek = null;
    while ((m = refRe.exec(t)) !== null) {
      var day = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5 }[m[3]];
      var pkey = periodTokenToKey(m[4]);
      var wk = m[2] ? cnNum(m[2]) : null;
      if (m[2] && (wk == null || wk < 1 || wk > SEED.semester.totalWeeks)) { badWeek = m[2]; continue; }
      if (day && pkey) {
        refs.push({ week: wk, day: day, pkey: pkey });
        if (firstEnd < 0) firstEnd = m.index + m[0].length;
      }
    }
    if (badWeek) return { error: '周数「' + badWeek + '」超出范围（第1-' + SEED.semester.totalWeeks + '周），例：第15周周一第2节' };
    if (refs.length === 1) {
      // 排课指令：周X第N节（上/改成/换成）某课程
      if (/对调|互换|交换/.test(t)) return { error: '「对调」需要两个课位，例：周一第2节和周三第3节对调' };
      if (/移到|移至|调到|调至|换到|换至|放到|挪到|搬到/.test(t)) return { error: '「移到」需要写出目标课位，例：把周一第2节移到周三第3节' };
      var rest = t.slice(firstEnd).replace(/^\s*(?:和|与|再)\s*/, '');
      rest = rest.replace(/^(?:设置为|设为|改成|改为|换成|安排|改|换|上|放)\s*/, '');
      var course = rest.replace(/\s+/g, '').replace(/一节/, '').replace(/(?:课|了)+$/, '');
      if (!course) return { error: '请写明要上的课程，例：周一第2节上数学' };
      if (course.length > 12) return { error: '课程名过长（最多12字），例：周一第2节上数学' };
      return { set: true, a: refs[0].day + ':' + refs[0].pkey, course: course, w: refs[0].week };
    }
    if (refs.length < 2) return { error: '未识别出课位，请按「周X第N节」书写，例：周一第2节上数学，或周一第2节和周三第3节对调' };
    var a = refs[0], b = refs[1];
    if (a.day === b.day && a.pkey === b.pkey) {
      var ea = (a.week != null) ? a.week : selectedWeek, eb = (b.week != null) ? b.week : selectedWeek;
      if (ea === eb) return { error: '两个课位相同，无需调整' };
    }
    var isMove = /移到|移至|调到|调至|换到|换至|放到|挪到|搬到/.test(t);
    return { a: a.day + ':' + a.pkey, b: b.day + ':' + b.pkey, aWeek: a.week, bWeek: b.week, move: isMove };
  }
  function runCommand(text) {
    var c = parseCommand(text);
    if (c.error) { toast(c.error, 'error', 5000); return; }
    if (c.set) {
      var w = (c.w != null) ? c.w : selectedWeek;
      var r0 = opSetLesson(w, c.a, c.course);
      if (!r0.ok) { toast(r0.msg, 'error', 6500); return; }
      var nl = null, as2 = getAssign(w);
      for (var id2 in as2) {
        if (as2[id2] === c.a && state.lessons[id2] && state.lessons[id2].course === c.course) { nl = state.lessons[id2]; break; }
      }
      var inMyGrid = nl && (PAGE === 'class' ? nl.cls === CLASS_NAME : nl.teacher === OWNER);
      toast('已设置：第' + w + '周' + slotLabel(c.a) + ' 上「' + c.course + '」' + (nl && nl.teacher && nl.teacher !== '待定' ? '（' + nl.teacher + '）' : '') +
        (r0.replaced ? '；原「' + r0.replaced + '」该周该节移除，其他周不变' : '（该节原本空闲）') +
        (inMyGrid ? '' : '；已排入另一张课表'), 'success', 5600);
      return;
    }
    var wA = (c.aWeek != null) ? c.aWeek : selectedWeek;
    var wB = (c.bWeek != null) ? c.bWeek : selectedWeek;
    if (wA !== wB) {
      if (c.move) { toast('跨周调整请使用「对调」：例：第15周周一第2节和第16周周三第3节对调', 'error', 6000); return; }
      var rc = opSwapAcrossWeeks(wA, c.a, wB, c.b);
      if (!rc.ok) { toast(rc.msg, 'error', 6500); return; }
      var sA = '第' + wA + '周' + slotLabel(c.a) + (rc.idA ? '「' + lessonLabel(rc.idA) + '」' : '（原无课）');
      var sB = '第' + wB + '周' + slotLabel(c.b) + (rc.idB ? '「' + lessonLabel(rc.idB) + '」' : '（原无课）');
      toast((rc.idA && rc.idB ? '已跨周对调：' : '已跨周移动：') + sA + ' ⇄ ' + sB, 'success', 5600);
      return;
    }
    var assign = getAssign(wA);
    var idA = idAtSlot(assign, c.a), idB = idAtSlot(assign, c.b);
    if (c.move) {
      if (!idA) { toast(slotLabel(c.a) + '本周没有课程', 'error'); return; }
      if (idB) {
        var r1 = opSwap(wA, idA, idB);
        if (r1.ok) toast('目标节已有课，已自动对调：' + lessonLabel(idA) + ' ⇄ ' + lessonLabel(idB), 'success', 4600);
        else toast(r1.msg, 'error', 6000);
      } else {
        var r2 = opMove(wA, idA, c.b);
        if (r2.ok) toast('已移动：' + lessonLabel(idA) + ' → ' + slotLabel(c.b), 'success');
        else toast(r2.msg, 'error', 6000);
      }
    } else {
      if (!idA || !idB) {
        toast((!idA ? slotLabel(c.a) : slotLabel(c.b)) + '本周没有课程，无法对调', 'error');
        return;
      }
      var r3 = opSwap(wA, idA, idB);
      if (r3.ok) toast('已对调：' + lessonLabel(idA) + ' ⇄ ' + lessonLabel(idB), 'success', 4600);
      else toast(r3.msg, 'error', 6000);
    }
  }

  /* ---------------- 渲染 ---------------- */
  function render() {
    if (pickedId && !slotOf(selectedWeek, pickedId)) clearPicked();
    renderHeaderMeta();
    renderWeekBar();
    renderMain();
    renderNote();
  }
  function renderHeaderMeta() {
    var tag = $('#weekParityTag');
    var p = parityOfWeek(selectedWeek);
    tag.textContent = '第' + selectedWeek + '周 · ' + (p === 'odd' ? '单周' : '双周');
    tag.className = 'parity-tag ' + p;
    var et = $('#editedTag');
    if (isEdited(selectedWeek)) et.classList.remove('hidden'); else et.classList.add('hidden');
  }
  function renderWeekBar() {
    var bar = $('#weekBar');
    bar.innerHTML = '';
    var cw = currentWeekNum();
    if (cw && cw !== selectedWeek) {
      var back = document.createElement('button');
      back.className = 'week-chip now-btn';
      back.textContent = '回到本周（第' + cw + '周）';
      back.addEventListener('click', function () { selectWeek(cw); });
      bar.appendChild(back);
    }
    var _loop = function (w) {
      var mon = weekMonday(w);
      var fri = new Date(mon); fri.setDate(fri.getDate() + 4);
      var chip = document.createElement('button');
      chip.className = 'week-chip' + (w === selectedWeek ? ' active' : '');
      chip.title = '第' + w + '周 ' + fmtMD(mon) + '-' + fmtMD(fri) + '（' + (parityOfWeek(w) === 'odd' ? '单周' : '双周') + '）' + (isEdited(w) ? ' · 已单独调整' : '');
      chip.innerHTML = '<span class="wc-title">第' + w + '周 <i class="wc-parity ' + parityOfWeek(w) + '">' + (parityOfWeek(w) === 'odd' ? '单' : '双') + '</i></span>' +
        '<span class="wc-date">' + fmtMD(mon) + '-' + fmtMD(fri) + '</span>' +
        (w === cw ? '<span class="wc-now">本周</span>' : '') +
        (isEdited(w) ? '<i class="wc-dot" title="本周已单独调整"></i>' : '');
      chip.addEventListener('click', function () { selectWeek(w); });
      bar.appendChild(chip);
    };
    for (var w = 1; w <= SEED.semester.totalWeeks; w++) _loop(w);
    var active = bar.querySelector('.week-chip.active');
    if (active && active.scrollIntoView) {
      try { active.scrollIntoView({ inline: 'center', block: 'nearest' }); } catch (e) {}
    }
  }
  function cardHTML(l) {
    var badge = l.parity !== 'all'
      ? '<span class="pbadge ' + l.parity + '">' + (l.parity === 'odd' ? '单' : '双') + '</span>' : '';
    var sub = PAGE === 'class' ? esc(l.teacher) : esc(l.cls);
    return '<div class="card" draggable="true" data-id="' + l.id + '" data-subject="' + esc(subjectKey(l.course)) + '" tabindex="0" title="拖拽到目标节次换位；双击编辑">' +
      '<div class="c-top"><span class="c-name">' + esc(l.course) + '</span>' + badge + '</div>' +
      '<div class="c-sub">' + sub + '</div>' +
      '<button class="c-edit" title="编辑课程" data-edit="' + l.id + '" aria-label="编辑课程"><svg viewBox="0 0 24 24" width="11" height="11" aria-hidden="true"><path d="M3 17.25V21h3.75L17.8 9.94l-3.75-3.75L3 17.25zM20.7 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z" fill="currentColor"/></svg></button>' +
      '</div>';
  }
  function renderMain() {
    var w = selectedWeek;
    var assign = getAssign(w);
    var grid = {};
    for (var id in assign) {
      var l = state.lessons[id]; if (!l) continue;
      if (PAGE === 'class' && l.cls !== CLASS_NAME) continue;
      if (PAGE === 'teacher' && l.teacher !== OWNER) continue;
      (grid[assign[id]] = grid[assign[id]] || []).push(l);
    }
    var mon = weekMonday(w);
    var html = '<thead><tr><th class="col-period corner"><span class="day-name">节次</span></th>';
    for (var d = 1; d <= 5; d++) {
      var dt = new Date(mon); dt.setDate(dt.getDate() + d - 1);
      html += '<th class="col-day' + (sameDay(dt, new Date()) ? ' today' : '') + '"><span class="day-name">' + DAY_NAMES[d] + '</span><span class="day-date">' + fmtMD(dt) + '</span></th>';
    }
    html += '</tr></thead><tbody>';
    SEED.periods.forEach(function (per) {
      if (per.break) {
        html += '<tr class="break-row"><td class="col-period">' + per.name + '</td><td colspan="5">· ' + per.name + '　' + per.time + ' ·</td></tr>';
        return;
      }
      html += '<tr><td class="col-period"><span class="per-name">' + per.name + '</span>' + (per.time ? '<span class="per-time">' + per.time + '</span>' : '') + '</td>';
      for (var d2 = 1; d2 <= 5; d2++) {
        var slot = d2 + ':' + per.key;
        var ls = grid[slot] || [];
        html += '<td class="slot" data-slot="' + slot + '">';
        ls.forEach(function (l) { html += cardHTML(l); });
        if (!ls.length) html += '<div class="slot-empty" title="点击添加课程"><span>＋</span></div>';
        html += '</td>';
      }
      html += '</tr>';
    });
    html += '</tbody>';
    $('#grid').innerHTML = html;
    if (pickedId) {
      var pc = document.querySelector('.card[data-id="' + pickedId + '"]');
      if (pc) pc.classList.add('picked');
    }
    bindGridEvents();
  }
  function renderNote() {
    var el = $('#noteBar');
    var note = (state.weekNotes || {})[selectedWeek];
    if (note) {
      el.innerHTML = '<b>本周备注</b><span>' + esc(note) + '</span>';
      el.classList.remove('hidden');
    } else el.classList.add('hidden');
  }
  function selectWeek(w) {
    selectedWeek = w;
    setUI({ lastWeek: w });
    render();
  }

  /* ---------------- 拖拽 / 点选 ---------------- */
  var dragId = null;
  function clearDropHints() { document.querySelectorAll('td.slot.drop-hint').forEach(function (td) { td.classList.remove('drop-hint'); }); }
  function clearPicked() {
    pickedId = null;
    $('#pickBar').classList.add('hidden');
    document.querySelectorAll('.card.picked').forEach(function (c) { c.classList.remove('picked'); });
  }
  function showPick() {
    var l = lessonOf(pickedId);
    $('#pickName').textContent = l ? (l.course + '（' + (PAGE === 'class' ? l.teacher : l.cls) + '）') : '';
    $('#pickBar').classList.remove('hidden');
  }
  function applyOp(r, okMsg) {
    if (r.ok) { if (okMsg) toast(okMsg, 'success', 4600); return true; }
    toast(r.msg, 'error', 6500);
    return false;
  }
  function handleCardClick(id) {
    if (pickedId === id) { clearPicked(); return; }
    if (pickedId) {
      var src = pickedId; clearPicked();
      applyOp(opSwap(selectedWeek, src, id), '已对调：' + lessonLabel(src) + ' ⇄ ' + lessonLabel(id));
      return;
    }
    pickedId = id;
    var card = document.querySelector('.card[data-id="' + id + '"]');
    if (card) card.classList.add('picked');
    showPick();
  }
  function handleDrop(id, slot) {
    var occ = lessonAt(selectedWeek, slot);
    if (occ && occ.id === id) return;
    if (occ) applyOp(opSwap(selectedWeek, id, occ.id), '已对调：' + lessonLabel(id) + ' ⇄ ' + lessonLabel(occ.id));
    else applyOp(opMove(selectedWeek, id, slot), '已移动：' + lessonLabel(id) + ' → ' + slotLabel(slot));
  }
  function bindGridEvents() {
    var gridEl = $('#grid');
    gridEl.querySelectorAll('.card').forEach(function (card) {
      card.addEventListener('dragstart', function (e) {
        dragId = card.dataset.id;
        card.classList.add('dragging');
        try { e.dataTransfer.setData('text/plain', dragId); e.dataTransfer.effectAllowed = 'move'; } catch (_) {}
      });
      card.addEventListener('dragend', function () {
        dragId = null; card.classList.remove('dragging'); clearDropHints();
      });
      card.addEventListener('click', function (e) {
        e.stopPropagation();
        if (e.target.closest('.c-edit')) return;
        handleCardClick(card.dataset.id);
      });
      card.addEventListener('dblclick', function (e) {
        e.preventDefault(); e.stopPropagation();
        openEditDialog(card.dataset.id);
      });
    });
    gridEl.querySelectorAll('.c-edit').forEach(function (btn) {
      btn.addEventListener('click', function (e) { e.stopPropagation(); openEditDialog(btn.dataset.edit); });
    });
    gridEl.querySelectorAll('td.slot').forEach(function (td) {
      td.addEventListener('dragover', function (e) {
        if (dragId) { e.preventDefault(); td.classList.add('drop-hint'); }
      });
      td.addEventListener('dragleave', function () { td.classList.remove('drop-hint'); });
      td.addEventListener('drop', function (e) {
        e.preventDefault(); td.classList.remove('drop-hint');
        var id = dragId;
        if (!id && e.dataTransfer) { try { id = e.dataTransfer.getData('text/plain'); } catch (_) {} }
        if (id) handleDrop(id, td.dataset.slot);
      });
      td.addEventListener('click', function (e) {
        if (e.target.closest('.card')) return;
        if (pickedId) {
          var src = pickedId; clearPicked();
          var occ = lessonAt(selectedWeek, td.dataset.slot);
          if (occ && occ.id === src) return;
          if (occ) applyOp(opSwap(selectedWeek, src, occ.id), '已对调：' + lessonLabel(src) + ' ⇄ ' + lessonLabel(occ.id));
          else applyOp(opMove(selectedWeek, src, td.dataset.slot), '已移动：' + lessonLabel(src) + ' → ' + slotLabel(td.dataset.slot));
          return;
        }
        openAddDialog(td.dataset.slot);
      });
    });
  }

  /* ---------------- 弹窗 ---------------- */
  var dlgEdit = $('#dlgEdit'), dlgAdd = $('#dlgAdd'), dlgNote = $('#dlgNote'), dlgConfirm = $('#dlgConfirm'), dlgSync = $('#dlgSync');
  var editId = null, addSlot = null, confirmCb = null;
  [dlgEdit, dlgAdd, dlgNote, dlgConfirm].forEach(function (d) {
    if (d) d.addEventListener('submit', function (e) { e.preventDefault(); });
  });

  function openEditDialog(id) {
    var l = lessonOf(id); if (!l) return;
    editId = id;
    $('#fCourse').value = l.course;
    $('#fPerson').value = (PAGE === 'class' ? l.teacher : l.cls);
    $('#fParity').value = l.parity;
    dlgEdit.showModal();
  }
  function openAddDialog(slot) {
    addSlot = slot;
    $('#aTitle').textContent = '添加课程 · ' + slotLabel(slot);
    $('#aCourse').value = '';
    $('#aPerson').value = (PAGE === 'teacher' ? OWNER : '');
    $('#aParity').value = 'all';
    var weekRadio = document.querySelector('input[name=aScope][value=week]');
    if (weekRadio) weekRadio.checked = true;
    dlgAdd.showModal();
  }
  function openNoteDialog() {
    $('#nText').value = (state.weekNotes || {})[selectedWeek] || '';
    dlgNote.showModal();
  }
  var confirmCancelCb = null;
  function confirmBox(msg, cb, onCancel) {
    $('#confirmMsg').textContent = msg;
    confirmCb = cb;
    confirmCancelCb = onCancel || null;
    dlgConfirm.showModal();
  }

  /* ---------------- Toast ---------------- */
  var toastTimer = null;
  function toast(msg, type, ms) {
    var el = $('#toast');
    el.textContent = msg;
    el.className = 'toast show ' + (type || 'info');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, ms || 3200);
  }

  /* ---------------- 顶栏动作 ---------------- */
  function initTopbar() {
    $('#undoBtn').addEventListener('click', undo);

    var resetBtn = $('#resetBtn'), resetArm = null;
    resetBtn.addEventListener('click', function () {
      if (!isEdited(selectedWeek)) { toast('本周未做过调整，无需恢复', 'info'); return; }
      if (!resetBtn.classList.contains('arm')) {
        resetBtn.classList.add('arm');
        resetBtn.textContent = '确认恢复本周？';
        resetArm = setTimeout(disarm, 3000);
        return;
      }
      clearTimeout(resetArm); disarm();
      var r = opResetWeek(selectedWeek);
      if (r.ok) toast('本周已恢复为默认课表（其他周不变）', 'success');
    });
    function disarm() { resetBtn.classList.remove('arm'); resetBtn.textContent = '恢复本周默认'; }

    $('#exportBtn').addEventListener('click', function () {
      var blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      var d = new Date();
      a.download = '课表数据备份_' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '.json';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 3000);
      toast('已导出全部课表数据（JSON 备份）', 'success');
    });
    $('#importBtn').addEventListener('click', function () { $('#importFile').click(); });
    $('#importFile').addEventListener('change', function (e) {
      var f = e.target.files[0]; if (!f) return;
      var rd = new FileReader();
      rd.onload = function () {
        try {
          var s = JSON.parse(rd.result);
          if (!s || s.version !== SEED.version || !s.lessons || !s.template) throw new Error('format');
          confirmBox('导入将覆盖当前所有周次的课表调整与备注，确定继续？', function () {
            mutate(function (st) {
              Object.assign(st, s);
              st.weeks = s.weeks || {}; st.weekNotes = s.weekNotes || {};
            });
            toast('导入成功', 'success');
          });
        } catch (err) { toast('导入失败：文件格式不正确', 'error'); }
      };
      rd.readAsText(f, 'utf-8');
      e.target.value = '';
    });
  }

  /* ---------------- 指令栏 ---------------- */
  function initCmd() {
    $('#cmdBtn').addEventListener('click', function () { runCommand($('#cmdInput').value); });
    $('#cmdInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') runCommand(e.target.value); });
    document.querySelectorAll('[data-cmd]').forEach(function (b) {
      b.addEventListener('click', function () { $('#cmdInput').value = b.dataset.cmd; runCommand(b.dataset.cmd); });
    });
  }

  /* ---------------- 弹窗事件 ---------------- */
  function initDialogs() {
    $('#btnEditSave').addEventListener('click', function (e) {
      e.preventDefault();
      var fields = { course: $('#fCourse').value.trim(), parity: $('#fParity').value };
      if (!fields.course) { toast('课程名不能为空', 'error'); return; }
      if (PAGE === 'class') fields.teacher = $('#fPerson').value.trim() || '待定';
      else fields.cls = $('#fPerson').value.trim() || '待定';
      var r = opUpdateLesson(editId, fields);
      if (!r.ok) { toast(r.msg, 'error', 6500); return; }
      dlgEdit.close();
      toast('已保存课程信息（同步到所有周与另一张课表）', 'success');
    });
    $('#btnEditCancel').addEventListener('click', function (e) { e.preventDefault(); dlgEdit.close(); });
    $('#btnEditRemove').addEventListener('click', function (e) {
      e.preventDefault();
      var r = opRemove(selectedWeek, editId);
      if (r.ok) { dlgEdit.close(); toast('已从本周移除该课程（其他周不变，可撤销）', 'success'); }
      else toast(r.msg, 'error', 6000);
    });

    $('#btnAddSave').addEventListener('click', function (e) {
      e.preventDefault();
      var fields = { course: $('#aCourse').value.trim(), parity: $('#aParity').value };
      if (!fields.course) { toast('课程名不能为空', 'error'); return; }
      if (PAGE === 'class') fields.teacher = $('#aPerson').value.trim() || '待定';
      else fields.cls = $('#aPerson').value.trim() || '待定';
      var scopeEl = document.querySelector('input[name=aScope]:checked');
      var scope = scopeEl ? scopeEl.value : 'week';
      var r = scope === 'template' ? opAddToTemplate(selectedWeek, addSlot, fields) : opAddToWeek(selectedWeek, addSlot, fields);
      if (!r.ok) { toast(r.msg, 'error', 6500); return; }
      dlgAdd.close();
      toast(scope === 'template' ? '已加入课程模板：每周该节次生效' : '已加入本周课表', 'success');
    });
    $('#btnAddCancel').addEventListener('click', function (e) { e.preventDefault(); dlgAdd.close(); });

    $('#btnNoteSave').addEventListener('click', function (e) {
      e.preventDefault();
      opSetNote(selectedWeek, $('#nText').value.trim());
      dlgNote.close();
      toast('本周备注已保存', 'success');
    });
    $('#btnNoteCancel').addEventListener('click', function (e) { e.preventDefault(); dlgNote.close(); });

    $('#btnConfirmOk').addEventListener('click', function (e) {
      e.preventDefault(); dlgConfirm.close();
      if (confirmCb) { var cb = confirmCb; confirmCb = null; cb(); }
    });
    $('#btnConfirmCancel').addEventListener('click', function (e) {
      e.preventDefault(); dlgConfirm.close();
      if (confirmCancelCb) { var c = confirmCancelCb; confirmCancelCb = null; c(); }
    });

    $('#noteBtn').addEventListener('click', openNoteDialog);
  }

  /* ---------------- 云端同步（多设备共享） ---------------- */
  var sync = { lastAcked: state.meta.rev || 0, lastPull: 0, pushing: false, queued: false, pulling: false, failCount: 0, chan: {} };
  var connectRetryTimer = null;
  // 双服务商双写 + 只读应急源：写仅发给 MantleDB 与 JsonStorage（两家独立服务商，域名/公司均不同）。
  // textdb 写接口已于 2026-12 下旬失效（POST 返回 404），降级为只读应急源：仅当双写全挂时提供最后一份可读数据。
  function cloudEndpoints() {
    return [
      { id: 'mantle', kind: 'mantle', name: 'MantleDB', url: MANTLE_URL, key: '', write: true },
      { id: 'jsonstore', kind: 'jsonstore', name: 'JsonStorage', url: JSONSTORE_URL, key: JSONSTORE_KEY, write: true },
      { id: 'textdb1', kind: 'textdb', name: 'TextDB·1', url: CLOUD_API + DEFAULT_SHARE, key: DEFAULT_SHARE, write: false },
      { id: 'textdb2', kind: 'textdb', name: 'TextDB·2', url: CLOUD_API + MIRROR_SHARE, key: MIRROR_SHARE, write: false }
    ];
  }

  function setBadge(st) {
    var b = $('#syncBadge'); if (!b) return;
    b.className = 'btn ghost small sync-badge sync-' + st;
    var map = {
      ok: ['已同步', '课表已同步到云端，所有设备打开本页都能看到（点击查看设备同步说明）'],
      busy: ['同步中…', '正在把最新课表同步到云端'],
      off: ['离线保存', '暂时连不上云端（正在自动重试），修改已保存在本机，恢复后自动补传']
    };
    var m = map[st] || map.ok;
    b.innerHTML = '<i class="dot"></i>' + m[0];
    b.title = m[1];
  }

  function queuePush() {
    clearTimeout(pushTimer);
    sync.queued = true;
    pushTimer = setTimeout(function () { pushRemote(); }, 1200);
  }

  function noteChan(ep, ok) { sync.chan[ep.id] = { ok: !!ok, at: Date.now() }; }
  function pushTo(ep, val, onDone) {
    var ctl = window.AbortController ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { try { ctl.abort(); } catch (e) {} }, 20000) : null;
    var method = ep.kind === 'jsonstore' ? 'PUT' : 'POST';
    var headers = { 'Content-Type': 'application/json' };
    if (ep.kind === 'jsonstore') headers['X-Bin-Key'] = ep.key;
    var body = ep.kind === 'textdb' ? JSON.stringify({ id: ep.key, value: val }) : val;
    fetch(ep.url, { method: method, headers: headers, body: body, signal: ctl ? ctl.signal : undefined })
      .then(function (r) { if (timer) clearTimeout(timer); noteChan(ep, r.ok); onDone(r.ok); })
      .catch(function () { if (timer) clearTimeout(timer); noteChan(ep, false); onDone(false); });
  }
  function pushRemote(cb) {
    clearTimeout(pushTimer); sync.queued = false;
    sync.pushing = true; setBadge('busy');
    var val = JSON.stringify(state);
    var eps = cloudEndpoints().filter(function (ep) { return ep.write; }), done = [], ok = [];
    eps.forEach(function (ep, i) {
      done[i] = false; ok[i] = false;
      pushTo(ep, val, function (good) { done[i] = true; ok[i] = good; settlePush(eps.length, done, ok, cb); });
    });
  }
  function settlePush(n, done, ok, cb) {
    for (var i = 0; i < n; i++) if (!done[i]) return;
    var anyOk = false;
    for (var j = 0; j < n; j++) if (ok[j]) { anyOk = true; break; }
    if (anyOk) {
      sync.pushing = false;
      sync.failCount = 0;
      sync.lastAcked = Math.max(sync.lastAcked, state.meta.rev || 0);
      sync.lastPull = Date.now();
      setBadge('ok'); fillSyncPanel();
      if (cb) cb(true);
    } else {
      sync.pushing = false;
      sync.failCount = Math.min((sync.failCount || 0) + 1, 5);
      setBadge(sync.failCount >= 3 ? 'off' : 'busy'); fillSyncPanel();
      toast('云端同步失败，修改已保存在本机，稍后自动重试', 'error', 5000);
      clearTimeout(pushTimer);
      pushTimer = setTimeout(function () { pushRemote(); }, 6000);
      sync.queued = true;
      if (cb) cb(false);
    }
  }

  function pullFrom(ep, cb) {
    var ctl = window.AbortController ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { try { ctl.abort(); } catch (e) {} }, 12000) : null;
    var opt = { method: 'GET', cache: 'no-store' };
    if (ctl) opt.signal = ctl.signal;
    fetch(ep.url + '?t=' + Date.now(), opt)
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
      .then(function (txt) {
        if (timer) clearTimeout(timer);
        var data = null;
        try {
          if (ep.kind === 'textdb') {
            var wrap = JSON.parse(txt);
            if (wrap && typeof wrap.value === 'string' && wrap.value.trim()) data = JSON.parse(wrap.value);
          } else if (txt && txt.trim()) {
            data = JSON.parse(txt);
          }
        } catch (e) { data = null; }
        noteChan(ep, !!data);
        cb(data, null);
      })
      .catch(function (err) {
        if (timer) clearTimeout(timer);
        noteChan(ep, false);
        cb(null, err || new Error('network'));
      });
  }
  function pullRemote(cb) {
    if (sync.pulling) { if (cb) cb(null, new Error('busy')); return; }
    sync.pulling = true;
    var eps = cloudEndpoints(), got = [], done = 0;
    eps.forEach(function (ep) {
      pullFrom(ep, function (data, err) {
        done++;
        if (data && data.lessons && data.template) got.push(data);
        if (done === eps.length) {
          sync.pulling = false;
          if (!got.length) { cb(null, new Error('network')); return; }
          got.sort(function (a, b) { return ((b.meta && b.meta.rev) || 0) - ((a.meta && a.meta.rev) || 0); });
          sync.lastPull = Date.now();
          cb(got[0], null);
        }
      });
    });
  }

  function adoptRemote(data, opts) {
    if (!data || !data.lessons || !data.template || !data.template.assign) return false;
    opts = opts || {};
    ensureMeta(data);
    data.weeks = data.weeks || {}; data.weekNotes = data.weekNotes || {};
    state = data;
    undoStack.length = 0;
    try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (e) {}
    sync.lastAcked = Math.max(sync.lastAcked, state.meta.rev || 0);
    setBadge('ok');
    if (selectedWeek) render();
    fillSyncPanel();
    if (!opts || !opts.silent) toast('已从其他设备同步最新课表 ' + timeNow(), 'success');
    return true;
  }

  function pollRemote(force) {
    if (!force && document.hidden) return;
    if (sync.pushing || sync.queued || sync.pulling) return;
    pullRemote(function (data, err) {
      if (err) {
        sync.failCount = Math.min((sync.failCount || 0) + 1, 5);
        setBadge(sync.failCount >= 3 ? 'off' : 'busy'); fillSyncPanel();
        return;
      }
      sync.failCount = 0;
      if (!data || !data.lessons) { pushRemote(); return; }
      ensureMeta(data);
      var rrev = data.meta.rev || 0, lrev = state.meta.rev || 0;
      if (rrev > lrev) {
        if ((data.meta.deviceId || '') !== deviceId) adoptRemote(data);
        else { sync.lastAcked = Math.max(sync.lastAcked, rrev); setBadge('ok'); fillSyncPanel(); }
      } else if (rrev < lrev) {
        pushRemote();
      } else if ((data.meta.deviceId || '') !== deviceId && (data.meta.updatedAt || '') > (state.meta.updatedAt || '')) {
        adoptRemote(data);
      } else {
        setBadge('ok'); fillSyncPanel();
      }
    });
  }

  function syncNow(isFirst) {
    if (sync.pulling) return;
    setBadge('busy');
    pullRemote(function (data, err) {
      if (err) {
        sync.failCount = Math.min((sync.failCount || 0) + 1, 9);
        setBadge(sync.failCount >= 3 ? 'off' : 'busy');
        if (isFirst && sync.failCount === 1) toast('正在连接云端课表，稍候片刻…', 'info', 3000);
        if (isFirst && sync.failCount === 3) toast('云端暂时连不上，本机修改已保存；恢复连接后会自动同步', 'info', 6000);
        clearTimeout(connectRetryTimer);
        connectRetryTimer = setTimeout(function () { syncNow(false); }, 10000);
        return;
      }
      if (!data || !data.lessons) {
        pushRemote();
        if (isFirst) toast('已把本机课表上传到云端，其他设备打开本页即可看到', 'success', 6000);
        return;
      }
      ensureMeta(data);
      var lrev = state.meta.rev || 0, rrev = data.meta.rev || 0;
      if (lrev > rrev) { pushRemote(); return; }
      if (legacyData && legacyData.weeks && Object.keys(legacyData.weeks).length) {
        confirmBox('检测到本机保存有此前未同步到云端的课表调整。\n\n点「确定」：保留本机调整，并上传覆盖云端；\n点「取消」：采用云端最新课表（本机这份调整将被替换）。\n\n若其他设备刚调整过，建议选「取消」。', function () {
          state = ensureMeta(JSON.parse(JSON.stringify(legacyData)));
          legacyData = null;
          undoStack.length = 0;
          pushRemote(function () { toast('本机课表已上传，其他设备将同步到这份课表', 'success', 5000); });
        }, function () { legacyData = null; adoptRemote(data); });
        return;
      }
      if (lrev < rrev) {
        adoptRemote(data, { silent: true });
        touchBackup(data);
        if (isFirst) toast('已从云端加载共享课表', 'success');
        return;
      }
      if ((data.meta.deviceId || '') !== deviceId && (data.meta.updatedAt || '') > (state.meta.updatedAt || '')) {
        adoptRemote(data, { silent: true });
        if (isFirst) toast('已从云端加载共享课表', 'success');
      } else setBadge('ok');
      if (isFirst) touchBackup(data);
    });
  }

  // jsonstorage 免费档 30 天无写入即过期；每次打开页面后用云端最新数据轻量保活一次（rev 不变）
  function touchBackup(data) {
    try {
      var keepVal = JSON.stringify(data);
      fetch(JSONSTORE_URL, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Bin-Key': JSONSTORE_KEY }, body: keepVal })
        .then(function (r) { noteChan({ id: 'jsonstore' }, r.ok); fillSyncPanel(); })
        .catch(function () {});
    } catch (e) {}
  }

  function chanSummary() {
    var names = { mantle: 'MantleDB', jsonstore: 'JsonStorage', textdb1: 'TextDB·1', textdb2: 'TextDB·2' };
    return Object.keys(names).map(function (k) {
      var c = sync.chan[k];
      return names[k] + (c ? (c.ok ? '正常' : '不通') : '待检');
    }).join(' / ');
  }

  function fillSyncPanel() {
    var code = $('#shareCode'); if (!code) return;
    code.textContent = DEFAULT_SHARE;
    var info = $('#syncInfo');
    if (info) {
      var t = sync.lastPull ? new Date(sync.lastPull) : null;
      var status = (sync.pushing || sync.queued) ? '正在同步' : ((state.meta.rev || 0) <= sync.lastAcked ? '云端已是最新' : '待上传');
      info.textContent = '最近检查：' + (t ? pad(t.getHours()) + ':' + pad(t.getMinutes()) + ':' + pad(t.getSeconds()) : '尚未连接') + ' · 数据版本 r' + (state.meta.rev || 0) + ' · ' + status + ' · 双服务商冗余（' + chanSummary() + '）';
    }
  }

  function initSync() {
    if (!dlgSync) return;
    $('#syncBadge').addEventListener('click', function () { fillSyncPanel(); dlgSync.showModal(); });
    $('#btnCopyShare').addEventListener('click', function () {
      var text = DEFAULT_SHARE;
      var done = function () { toast('共享码已复制', 'success'); };
      var fallback = function () {
        var ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请手动选择共享码文本', 'error'); }
        ta.remove();
      };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback);
      else fallback();
    });
    $('#btnSyncPull').addEventListener('click', function () { toast('正在检查云端更新…', 'info', 2000); pollRemote(true); });
    $('#btnSyncPush').addEventListener('click', function () {
      confirmBox('将把本机当前课表上传并覆盖云端，其他设备下次同步时会采用这份课表。确定继续？', function () {
        pushRemote(function () { toast('已用本机课表覆盖云端', 'success'); });
      });
    });
    $('#btnSyncClose').addEventListener('click', function (e) { e.preventDefault(); dlgSync.close(); });
    window.addEventListener('online', function () { toast('网络已恢复，正在同步课表…', 'info', 3000); syncNow(false); });
    window.addEventListener('offline', function () { setBadge('off'); fillSyncPanel(); });
    setBadge('busy');
    syncNow(true);
    setInterval(function () { pollRemote(false); }, POLL_MS);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) pollRemote(false); });
    window.addEventListener('beforeunload', function () {
      if (!sync.pushing && (state.meta.rev || 0) > sync.lastAcked) {
        try {
          var keepVal = JSON.stringify(state);
          cloudEndpoints().forEach(function (ep) {
            if (!ep.write) return;
            var headers = { 'Content-Type': 'application/json' };
            if (ep.kind === 'jsonstore') headers['X-Bin-Key'] = ep.key;
            fetch(ep.url, { method: ep.kind === 'jsonstore' ? 'PUT' : 'POST', headers: headers, body: keepVal, keepalive: true });
          });
        } catch (e) {}
      }
    });
  }

  /* ---------------- 跨页同步 ---------------- */
  window.addEventListener('storage', function (e) {
    if (e.key !== LS_KEY || !e.newValue) return;
    try {
      state = ensureMeta(JSON.parse(e.newValue));
      state.weeks = state.weeks || {}; state.weekNotes = state.weekNotes || {};
      undoStack.length = 0;
      sync.lastAcked = Math.max(sync.lastAcked, state.meta.rev || 0); // 同机另一页会负责推送云端
      render();
      setStatus('已同步其他页面的修改 ' + timeNow());
    } catch (_) {}
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') clearPicked();
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z') && !e.target.closest('input,textarea')) {
      e.preventDefault(); undo();
    }
  });

  /* ---------------- 启动 ---------------- */
  function init() {
    state.weeks = state.weeks || {};
    state.weekNotes = state.weekNotes || {};
    var ui = getUI(), cw = currentWeekNum();
    selectedWeek = (ui.lastWeek >= 1 && ui.lastWeek <= SEED.semester.totalWeeks) ? ui.lastWeek : (cw || 1);
    initTopbar(); initCmd(); initDialogs();
    render();
    initSync();
    setStatus('已加载课表数据');
  }
  init();
})();
