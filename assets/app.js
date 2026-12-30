/*
 * 退后半步 · 觉察练习原型
 * app.js —— 单页体验逻辑（无依赖、不联网）
 *
 * 说明：这是可点击、可听、可保存觉察卡的前端原型。
 * 「个性化」目前由内置脚本 + 关键词归类模拟，没有真实调用大模型。
 */
(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const pad2 = (n) => String(n).padStart(2, "0");
  const reduceMotion = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  /* ============================================================
     觉察手记：只存本机 localStorage，不存原始输入
     ============================================================ */
  const STORE_KEY = "tuihou_notes_v1";

  function loadNotes() {
    try {
      const raw = window.localStorage.getItem(STORE_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      return arr
        .filter((n) => n && typeof n.insight === "string" && typeof n.ts === "number")
        .slice(0, 80);
    } catch (e) {
      return [];
    }
  }
  let notes = loadNotes();

  function persistNotes() {
    try {
      window.localStorage.setItem(STORE_KEY, JSON.stringify(notes.slice(0, 80)));
    } catch (e) {
      /* 隐私模式或存储被禁用时，手记只在本页内存里存在 */
    }
  }

  /* ============================================================
     运行状态
     ============================================================ */
  const state = {
    selectedTheme: null,
    activeTheme: null,
    voiceOn: true,
    session: null,
    currentNote: null,
    journalFrom: "home"
  };

  let activeToken = 0;
  let currentAbort = null;
  let progressRAF = 0;
  let toastTimer = null;
  let clearArmed = false;
  let clearResetTimer = null;

  /* ============================================================
     环境音：原创合成氛围音乐《星海微光》（本地 mp3，循环）
     讲话时压低（duck），留白与呼吸时慢慢浮上来；不抢人声。
     ============================================================ */
  const ambientEl = new Audio("assets/audio/ambient_starlight.mp3?v=3");
  ambientEl.loop = true;
  ambientEl.preload = "auto";
  ambientEl.volume = 0;

  const Ambient = (() => {
    let fadeTimer = null;
    let active = false;
    let muted = false;
    let ducked = false;
    const VOL_OPEN = 0.88;         // 呼吸 / 留白时：音乐托住整个空间
    const VOL_UNDER_VOICE = 0.50;  // 人声出现时：退半步，但仍然清楚可听

    function targetVolume() {
      if (!active || muted) return 0;
      return ducked ? VOL_UNDER_VOICE : VOL_OPEN;
    }

    function fadeTo(target, ms) {
      clearInterval(fadeTimer);
      fadeTimer = null;
      const from = ambientEl.volume;
      const to = Math.max(0, Math.min(1, target));
      const dur = Math.max(60, ms);
      if (Math.abs(to - from) < 0.002) {
        try { ambientEl.volume = to; } catch (e) {}
        return;
      }
      const started = performance.now();
      fadeTimer = setInterval(() => {
        const p = Math.min(1, (performance.now() - started) / dur);
        const e = p * p * (3 - 2 * p); // smoothstep，避免音量突变
        try { ambientEl.volume = Math.max(0, Math.min(1, from + (to - from) * e)); } catch (err) {}
        if (p >= 1) {
          clearInterval(fadeTimer);
          fadeTimer = null;
        }
      }, 40);
    }

    function refresh(ms) {
      fadeTo(targetVolume(), ms);
    }

    return {
      start() {
        active = true;
        muted = false;
        ducked = false;
        clearInterval(fadeTimer);
        fadeTimer = null;
        try {
          ambientEl.pause();
          ambientEl.currentTime = 0;
          ambientEl.volume = 0;
        } catch (e) {}
        try {
          const p = ambientEl.play();
          if (p && p.catch) {
            p.catch(() => {
              // 某些内嵌预览器会拦截多路音频：下一次轻触时再试一次
              const retry = () => { if (active) { try { const q = ambientEl.play(); if (q && q.catch) q.catch(() => {}); } catch (e) {} } };
              document.addEventListener("pointerdown", retry, { once: true });
            });
          }
        } catch (e) {}
        refresh(1400);
      },
      setMuted(m) {
        muted = !!m;
        refresh(muted ? 380 : 900);
      },
      // 人声响起时压低音乐，句子结束后再慢慢抬高
      duck(on) {
        ducked = !!on;
        if (!active) return;
        refresh(ducked ? 420 : 1400);
      },
      stop() {
        active = false;
        fadeTo(0, 900);
        setTimeout(() => {
          if (!active) {
            try { ambientEl.pause(); } catch (e) {}
          }
        }, 1000);
      }
    };
  })();

  /* ============================================================
     语音播放（本地 mp3 + 静音回退 + 拦截手势兜底）
     ============================================================ */
  const audioEl = new Audio();
  audioEl.preload = "auto";
  let activeSpeech = null;

  function audioMs(id) {
    try {
      if (typeof AUDIO_MANIFEST !== "undefined" && AUDIO_MANIFEST[id]) {
        return AUDIO_MANIFEST[id] * 1000;
      }
    } catch (e) {}
    const text = (typeof VOICE !== "undefined" && VOICE[id]) || "";
    return Math.max(1300, text.length * 230 + 350);
  }

  function speak(id, token) {
    return new Promise((resolve) => {
      let finished = false;
      let timer = null;

      const finish = (reason) => {
        if (finished) return;
        finished = true;
        if (timer) { clearTimeout(timer); timer = null; }
        audioEl.onended = null;
        audioEl.onerror = null;
        if (currentAbort === abort) currentAbort = null;
        if (activeSpeech === speechObj) activeSpeech = null;
        Ambient.duck(false);
        resolve(reason);
      };

      const abort = () => {
        try { audioEl.pause(); } catch (e) {}
        finish("skipped");
      };

      const speechObj = {
        id,
        token,
        // 用户中途关掉声音：停在当前位置，按剩余时长静默走完这一句，不打乱节奏
        goSilent() {
          if (finished) return;
          let remain = audioMs(id);
          try {
            if (isFinite(audioEl.duration) && audioEl.duration > 0) {
              remain = Math.max(250, (audioEl.duration - audioEl.currentTime) * 1000);
            }
          } catch (e) {}
          try { audioEl.pause(); } catch (e) {}
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => finish("muted"), remain);
        }
      };

      if (!state.voiceOn) {
        currentAbort = abort;
        timer = setTimeout(() => finish("muted"), audioMs(id));
        return;
      }

      try {
        audioEl.src = "assets/audio/" + id + ".mp3?v=xiaoxiao-return";
        audioEl.currentTime = 0;
      } catch (e) {}

      audioEl.onended = () => finish("ended");
      audioEl.onerror = () => {
        audioEl.onerror = null;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => finish("fallback"), audioMs(id));
      };

      // 看门狗：即使某些环境不触发 ended，也不会卡死
      timer = setTimeout(() => {
        try { audioEl.pause(); } catch (e) {}
        finish("watchdog");
      }, audioMs(id) + 4500);

      activeSpeech = speechObj;
      currentAbort = abort;
      Ambient.duck(true);

      let p = null;
      try {
        p = audioEl.play();
      } catch (err) {
        p = Promise.reject(err);
      }
      if (p && p.catch) {
        p.catch((err) => {
          if (finished) return;
          const name = err && err.name ? err.name : "";
          if (name === "NotAllowedError") {
            finish("blocked");
          } else if (name === "AbortError") {
            // 暂停/切换音频导致的中断，由对应路径自己收尾
          } else {
            // 文件缺失、解码失败等：按估算时长静默完成这一句
            audioEl.onerror = null;
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => finish("fallback"), audioMs(id));
          }
        });
      }
    });
  }

  function wait(ms, token) {
    return new Promise((resolve) => {
      let done = false;
      let t = null;
      const finish = (reason) => {
        if (done) return;
        done = true;
        if (t) clearTimeout(t);
        if (currentAbort === abort) currentAbort = null;
        resolve(reason);
      };
      const abort = () => finish("skipped");
      t = setTimeout(() => finish("done"), Math.max(0, ms));
      currentAbort = abort;
    });
  }

  function waitForGesture() {
    return new Promise((resolve) => {
      const gate = $("#gesture-gate");
      const btn = $("#gesture-btn");
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        gate.hidden = true;
        btn.removeEventListener("click", onClick);
        if (currentAbort === abort) currentAbort = null;
        resolve(ok);
      };
      const onClick = () => finish(true);
      const abort = () => finish(false);
      btn.addEventListener("click", onClick);
      gate.hidden = false;
      currentAbort = abort;
    });
  }

  /* ============================================================
     小工具
     ============================================================ */
  function setPhase(label) {
    $("#phase-tag").textContent = label;
  }

  function setGuide(text) {
    const el = $("#guide-text");
    el.classList.remove("animate", "dim");
    el.textContent = text;
    if (text) {
      void el.offsetWidth;
      el.classList.add("animate");
    }
  }

  function clearStatus() {
    $("#status-line").innerHTML = "";
  }

  function showSilence() {
    $("#status-line").innerHTML =
      '<span class="silence-indicator"><span>静一静</span><span class="silence-dots"><i></i><i></i><i></i></span></span>';
  }

  function setSkipLabel(text) {
    $("#btn-skip").textContent = text;
  }

  function setProgress(pct) {
    const v = Math.max(0, Math.min(100, pct));
    $("#progress-fill").style.width = v.toFixed(1) + "%";
    const track = $("#progress-track");
    if (track) track.setAttribute("aria-valuenow", String(Math.round(v)));
  }

  function updateRemain(ms) {
    const el = $("#remain-label");
    const s = ms / 1000;
    let text;
    if (s <= 1) text = "就快结束了";
    else if (s <= 65) text = "不到 1 分钟";
    else text = "约 " + Math.ceil(s / 60) + " 分钟";
    if (el.textContent !== text) el.textContent = text;
  }

  function showToast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2200);
  }

  /* ============================================================
     首页：选感受 / 输入一句话 / 交给归类脚本
     ============================================================ */
  const HINT_RULES = [
    {
      key: "compare",
      re: /比(较|不上|不过|不过别人)|不如(别|他|她|同龄|人家)|同龄人|羡慕|嫉妒|别人(都|过得|混得|家|的).{0,6}(好|强|成功|优秀|厉害|买房|升职|加薪|有钱)|朋友圈|落后|掉队|进度|内卷|peer/i
    },
    {
      key: "rejected",
      re: /否定|批评|被骂|骂我|说我|指责|嫌弃|嫌我|不行|差劲|失败|没做好|被拒|拒绝|否决|看低|看不起|丢脸|丢人|不够好|不认可|挑刺|被说|点名/
    },
    {
      key: "control",
      re: /万一|失控|搞砸|焦虑|不确定|截止|deadline|怕.{0,8}(失败|失去|被裁|失业|做不好|考不好)|明天.{0,8}(面试|汇报|考试|答辩|裁员|离职|上台|开会)|怎么办/i
    },
    {
      key: "rumination",
      re: /睡不着|失眠|反刍|回放|反复想|反复回|想太多|那句话|一直想|停不下来|夜里|深夜|睡不着觉|后悔|内耗|纠结|脑子.{0,5}(停|转)|过不去/
    },
    {
      key: "resentment",
      re: /生气|愤怒|气死|咽不下|咽不下的|委屈|凭什么|不公平|恨|讨厌|烦死|火大|憋屈|被欺负|欺负|太过分|过分|恶心/
    }
  ];

  function inferTheme(text) {
    if (!text) return "vague";
    for (const rule of HINT_RULES) {
      if (rule.re.test(text)) return rule.key;
    }
    return "vague";
  }

  function renderMoods() {
    const box = $("#mood-chips");
    box.innerHTML = "";
    MOODS.forEach((m) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mood-chip";
      b.dataset.key = m.key;
      b.textContent = m.label;
      b.setAttribute("aria-pressed", state.selectedTheme === m.key ? "true" : "false");
      b.addEventListener("click", () => {
        state.selectedTheme = state.selectedTheme === m.key ? null : m.key;
        syncMoods();
        updateStartState();
      });
      box.appendChild(b);
    });
  }

  function syncMoods() {
    document.querySelectorAll(".mood-chip").forEach((b) => {
      b.setAttribute("aria-pressed", state.selectedTheme === b.dataset.key ? "true" : "false");
    });
  }

  function updateStartState() {
    const text = $("#worry").value.trim();
    $("#btn-start").disabled = !(state.selectedTheme || text);
  }

  function resetHome() {
    state.selectedTheme = null;
    $("#worry").value = "";
    syncMoods();
    updateStartState();
    showScreen("home");
  }

  /* ============================================================
     画面切换
     ============================================================ */
  const SCREENS = ["home", "session", "end", "journal"];

  function showScreen(name) {
    SCREENS.forEach((s) => {
      const node = document.getElementById("screen-" + s);
      if (node) node.classList.toggle("active", s === name);
    });
    document.body.dataset.view = name;
    window.scrollTo(0, 0);
    updateHomeBadge();
  }

  function updateHomeBadge() {
    const badge = $("#home-count");
    badge.textContent = notes.length > 99 ? "99+" : String(notes.length);
    badge.hidden = notes.length === 0;
  }

  /* ============================================================
     练习脚本
     ============================================================ */
  function buildSteps(themeKey) {
    const t = THEMES[themeKey];
    const L = (phase, id, extra) => Object.assign({ kind: "line", phase, id }, extra || {});
    const steps = [];

    // 落地
    steps.push(L("落 地", "g_open", { after: 1300 }));
    steps.push(L("落 地", "g_settle", { after: 1600 }));
    steps.push(L("落 地", "g_feet", { after: 1600 }));
    steps.push(L("落 地", "g_breath", { after: 900 }));
    steps.push({ kind: "breath", phase: "落 地", cycles: 3, inhale: 4, hold: 0, exhale: 6, after: 1400 });

    // 照见
    steps.push(L("照 见", "g_return_theme", { after: 1300 }));
    steps.push(L("照 见", t.intro[0], { after: 1300 }));
    steps.push(L("照 见", t.intro[1], { after: 1500 }));
    steps.push(L("照 见", t.intro[2], { after: 500, choices: t.bodyOptions, choiceType: "body", timeout: 14000 }));
    steps.push(L("照 见", "g_body_ok", { after: 1500 }));
    steps.push(L("照 见", t.questions[0].id, { silence: t.questions[0].silence }));
    steps.push(L("照 见", t.questions[1].id, { silence: t.questions[1].silence }));
    steps.push(L("照 见", "g_choice_intro", { after: 450 }));
    steps.push({ kind: "insight", phase: "照 见" });
    steps.push(L("照 见", "g_seen", { after: 1700 }));

    // 落回
    steps.push(L("落 回", "g_return", { after: 1500 }));
    steps.push(L("落 回", t.close, { after: 2300 }));
    steps.push(L("落 回", "g_end", { after: 2100 }));

    return steps;
  }

  function estimateStepMs(step) {
    if (step.kind === "line") {
      const ms = audioMs(step.id);
      if (step.choices && step.choiceType === "body") return ms + 5200;
      if (step.silence) return ms + step.silence;
      return ms + (step.after || 0);
    }
    if (step.kind === "breath") {
      return (step.inhale + (step.hold || 0) + step.exhale) * 1000 * step.cycles + (step.after || 0);
    }
    if (step.kind === "insight") return 9000;
    return 1000;
  }

  async function runLine(step, token) {
    setPhase(step.phase);
    clearStatus();
    setSkipLabel("跳过本段 ›");
    $("#choices").innerHTML = "";
    $("#stage").classList.remove("choosing");

    setGuide(VOICE[step.id] || "");
    let reason = await speak(step.id, token);
    if (reason === "skipped" || token !== activeToken) return;

    if (reason === "blocked") {
      const ok = await waitForGesture();
      if (!ok || token !== activeToken) return;
      reason = await speak(step.id, token);
      if (reason === "skipped" || token !== activeToken) return;
      if (reason === "blocked") {
        // 仍然被拦截：按估算时长静默走完
        await wait(audioMs(step.id), token);
        if (token !== activeToken) return;
      }
    }

    if (step.choices && step.choiceType === "body") {
      const pick = await runBodyChoice(step, token);
      if (token !== activeToken) return;
      if (pick) state.session.body = pick;
      await wait(pick ? 650 : 250, token);
      return;
    }

    if (step.silence) {
      $("#guide-text").classList.add("dim");
      showSilence();
      await wait(step.silence, token);
      clearStatus();
      $("#guide-text").classList.remove("dim");
      return;
    }

    if (step.after) {
      await wait(step.after, token);
    }
  }

  function runBodyChoice(step, token) {
    return new Promise((resolve) => {
      const wrap = $("#choices");
      wrap.innerHTML = "";
      const pills = document.createElement("div");
      pills.className = "option-pills";
      let done = false;
      let timer = null;

      const finish = (val) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (currentAbort === abort) currentAbort = null;
        resolve(val);
      };
      const abort = () => finish(null);

      step.choices.forEach((opt) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "option-pill";
        b.textContent = opt;
        b.addEventListener("click", () => {
          if (done) return;
          pills.querySelectorAll(".option-pill").forEach((x) => x.classList.toggle("selected", x === b));
          finish(opt);
        });
        pills.appendChild(b);
      });

      wrap.appendChild(pills);
      $("#stage").classList.add("choosing");
      timer = setTimeout(() => finish(null), step.timeout || 14000);
      currentAbort = abort;
    });
  }

  function runInsightChoice(token) {
    return new Promise((resolve) => {
      const t = THEMES[state.activeTheme];
      clearStatus();
      setGuide("哪一句，更像此刻的你？");
      const wrap = $("#choices");
      wrap.innerHTML = "";
      const list = document.createElement("div");
      list.className = "insight-options";
      const marks = ["一", "二", "三", "四"];
      let done = false;

      const finish = (val) => {
        if (done) return;
        done = true;
        if (currentAbort === abort) currentAbort = null;
        resolve(val);
      };
      const abort = () => finish(null);

      t.choices.forEach((text, i) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "insight-option";
        const mark = document.createElement("span");
        mark.className = "opt-mark";
        mark.textContent = marks[i] || String(i + 1);
        const span = document.createElement("span");
        span.className = "opt-text";
        span.textContent = text;
        b.appendChild(mark);
        b.appendChild(span);
        b.addEventListener("click", () => {
          if (done) return;
          list.querySelectorAll(".insight-option").forEach((x) => x.classList.toggle("selected", x === b));
          finish(text);
        });
        list.appendChild(b);
      });

      wrap.appendChild(list);
      const note = document.createElement("div");
      note.className = "choice-note";
      note.textContent = "不用选最对的，选最像的。";
      wrap.appendChild(note);
      $("#stage").classList.add("choosing");
      setSkipLabel("都还不像，跳过 ›");
      currentAbort = abort;
    });
  }

  function runBreath(step, token) {
    return new Promise((resolve) => {
      const core = $("#orb-core");
      const glow = $("#orb-glow");
      const cue = $("#breath-cue");
      $("#choices").innerHTML = "";
      $("#stage").classList.remove("choosing");
      $("#stage").classList.add("breathing");
      setSkipLabel("跳过本段 ›");
      clearStatus();
      setGuide("跟着光，慢慢呼吸。");

      const inhale = step.inhale * 1000;
      const hold = (step.hold || 0) * 1000;
      const exhale = step.exhale * 1000;
      const cycle = inhale + hold + exhale;
      const total = cycle * step.cycles;
      let start = null;
      let raf = 0;
      let done = false;
      let lastLabel = "";

      core.classList.add("manual");
      glow.classList.add("manual");

      const finish = (natural) => {
        if (done) return;
        done = true;
        cancelAnimationFrame(raf);
        core.classList.remove("manual");
        glow.classList.remove("manual");
        core.style.transform = "";
        glow.style.transform = "";
        glow.style.opacity = "";
        cue.classList.remove("show");
        cue.textContent = "";
        $("#stage").classList.remove("breathing");
        if (currentAbort === abort) currentAbort = null;
        if (natural && step.after) {
          wait(step.after, token).then(() => resolve());
        } else {
          resolve();
        }
      };
      const abort = () => finish(false);
      currentAbort = abort;

      const setLabel = (label) => {
        if (label === lastLabel) return;
        lastLabel = label;
        if (label) {
          cue.textContent = label;
          cue.classList.add("show");
        } else {
          cue.classList.remove("show");
        }
      };

      const tick = (now) => {
        if (done) return;
        if (start === null) start = now;
        const elapsed = now - start;
        if (elapsed >= total) {
          if (!reduceMotion) {
            core.style.transform = "scale(.84)";
            glow.style.opacity = ".52";
          }
          setLabel("");
          finish(true);
          return;
        }
        const pos = elapsed % cycle;
        let breath = 0;
        let label = "";
        if (pos < inhale) {
          const p = pos / inhale;
          breath = 0.5 - 0.5 * Math.cos(Math.PI * p);
          label = "吸 气";
        } else if (pos < inhale + hold) {
          breath = 1;
          label = "停一停";
        } else {
          const p = (pos - inhale - hold) / exhale;
          breath = 0.5 + 0.5 * Math.cos(Math.PI * p);
          label = "呼 气";
        }
        if (!reduceMotion) {
          core.style.transform = "scale(" + (0.84 + 0.30 * breath).toFixed(3) + ")";
          glow.style.transform = "scale(" + (0.88 + 0.24 * breath).toFixed(3) + ")";
          glow.style.opacity = (0.52 + 0.48 * breath).toFixed(3);
        }
        setLabel(label);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    });
  }

  function tickProgress(runInfo) {
    if (runInfo.token !== activeToken) return;
    const elapsed = performance.now() - runInfo.currentStart;
    const cur = Math.min(elapsed, runInfo.currentWeight);
    const totalElapsed = runInfo.completedWeight + cur;
    const pct = Math.min(99, (totalElapsed / runInfo.total) * 100);
    setProgress(pct);
    updateRemain(Math.max(0, runInfo.total - totalElapsed));
    progressRAF = requestAnimationFrame(() => tickProgress(runInfo));
  }

  async function runSteps(steps, token) {
    const runInfo = {
      token,
      weights: steps.map(estimateStepMs),
      total: 0,
      completedWeight: 0,
      currentWeight: 0,
      currentStart: performance.now()
    };
    runInfo.total = runInfo.weights.reduce((a, b) => a + b, 0);
    cancelAnimationFrame(progressRAF);
    progressRAF = requestAnimationFrame(() => tickProgress(runInfo));

    // 先让开场音乐浮出来一小段，再开口说话
    await wait(900, token);
    if (token !== activeToken) return;

    for (let i = 0; i < steps.length; i++) {
      if (token !== activeToken) return;
      const step = steps[i];
      runInfo.currentWeight = runInfo.weights[i];
      runInfo.currentStart = performance.now();

      if (step.kind === "line") {
        await runLine(step, token);
      } else if (step.kind === "breath") {
        await runBreath(step, token);
      } else if (step.kind === "insight") {
        const pick = await runInsightChoice(token);
        if (token !== activeToken) return;
        setSkipLabel("跳过本段 ›");
        if (pick) {
          state.session.insight = pick;
          await wait(900, token);
        } else {
          await wait(250, token);
        }
      }
      if (token !== activeToken) return;
      runInfo.completedWeight += runInfo.weights[i];
    }
    if (token === activeToken) completeSession(token);
  }

  function startSession(themeKey, worry) {
    const t = THEMES[themeKey];
    if (!t) return;
    const token = ++activeToken;
    state.activeTheme = themeKey;
    state.session = { theme: themeKey, insight: null, body: null, startedAt: Date.now(), saved: false };
    state.currentNote = null;

    const mood = MOODS.find((m) => m.key === themeKey);
    const carry = worry ? "你带来的：「" + worry + "」" : "你带来的：" + (mood ? mood.label : t.label);
    $("#carry-tag").textContent = carry;
    $("#phase-tag").textContent = "落 地";
    $("#guide-text").textContent = "";
    $("#guide-text").classList.remove("animate", "dim");
    clearStatus();
    $("#choices").innerHTML = "";
    $("#stage").classList.remove("choosing", "breathing");
    $("#breath-cue").classList.remove("show");
    $("#breath-cue").textContent = "";
    $("#orb-core").classList.remove("manual");
    $("#orb-glow").classList.remove("manual");
    $("#orb-core").style.transform = "";
    $("#orb-glow").style.transform = "";
    $("#orb-glow").style.opacity = "";
    setSkipLabel("跳过本段 ›");
    setProgress(0);
    $("#remain-label").textContent = "约 4 分钟";
    state.voiceOn = true;
    const soundBtn = $("#btn-sound");
    soundBtn.textContent = "声音 开";
    soundBtn.setAttribute("aria-pressed", "true");

    showScreen("session");
    Ambient.start();
    const steps = buildSteps(themeKey);
    // 不 await：让首句语音在点击手势的同一调用栈里开始播放
    runSteps(steps, token);
  }

  function completeSession(token) {
    if (token !== activeToken) return;
    activeToken++;
    cancelAnimationFrame(progressRAF);
    currentAbort = null;
    try { audioEl.pause(); } catch (e) {}
    Ambient.stop();
    setProgress(100);

    const t = THEMES[state.activeTheme];
    const insight = state.session.insight || t.fallback;
    const note = {
      id: Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7),
      ts: Date.now(),
      theme: state.activeTheme,
      themeLabel: t.label,
      insight,
      action: t.action
    };
    if (!state.session.saved) {
      notes.unshift(note);
      notes = notes.slice(0, 80);
      persistNotes();
      state.session.saved = true;
    }
    renderEnd(note);
    showScreen("end");
  }

  function exitSession() {
    if (document.body.dataset.view !== "session") return;
    activeToken++;
    const f = currentAbort;
    currentAbort = null;
    if (f) f("exit");
    try {
      audioEl.onended = null;
      audioEl.onerror = null;
      audioEl.pause();
      audioEl.removeAttribute("src");
    } catch (e) {}
    activeSpeech = null;
    cancelAnimationFrame(progressRAF);
    Ambient.stop();
    $("#choices").innerHTML = "";
    $("#stage").classList.remove("choosing", "breathing");
    clearStatus();
    $("#breath-cue").classList.remove("show");
    $("#orb-core").classList.remove("manual");
    $("#orb-glow").classList.remove("manual");
    showScreen("home");
    showToast("已退出。这次没有记入手记");
  }

  /* ============================================================
     结束页 & 觉察卡
     ============================================================ */
  function formatDotDate(ts) {
    const d = new Date(ts);
    return d.getFullYear() + "." + pad2(d.getMonth() + 1) + "." + pad2(d.getDate());
  }

  function formatNoteDate(ts) {
    const d = new Date(ts);
    return (d.getMonth() + 1) + "月" + d.getDate() + "日 · " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function renderReads(themeKey) {
    const t = THEMES[themeKey];
    const list = $("#reads-list");
    list.innerHTML = "";
    const nums = ["01", "02", "03"];
    t.reads.forEach((r, i) => {
      const a = document.createElement("div");
      a.className = "read-card static";
      const num = document.createElement("span");
      num.className = "read-num";
      num.textContent = nums[i] || String(i + 1);
      const body = document.createElement("div");
      body.className = "read-body";
      const row = document.createElement("div");
      row.className = "read-title-row";
      const title = document.createElement("span");
      title.className = "read-title";
      title.textContent = r.title;
      const tag = document.createElement("span");
      tag.className = "read-tag" + (r.tag === "免费长文" ? " free" : "");
      tag.textContent = r.tag;
      row.appendChild(title);
      row.appendChild(tag);
      const src = document.createElement("div");
      src.className = "read-source";
      src.textContent = r.source;
      const note = document.createElement("div");
      note.className = "read-note";
      note.textContent = r.note;
      body.appendChild(row);
      body.appendChild(src);
      body.appendChild(note);
      const arrow = document.createElement("span");
      arrow.className = "read-arrow";
      arrow.setAttribute("aria-hidden", "true");
      arrow.innerHTML = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>';
      a.appendChild(num);
      a.appendChild(body);
      a.appendChild(arrow);
      list.appendChild(a);
    });
  }

  function renderEnd(note) {
    state.currentNote = note;
    $("#card-insight").textContent = note.insight;
    $("#card-theme").textContent = "关于「" + note.themeLabel + "」";
    $("#card-date").textContent = formatDotDate(note.ts);
    $("#action-text").textContent = note.action;
    renderReads(note.theme);
    $("#saved-hint").textContent = "已存入觉察手记 · 这是你第 " + notes.length + " 次为自己停下来";
  }

  /* ---------- 用 Canvas 生成 1080×1440 的觉察卡 PNG ---------- */
  function drawTracked(ctx, text, x, y, tracking) {
    let cursor = x;
    for (const ch of Array.from(text)) {
      ctx.fillText(ch, cursor, y);
      cursor += ctx.measureText(ch).width + tracking;
    }
    return cursor;
  }

  function wrapGreedy(ctx, text, maxWidth) {
    const closing = "，。？！、；：”’》」』）…,.?!;:";
    const chars = Array.from(text);
    const lines = [];
    let cur = "";
    for (const ch of chars) {
      const test = cur + ch;
      if (cur && ctx.measureText(test).width > maxWidth) {
        if (closing.includes(ch)) {
          lines.push(test);
          cur = "";
        } else {
          lines.push(cur);
          cur = ch;
        }
      } else {
        cur = test;
      }
    }
    if (cur) lines.push(cur);
    return lines;
  }

  function wrapBalanced(ctx, text, maxWidth, fontSize) {
    const greedy = wrapGreedy(ctx, text, maxWidth);
    if (greedy.length <= 1) return greedy;
    const n = greedy.length;
    const total = ctx.measureText(text).width;
    const target = total / n + fontSize * 0.9;
    const better = wrapGreedy(ctx, text, target);
    return better.length === n ? better : greedy;
  }

  function drawAwarenessCard(note) {
    const W = 1080;
    const H = 1440;
    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    const ctx = c.getContext("2d");

    // 底色：夜航蓝到天光青
    let g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, "#071a2b");
    g.addColorStop(0.48, "#0b2d44");
    g.addColorStop(1, "#156180");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    // 右上光晕
    let rg = ctx.createRadialGradient(880, 210, 10, 880, 210, 720);
    rg.addColorStop(0, "rgba(128,214,247,.55)");
    rg.addColorStop(0.38, "rgba(68,163,208,.19)");
    rg.addColorStop(1, "rgba(68,163,208,0)");
    ctx.fillStyle = rg;
    ctx.fillRect(0, 0, W, H);

    // 左下回光
    rg = ctx.createRadialGradient(40, 1420, 0, 40, 1420, 640);
    rg.addColorStop(0, "rgba(44,137,181,.24)");
    rg.addColorStop(1, "rgba(44,137,181,0)");
    ctx.fillStyle = rg;
    ctx.fillRect(0, 0, W, H);

    // 轨道细环
    [[240, "rgba(181,228,248,.17)"], [350, "rgba(181,228,248,.10)"], [470, "rgba(181,228,248,.065)"], [600, "rgba(181,228,248,.04)"]].forEach(([r, col]) => {
      ctx.beginPath();
      ctx.arc(880, 190, r, 0, Math.PI * 2);
      ctx.strokeStyle = col;
      ctx.lineWidth = 2;
      ctx.stroke();
    });

    // 发光的球
    ctx.save();
    ctx.shadowColor = "rgba(103,200,242,.8)";
    ctx.shadowBlur = 70;
    const og = ctx.createRadialGradient(862, 170, 2, 880, 190, 58);
    og.addColorStop(0, "#ffffff");
    og.addColorStop(0.16, "#e2f7ff");
    og.addColorStop(0.4, "#9ddcf6");
    og.addColorStop(0.72, "#42a9d8");
    og.addColorStop(1, "#1a719b");
    ctx.fillStyle = og;
    ctx.beginPath();
    ctx.arc(880, 190, 58, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 顶部标签
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "rgba(155,219,243,.95)";
    ctx.font = '500 34px "PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif';
    drawTracked(ctx, "我看见", 112, 224, 20);
    ctx.strokeStyle = "rgba(181,228,248,.30)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(112, 272);
    ctx.lineTo(196, 272);
    ctx.stroke();

    // 主句
    const fontSize = 84;
    const lineHeight = Math.round(fontSize * 1.68);
    ctx.font = '600 ' + fontSize + 'px "Songti SC","STSong","Noto Serif SC","SimSun",serif';
    ctx.fillStyle = "#f4fbff";
    const lines = wrapBalanced(ctx, note.insight, W - 224, fontSize);
    const blockH = (lines.length - 1) * lineHeight + fontSize;
    const areaTop = 330;
    const areaBottom = 1170;
    const centerY = (areaTop + areaBottom) / 2;
    const firstBaseline = centerY - blockH / 2 + fontSize * 0.86;
    ctx.save();
    ctx.shadowColor = "rgba(108,204,243,.22)";
    ctx.shadowBlur = 26;
    lines.forEach((line, i) => ctx.fillText(line, 112, firstBaseline + i * lineHeight));
    ctx.restore();

    // 页脚
    ctx.strokeStyle = "rgba(180,224,244,.17)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(112, 1232);
    ctx.lineTo(W - 112, 1232);
    ctx.stroke();

    ctx.font = '400 31px "PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif';
    ctx.fillStyle = "rgba(201,235,249,.78)";
    ctx.textAlign = "left";
    ctx.fillText("关于「" + note.themeLabel + "」", 112, 1298);
    ctx.textAlign = "right";
    ctx.fillText(formatDotDate(note.ts), W - 112, 1298);

    ctx.textAlign = "left";
    ctx.font = '600 35px "Songti SC","STSong","Noto Serif SC",serif';
    ctx.fillStyle = "rgba(229,245,252,.92)";
    drawTracked(ctx, "退后半步 · 奇点书院", 112, 1372, 5);

    return c;
  }

  function downloadAwarenessCard(note) {
    const canvas = drawAwarenessCard(note);
    const stamp = (() => {
      const d = new Date(note.ts);
      return "" + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
    })();
    const filename = "退后半步_觉察卡_" + stamp + ".png";
    const trigger = (href, revoke) => {
      const a = document.createElement("a");
      a.href = href;
      a.download = filename;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
      if (revoke) setTimeout(() => URL.revokeObjectURL(href), 5000);
    };
    if (canvas.toBlob) {
      canvas.toBlob((blob) => {
        if (!blob) {
          showToast("生成图片失败，请换一个浏览器再试");
          return;
        }
        trigger(URL.createObjectURL(blob), true);
        showToast("觉察卡已保存为图片");
      }, "image/png");
    } else {
      trigger(canvas.toDataURL("image/png"), false);
      showToast("觉察卡已保存为图片");
    }
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (e) {
      return false;
    }
  }

  /* ============================================================
     觉察手记页
     ============================================================ */
  function resetClearButton() {
    clearArmed = false;
    clearTimeout(clearResetTimer);
    const btn = $("#btn-journal-clear");
    btn.textContent = "清空手记";
    btn.style.color = "";
  }

  function openJournal(from) {
    state.journalFrom = from;
    resetClearButton();
    renderJournal();
    showScreen("journal");
  }

  function renderJournal() {
    const list = $("#journal-list");
    const summary = $("#journal-summary");
    const clearBtn = $("#btn-journal-clear");
    list.innerHTML = "";

    if (!notes.length) {
      summary.textContent = "这里会记住每一次，你为自己停下来的时刻。";
      const empty = document.createElement("div");
      empty.className = "journal-empty";
      const orb = document.createElement("div");
      orb.className = "empty-orb";
      orb.setAttribute("aria-hidden", "true");
      empty.appendChild(orb);
      const t1 = document.createElement("div");
      t1.textContent = "还没有手记。";
      const t2 = document.createElement("div");
      t2.textContent = "第一次练习结束后，你看见的那句话会留在这里。";
      empty.appendChild(t1);
      empty.appendChild(t2);
      list.appendChild(empty);
      clearBtn.hidden = true;
      return;
    }

    clearBtn.hidden = false;
    const counts = {};
    notes.forEach((n) => { counts[n.themeLabel] = (counts[n.themeLabel] || 0) + 1; });
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    let text = "你已经为自己停下 " + notes.length + " 次。";
    if (top && top[1] >= 2) text += "其中「" + top[0] + "」出现了 " + top[1] + " 次。";
    else if (notes.length > 1) text += "每一次，都算数。";
    summary.textContent = text;

    notes.forEach((n) => {
      const card = document.createElement("article");
      card.className = "note-card";
      const topRow = document.createElement("div");
      topRow.className = "note-top";
      const theme = document.createElement("span");
      theme.className = "note-theme";
      theme.textContent = "关于「" + n.themeLabel + "」";
      const date = document.createElement("span");
      date.className = "note-date";
      date.textContent = formatNoteDate(n.ts);
      topRow.appendChild(theme);
      topRow.appendChild(date);
      const insight = document.createElement("p");
      insight.className = "note-insight";
      insight.textContent = n.insight;
      const action = document.createElement("p");
      action.className = "note-action";
      action.textContent = "接下来一小时：" + (n.action || "");
      card.appendChild(topRow);
      card.appendChild(insight);
      card.appendChild(action);
      list.appendChild(card);
    });
  }

  /* ============================================================
     事件绑定
     ============================================================ */
  $("#worry").addEventListener("input", updateStartState);

  $("#btn-start").addEventListener("click", () => {
    const worry = $("#worry").value.trim().replace(/\s+/g, " ").slice(0, 60);
    if (!state.selectedTheme && !worry) return;
    const themeKey = state.selectedTheme || inferTheme(worry);
    startSession(themeKey, worry);
  });

  $("#btn-journal").addEventListener("click", () => openJournal("home"));
  $("#btn-end-journal").addEventListener("click", () => openJournal("end"));

  $("#btn-journal-back").addEventListener("click", () => {
    resetClearButton();
    if (state.journalFrom === "end") showScreen("end");
    else showScreen("home");
  });

  $("#btn-journal-start").addEventListener("click", () => {
    resetClearButton();
    resetHome();
  });

  $("#btn-journal-clear").addEventListener("click", () => {
    const btn = $("#btn-journal-clear");
    if (!notes.length) return;
    if (!clearArmed) {
      clearArmed = true;
      btn.textContent = "再点一次，确认清空";
      btn.style.color = "#b4564c";
      clearTimeout(clearResetTimer);
      clearResetTimer = setTimeout(resetClearButton, 3200);
    } else {
      notes = [];
      persistNotes();
      resetClearButton();
      renderJournal();
      updateHomeBadge();
      showToast("已清空这台设备上的手记");
    }
  });

  $("#btn-skip").addEventListener("click", () => {
    if (document.body.dataset.view !== "session") return;
    if (currentAbort) {
      const f = currentAbort;
      currentAbort = null;
      f("skip");
    }
  });

  $("#btn-exit").addEventListener("click", exitSession);

  $("#btn-sound").addEventListener("click", () => {
    state.voiceOn = !state.voiceOn;
    const btn = $("#btn-sound");
    btn.textContent = state.voiceOn ? "声音 开" : "声音 关";
    btn.setAttribute("aria-pressed", state.voiceOn ? "true" : "false");
    Ambient.setMuted(!state.voiceOn);
    if (!state.voiceOn && activeSpeech) {
      activeSpeech.goSilent();
    }
  });

  $("#btn-download").addEventListener("click", () => {
    if (!state.currentNote) return;
    try {
      downloadAwarenessCard(state.currentNote);
    } catch (e) {
      showToast("生成图片失败，请换一个浏览器再试");
    }
  });

  $("#btn-copy").addEventListener("click", async () => {
    if (!state.currentNote) return;
    const ok = await copyText(state.currentNote.insight);
    showToast(ok ? "已复制这句话" : "复制失败，请手动长按选择文字");
  });

  $("#btn-again").addEventListener("click", resetHome);
  $("#btn-home").addEventListener("click", resetHome);

  /* ============================================================
     启动
     ============================================================ */
  renderMoods();
  updateStartState();
  updateHomeBadge();
  showScreen("home");
})();
