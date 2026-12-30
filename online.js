/* 着序在线协作层：实时共同编辑、意见、邀请链接、每次修改生成完整版本。
   页面界面仍是原来的七步向导，本文件只增加在线功能。 */
(() => {
  "use strict";

  const cfg = window.ZX_CONFIG || {};
  const configured = Boolean(cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase);
  const STEP_IDS = ["style", "script", "materials", "aiImages", "keyShot", "audio", "output"];
  const ACTOR_KEY = "zx_video_actor_v1";
  const localOfflineSave = saveState;
  const originalRender = render;

  let client = null;
  let channel = null;
  let onlineActive = false;
  let roomId = "";
  let editKey = "";
  let projectTitle = "视频制作项目";
  let actor = localStorage.getItem(ACTOR_KEY) || "";
  let version = 0;
  let latestState = { answers: {}, comments: [], documents: [], selection: {} };
  let cloudAnswers = {};
  let connected = false;
  let syncRunning = false;
  let refreshing = false;
  let applyingRemote = false;
  let drawerKind = "";
  let versionCache = null;
  let pollTimer = null;
  let retryTimer = null;
  let presenceMembers = [];
  let commentSending = false;
  let assetUploading = false;
  let assetDraft = { category: "outerwear", label: "" };
  let generatedUploading = false;
  let generatedUploadingPlan = "";
  let assetSlot = "outer";
  let assetUrls = new Map();
  let assetLoadQueue = [];
  let assetLoadsRunning = 0;
  const ASSET_BOX_OPEN_KEY = "zx_asset_boxes_open_v1";
  let openAssetBoxes = new Set();
  try {
    const savedBoxes = JSON.parse(localStorage.getItem(ASSET_BOX_OPEN_KEY) || "[]");
    if (Array.isArray(savedBoxes)) openAssetBoxes = new Set(savedBoxes);
  } catch (_) {}

  const ui = {};

  function safeText(value) {
    return String(value ?? "").replace(/[&<>'"]/g, c => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", "\"": "&quot;"
    }[c]));
  }

  function toastOnline(message) {
    let el = document.getElementById("zxToast");
    if (!el) {
      el = document.createElement("div");
      el.id = "zxToast";
      el.className = "zx-toast";
      el.setAttribute("role", "status");
      document.body.appendChild(el);
    }
    el.textContent = message;
    el.classList.add("show");
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function uid(prefix = "") {
    if (window.crypto && crypto.randomUUID) return prefix + crypto.randomUUID();
    return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  }

  function randomToken(length = 28) {
    const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => alphabet[b % alphabet.length]).join("");
  }

  function parseInvite(text) {
    const raw = String(text || "").trim();
    if (!raw) return null;
    try {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
        const u = new URL(raw);
        const p = new URLSearchParams(u.hash.replace(/^#/, ""));
        const room = p.get("room") || "";
        const key = p.get("key") || "";
        return /^[a-z0-9-]{6,40}$/.test(room) && key.length >= 16 ? { room, key } : null;
      }
      const normalized = raw.replace(/^#/, "").replace(/^\?/, "");
      const p = new URLSearchParams(normalized.includes("=") ? normalized : "room=" + normalized);
      const room = p.get("room") || "";
      const key = p.get("key") || "";
      return /^[a-z0-9-]{6,40}$/.test(room) && key.length >= 16 ? { room, key } : null;
    } catch (_) {
      return null;
    }
  }

  function inviteUrl(room = roomId, key = editKey) {
    return location.href.split("#")[0] + "#room=" + encodeURIComponent(room) + "&key=" + encodeURIComponent(key);
  }

  function firstMissingStep() {
    const i = STEP_IDS.findIndex(id => !state.answers[id]);
    return i === -1 ? 7 : i;
  }

  function syncFurthestFromAnswers() {
    let f = 0;
    while (f < 7 && state.answers[STEP_IDS[f]]) f++;
    state.furthest = Math.max(state.furthest || 0, f);
    if (f === 7) state.furthest = 7;
  }

  function injectMarkup() {
    const header = document.querySelector(".app header");
    const bar = document.createElement("div");
    bar.className = "zx-online-bar";
    bar.innerHTML = `
      <div class="zx-online-left">
        <span class="zx-sync-pill offline" id="zxSyncPill"><span class="zx-sync-dot"></span><span id="zxSyncText">正在连接</span></span>
        <span class="zx-who" id="zxWho"></span>
        <span class="zx-presence" id="zxPresence" title="当前在线"></span>
      </div>
      <div class="zx-online-actions">
        <button type="button" class="zx-online-btn" id="zxCommentsBtn">意见<span class="zx-count" id="zxCommentCount">0</span></button>
        <button type="button" class="zx-online-btn" id="zxHistoryBtn">备份历史</button>
        <button type="button" class="zx-online-btn gold" id="zxInviteBtn">邀请同事</button>
        <button type="button" class="zx-online-btn" id="zxNameBtn">改名</button>
      </div>`;
    header.insertAdjacentElement("afterend", bar);
    document.body.insertAdjacentHTML("beforeend", `
      <div class="zx-drawer-backdrop" id="zxDrawerBackdrop"></div>
      <aside class="zx-drawer" id="zxDrawer" aria-hidden="true">
        <div class="zx-drawer-head">
          <div><div class="zx-drawer-kicker" id="zxDrawerKicker">团队协作</div><h2 id="zxDrawerTitle">意见</h2></div>
          <button type="button" class="zx-close" id="zxDrawerClose" aria-label="关闭">×</button>
        </div>
        <div class="zx-drawer-body" id="zxDrawerBody"></div>
        <div class="zx-drawer-foot" id="zxDrawerFoot"></div>
      </aside>
      <div class="zx-modal-backdrop" id="zxModalBackdrop" hidden><div class="zx-modal" id="zxModal" role="dialog" aria-modal="true"></div></div>`);
    ui.pill = document.getElementById("zxSyncPill");
    ui.syncText = document.getElementById("zxSyncText");
    ui.who = document.getElementById("zxWho");
    ui.presence = document.getElementById("zxPresence");
    ui.commentCount = document.getElementById("zxCommentCount");
    ui.drawer = document.getElementById("zxDrawer");
    ui.drawerBackdrop = document.getElementById("zxDrawerBackdrop");
    ui.drawerKicker = document.getElementById("zxDrawerKicker");
    ui.drawerTitle = document.getElementById("zxDrawerTitle");
    ui.drawerBody = document.getElementById("zxDrawerBody");
    ui.drawerFoot = document.getElementById("zxDrawerFoot");
    ui.modalBackdrop = document.getElementById("zxModalBackdrop");
    ui.modal = document.getElementById("zxModal");

    document.getElementById("zxCommentsBtn").addEventListener("click", () => openDrawer("comments"));
    document.getElementById("zxHistoryBtn").addEventListener("click", () => openDrawer("history"));
    document.getElementById("zxInviteBtn").addEventListener("click", showInviteModal);
    document.getElementById("zxNameBtn").addEventListener("click", () => showIdentity(actor, "修改显示名字", name => {
      actor = name;
      localStorage.setItem(ACTOR_KEY, actor);
      renderOnlineBar();
      if (channel && connected) channel.track({ actor, at: Date.now() });
      toastOnline("显示名字已改为：" + actor);
    }));
    document.getElementById("zxDrawerClose").addEventListener("click", closeDrawer);
    ui.drawerBackdrop.addEventListener("click", closeDrawer);
  }

  function setSync(mode, text) {
    if (!ui.pill) return;
    ui.pill.classList.remove("saving", "offline");
    if (mode !== "ok") ui.pill.classList.add(mode);
    ui.syncText.textContent = text;
  }

  function unresolvedCount() {
    return (latestState.comments || []).filter(c => !c.resolved).length;
  }

  function renderOnlineBar() {
    if (!ui.who) return;
    ui.who.textContent = actor ? actor + " · 可编辑" : "";
    ui.commentCount.textContent = String(unresolvedCount());
    const members = [];
    presenceMembers.forEach(p => { if (p.actor && !members.includes(p.actor)) members.push(p.actor); });
    if (actor && !members.includes(actor)) members.push(actor);
    ui.presence.innerHTML = members.slice(0, 6).map(n => `<span class="zx-avatar" title="${safeText(n)} 在线">${safeText(n.slice(0, 1))}</span>`).join("");
    ui.presence.title = members.length ? "当前在线：" + members.join("、") : "当前在线";
  }

  function showModal(html) {
    ui.modal.className = "zx-modal";
    ui.modal.innerHTML = html;
    ui.modalBackdrop.hidden = false;
    setTimeout(() => {
      const focus = ui.modal.querySelector("[autofocus]");
      if (focus) { focus.focus(); if (focus.select) focus.select(); }
    }, 30);
  }

  function hideModal() {
    ui.modalBackdrop.hidden = true;
    ui.modal.innerHTML = "";
  }

  function showIdentity(prefill, title, onDone, onCancel) {
    showModal(`
      <div class="zx-modal-mark">着</div>
      <h2>${safeText(title || "先告诉大家你是谁")}</h2>
      <p>名字只用于显示是谁修改的、谁提的意见，不需要密码，也不是登录账号。</p>
      <label class="zx-field"><span>你的显示名字</span><input class="zx-input" id="zxActorInput" maxlength="20" autocomplete="name" value="${safeText(prefill || "")}" placeholder="例如：着序主理人／小王" autofocus></label>
      <div class="zx-error" id="zxActorError"></div>
      <div class="zx-modal-actions">
        <button type="button" class="zx-online-btn" id="zxActorCancel" ${onCancel ? "" : "style=\"visibility:hidden\""}>返回</button>
        <button type="button" class="zx-online-btn primary" id="zxActorOk">确定</button>
      </div>`);
    const input = document.getElementById("zxActorInput");
    const confirmName = () => {
      const name = input.value.trim().replace(/\s+/g, " ");
      if (!name) {
        const err = document.getElementById("zxActorError");
        err.textContent = "请先输入名字。";
        err.classList.add("show");
        input.focus();
        return;
      }
      if (name.length > 20) {
        document.getElementById("zxActorError").textContent = "名字请控制在20个字以内。";
        document.getElementById("zxActorError").classList.add("show");
        return;
      }
      actor = name;
      localStorage.setItem(ACTOR_KEY, actor);
      hideModal();
      onDone(actor);
    };
    document.getElementById("zxActorOk").addEventListener("click", confirmName);
    input.addEventListener("keydown", e => { if (e.key === "Enter") confirmName(); });
    const cancel = document.getElementById("zxActorCancel");
    cancel.addEventListener("click", () => { hideModal(); if (onCancel) onCancel(); });
  }

  function showLobby(message = "") {
    if (!configured) {
      showModal(`
        <div class="zx-modal-mark">着</div><h2>在线同步还没有接通</h2>
        <p>当前文件仍可离线使用，但共同编辑需要发布时配置免费实时数据库。此提示只会出现在尚未完成部署的版本。</p>
        <div class="zx-modal-actions"><span></span><button type="button" class="zx-online-btn primary" onclick="document.getElementById('zxModalBackdrop').hidden=true">先用离线版</button></div>`);
      return;
    }
    showModal(`
      <div class="zx-modal-mark">着</div>
      <h2>着序视频制作室</h2>
      <p>内部协作工具。你和同事权限相同，可以一起选择七步流程、提意见、查看和恢复每一次修改。</p>
      <label class="zx-field"><span>新项目名称</span><input class="zx-input" id="zxProjectTitle" maxlength="60" value="ZS-001 着序短视频制作" autofocus></label>
      <button type="button" class="zx-online-btn primary" id="zxCreateBtn" style="width:100%;margin-top:12px;padding:12px">新建共同制作项目</button>
      <div style="display:flex;align-items:center;gap:10px;margin:20px 0 2px;color:#8a887c;font-size:12px"><span style="flex:1;height:1px;background:#e0d7c4"></span>或者加入已有项目<span style="flex:1;height:1px;background:#e0d7c4"></span></div>
      <label class="zx-field"><span>粘贴同事发来的邀请链接</span><div class="zx-join-row"><input class="zx-input" id="zxJoinInput" placeholder="https://…/#room=…&key=…"><button type="button" class="zx-online-btn" id="zxJoinBtn">加入</button></div></label>
      <div class="zx-error ${message ? "show" : ""}" id="zxLobbyError">${safeText(message)}</div>
      <p class="zx-modal-note">邀请链接就是共同编辑凭证，只发给内部同事。每次选择都会自动生成不可覆盖的备份版本。</p>`);
    document.getElementById("zxCreateBtn").addEventListener("click", () => {
      const title = document.getElementById("zxProjectTitle").value.trim() || "未命名视频";
      const pending = { room: "zs-" + randomToken(10), key: randomToken(30), title, isNew: true };
      if (actor) connectProject(pending);
      else showIdentity("", "开始前填写你的名字", name => { actor = name; connectProject(pending); });
    });
    document.getElementById("zxJoinBtn").addEventListener("click", joinFromInput);
    document.getElementById("zxJoinInput").addEventListener("keydown", e => { if (e.key === "Enter") joinFromInput(); });
  }

  function joinFromInput() {
    const parsed = parseInvite(document.getElementById("zxJoinInput").value);
    const err = document.getElementById("zxLobbyError");
    if (!parsed) {
      err.textContent = "这不像完整的邀请链接。请让同事点网页右上角“邀请同事”，把整段链接发给你。";
      err.classList.add("show");
      return;
    }
    if (actor) connectProject({ ...parsed, isNew: false }, true);
    else showIdentity("", "加入前填写你的名字", name => connectProject({ ...parsed, isNew: false }, true));
  }

  function friendlyError(error) {
    const msg = String(error && error.message || error || "");
    if (msg.includes("ZX_INVALID_KEY")) return "邀请链接无效或已经过期。";
    if (msg.includes("ZX_PROJECT_EXISTS")) return "这个项目编号已被使用，请重新新建。";
    if (msg.includes("ZX_BASE_MODEL_REQUIRED")) return "方案B必须先到第三步选定你自己的基础模特，才能上传反面穿衣效果图。";
    if (msg.includes("ZX_PLAN_B_MODEL_MISMATCH")) return "这张方案B图片绑定的不是你当前选定的基础模特，请切回对应基础模特后再选用。";
    if (msg.includes("Failed to fetch") || msg.includes("NetworkError")) return "网络连接失败，请稍后重试。";
    return "操作没有成功：" + msg.slice(0, 180);
  }

  async function rpc(name, args) {
    const { data, error } = await client.rpc(name, args);
    if (error) throw error;
    return data;
  }

  async function connectProject(pending, joining = false) {
    roomId = pending.room;
    editKey = pending.key;
    projectTitle = pending.title || projectTitle;
    if (!client) client = supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      realtime: { params: { eventsPerSecond: 8 } }
    });
    setSync("saving", "正在进入项目");
    try {
      const data = pending.isNew
        ? await rpc("zx_create_project", { p_project_id: roomId, p_title: projectTitle, p_edit_key: editKey, p_actor: actor })
        : await rpc("zx_get_project", { p_project_id: roomId, p_edit_key: editKey });
      projectTitle = data.title || projectTitle;
      onlineActive = true;
      history.replaceState(null, "", inviteUrl());
      document.title = projectTitle + "｜着序视频制作室";
      applyRemote(data, true);
      subscribeRealtime();
      setSync("ok", "已同步 · V" + version);
      if (joining) toastOnline("已加入共同编辑，修改会实时同步");
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(() => { if (onlineActive && !syncRunning) refreshProject(); }, 8000);
    } catch (error) {
      onlineActive = false;
      setSync("offline", "连接失败");
      showLobby(friendlyError(error));
    }
  }

  function subscribeRealtime() {
    if (channel) { client.removeChannel(channel); channel = null; }
    channel = client.channel("zx-video-room-" + roomId, {
      config: { broadcast: { self: false }, presence: { key: actor + "-" + randomToken(5) } }
    });
    channel
      .on("broadcast", { event: "changed" }, () => { refreshProject(); })
      .on("presence", { event: "sync" }, () => {
        const values = Object.values(channel.presenceState()).flat();
        presenceMembers = values.map(v => ({ actor: v.actor || "" }));
        renderOnlineBar();
      })
      .subscribe(status => {
        connected = status === "SUBSCRIBED";
        if (connected) {
          channel.track({ actor, online_at: new Date().toISOString() });
          if (!syncRunning) setSync("ok", "已同步 · V" + version);
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
          processAnswerSync();
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          setSync("offline", "连接中断");
        }
      });
  }

  function announceChange() {
    if (channel && connected) channel.send({ type: "broadcast", event: "changed", payload: { version, at: Date.now() } });
  }

  function applyRemote(data, initial = false) {
    const remoteState = data && data.state ? data.state : {};
    const remoteAnswers = remoteState.answers && typeof remoteState.answers === "object" ? remoteState.answers : {};
    const pendingFields = initial || !onlineActive
      ? []
      : STEP_IDS.filter(id => (state.answers[id] ?? null) !== (cloudAnswers[id] ?? null));

    version = Number(data.version) || 0;
    projectTitle = data.title || projectTitle;
    latestState = {
      answers: remoteAnswers,
      comments: Array.isArray(remoteState.comments) ? remoteState.comments : [],
      documents: Array.isArray(remoteState.documents) ? remoteState.documents : [],
      selection: remoteState.selection && typeof remoteState.selection === "object" ? remoteState.selection : {}
    };
    cloudAnswers = { ...remoteAnswers };

    applyingRemote = true;
    const nextAnswers = { ...remoteAnswers };
    pendingFields.forEach(id => { if (state.answers[id] !== undefined) nextAnswers[id] = state.answers[id]; });
    state.answers = nextAnswers;
    if (initial) {
      state.current = firstMissingStep();
      state.furthest = 0;
      syncFurthestFromAnswers();
    } else {
      syncFurthestFromAnswers();
      if (state.current >= 7 && firstMissingStep() < 7) state.current = firstMissingStep();
    }
    originalRender();
    applyingRemote = false;
    renderAssetPanel();
    renderGeneratedPanel();

    if (ui.syncText) {
      setSync("ok", "已同步 · V" + version);
      renderOnlineBar();
      document.title = projectTitle + "｜着序视频制作室";
    }
    refreshOpenDrawer();
  }

  async function refreshProject() {
    if (!onlineActive || refreshing) return;
    refreshing = true;
    try {
      const data = await rpc("zx_get_project", { p_project_id: roomId, p_edit_key: editKey });
      if (Number(data.version) > version) applyRemote(data);
      else if (!syncRunning) setSync(connected ? "ok" : "offline", connected ? "已同步 · V" + version : "正在重连");
    } catch (error) {
      connected = false;
      setSync("offline", "网络中断，修改已暂存在本机");
    } finally {
      refreshing = false;
    }
  }

  function nextPendingField() {
    return STEP_IDS.find(id => (state.answers[id] ?? null) !== (cloudAnswers[id] ?? null));
  }

  async function processAnswerSync() {
    if (!onlineActive || syncRunning) return;
    syncRunning = true;
    try {
      let field;
      while ((field = nextPendingField())) {
        const value = state.answers[field];
        setSync("saving", "正在保存修改");
        try {
          const data = await rpc("zx_apply", {
            p_project_id: roomId,
            p_edit_key: editKey,
            p_actor: actor,
            p_action: "set_answer",
            p_payload: { field, value },
            p_summary: answerSummary(field, value)
          });
          cloudAnswers[field] = value;
          version = Number(data.version) || version;
          latestState = data.state || latestState;
          projectTitle = data.title || projectTitle;
          setSync("ok", "已保存 · V" + version);
          announceChange();
          renderOnlineBar();
          if (drawerKind === "history") loadVersionsAndRender(false);
        } catch (error) {
          if (String(error.message || "").includes("ZX_INVALID_KEY")) {
            onlineActive = false;
            setSync("offline", "邀请链接已失效");
            toastOnline("邀请链接无效，无法保存这次修改。");
          } else {
            connected = false;
            setSync("offline", "网络中断，修改已暂存在本机");
            if (!retryTimer) retryTimer = setTimeout(() => { retryTimer = null; processAnswerSync(); }, 3500);
          }
          break;
        }
      }
      if (onlineActive && !nextPendingField() && connected) setSync("ok", "已同步 · V" + version);
    } finally {
      syncRunning = false;
    }
  }

  function answerSummary(field, value) {
    const stepIndex = steps.findIndex(s => s.id === field);
    const step = steps[stepIndex];
    let label = value;
    try {
      const opts = optionList(stepIndex);
      const chosen = opts.find(o => o.value === value);
      if (chosen) label = chosen.title;
    } catch (_) {}
    return "第" + step.num + "步「" + step.short + "」改为：" + label;
  }

  // 接管原有的自动保存函数：本地仍缓存一份；在线模式把每一个答案修改写入云端版本。
  saveState = function onlineSaveState() {
    localOfflineSave();
    if (!onlineActive || applyingRemote) return;
    if (nextPendingField()) processAnswerSync();
  };

  render = function onlineRender() {
    originalRender();
    renderOnlineBar();
    renderAssetPanel();
    renderGeneratedPanel();
    refreshOpenDrawer();
  };

  const ASSET_CATEGORIES = [
    { value: "outerwear", label: "外套（夹克／开衫等）", example: "例如：T34 藏蓝夹克" },
    { value: "top", label: "打底（衬衫／针织／T恤）", example: "例如：T35 浅色针织" },
    { value: "bottom", label: "裤子", example: "例如：B10 深色直筒裤" },
    { value: "shoes", label: "鞋子", example: "例如：S22 棕色乐福鞋" },
    { value: "base_model", label: "基础模特（穿衣前人物底图）", example: "例如：基础模特正面全身" },
    { value: "accessory", label: "配饰", example: "例如：A01 酒红围巾" },
    { value: "bad_example", label: "反面教材（错误穿搭示例）", example: "自动编号：F01、F02…" },
    { value: "person", label: "人物参考", example: "例如：P01 正面半身" },
    { value: "authorization", label: "授权记录", example: "例如：商家授权截图" }
  ];
  const LOOK_SLOTS = [
    { key: "outer", step: 1, label: "外套", category: "outerwear", desc: "夹克、开衫等外穿上装" },
    { key: "inner", step: 2, label: "打底", category: "top", desc: "衬衫、针织衫、T恤等里面穿的" },
    { key: "bottom", step: 3, label: "裤子", category: "bottom", desc: "直筒裤、休闲裤、西裤等" },
    { key: "shoes", step: 4, label: "鞋子", category: "shoes", desc: "皮鞋、乐福鞋、休闲鞋等" }
  ];
  const RESULT_SLOT = { key: "result", label: "成片用图", category: "generated" };
  const MODEL_SLOT = { key: "model", label: "基础模特", category: "base_model" };
  const GENERATED_PLANS = {
    A: {
      key: "A",
      category: "generated",
      name: "方案A",
      title: "AI穿衣整体效果候选图",
      badge: "方案A · AI效果"
    },
    B: {
      key: "B",
      category: "back_wear",
      name: "方案B",
      title: "反面穿衣效果图",
      badge: "方案B · 反面效果"
    }
  };
  const ASSET_BOX_BY_CATEGORY = {
    outerwear: "outer",
    top: "inner",
    bottom: "bottom",
    shoes: "shoes",
    base_model: "base_model",
    bad_example: "bad_example"
  };

  function activeDocuments() {
    return (latestState.documents || []).filter(d => !d.retired);
  }

  function assetCategoryLabel(value) {
    return (ASSET_CATEGORIES.find(c => c.value === value) || { label: "其他素材" }).label.split("（")[0];
  }

  function assetUploadNote(category) {
    if (category === "bad_example") {
      return "反面教材可一次多选 PNG／JPG／WEBP，系统自动编号 F01、F02…；仅用于避坑拆解，不参与正常选款。请只上传你有权用于内部参考的图片。";
    }
    return "支持 PNG／JPG／WEBP，可一次多选。手机大图会自动压缩为长边最多1800像素的上传副本，原文件请自己保留。上传、移除都会自动记录备份。";
  }

  function assetBoxKeyForCategory(category) {
    return ASSET_BOX_BY_CATEGORY[category] || "";
  }

  function saveOpenAssetBoxes() {
    try { localStorage.setItem(ASSET_BOX_OPEN_KEY, JSON.stringify(Array.from(openAssetBoxes))); } catch (_) {}
  }

  function applyAssetBoxState(section, key) {
    if (!section || !key) return;
    const isOpen = openAssetBoxes.has(key);
    section.classList.toggle("is-open", isOpen);
    section.classList.toggle("is-collapsed", !isOpen);
    const toggle = section.querySelector("[data-toggle-box]");
    if (toggle) toggle.setAttribute("aria-expanded", String(isOpen));
    const indicator = section.querySelector(".zx-collapse-indicator");
    if (indicator) indicator.textContent = isOpen ? "收起" : "展开";
  }

  function setAssetBoxOpen(key, isOpen, root = document) {
    if (!key) return;
    if (isOpen) openAssetBoxes.add(key); else openAssetBoxes.delete(key);
    saveOpenAssetBoxes();
    (root || document).querySelectorAll(`[data-look-box="${key}"]`).forEach(section => applyAssetBoxState(section, key));
  }

  function toggleAssetBox(key, section) {
    setAssetBoxOpen(key, !openAssetBoxes.has(key), section ? section.parentElement || document : document);
  }

  function formatBytes(n) {
    const size = Number(n) || 0;
    if (size >= 1048576) return (size / 1048576).toFixed(1) + " MB";
    return Math.max(1, Math.round(size / 1024)) + " KB";
  }

  function renderAssetPanel() {
    if (!onlineActive || state.current !== 2) return;
    const main = document.getElementById("main");
    if (!main) return;
    main.querySelectorAll("#zxAssetPanel").forEach(el => el.remove());
    const docs = activeDocuments();
    const selection = latestState.selection || {};
    const chosenCount = LOOK_SLOTS.filter(s => {
      const id = selection[s.key];
      return id && docs.some(d => d.id === id && d.category === s.category);
    }).length;
    const baseModelDocs = docs.filter(d => d.category === "base_model").slice().reverse();
    const chosenModel = baseModelDocs.find(d => d.id === selection.model);
    const badExampleDocs = docs.filter(d => d.category === "bad_example").slice().reverse();
    const section = document.createElement("section");
    section.className = "zx-assets";
    section.id = "zxAssetPanel";
    section.innerHTML = `
      <div class="zx-assets-head">
        <div><div class="zx-assets-kicker">第三步 · 素材选择</div><h2 class="zx-assets-title">按顺序选择整身搭配</h2>
        <p class="zx-assets-sub">从上到下依次是外套、打底、裤子、鞋子；最下方单独保留“基础模特（穿衣前）”底图和“反面教材”。反面教材只作避坑拆解，不参与正常四格选款；穿衣后的G系列生成结果不在这里，而是在第四步。</p></div>
        <span class="zx-assets-count">${chosenCount === 4 ? "整套已选齐" : "已完成 " + chosenCount + " / 4"}</span>
      </div>
      <div class="zx-upload">
        <label><span>素材类别</span><select id="zxAssetCategory">${ASSET_CATEGORIES.map(c => `<option value="${c.value}" ${c.value===assetDraft.category?"selected":""}>${safeText(c.label)}</option>`).join("")}</select></label>
        <label><span>编号（系统自动生成）</span><input type="text" id="zxAssetLabel" readonly value="" placeholder="上传后自动编号，无需填写"></label>
        <button type="button" class="zx-online-btn primary" id="zxAssetPick" ${assetUploading ? "disabled" : ""}>选择图片</button>
        <input type="file" id="zxAssetFile" accept="image/png,image/jpeg,image/webp" multiple hidden>
        <div class="zx-upload-note" id="zxAssetUploadNote">${safeText(assetUploadNote(assetDraft.category))}</div>
        <div class="zx-upload-status" id="zxAssetStatus"></div>
      </div>
      <div class="zx-look-stack">
        ${LOOK_SLOTS.map(s => {
          const boxDocs = docs.filter(d => d.category === s.category).slice().reverse();
          const chosen = docs.find(d => d.id === selection[s.key] && d.category === s.category);
          const isOpen = openAssetBoxes.has(s.key);
          return `<section class="zx-look-box ${chosen?"chosen":""} ${isOpen?"is-open":"is-collapsed"}" data-look-box="${s.key}">
            <div class="zx-look-box-head zx-collapse-toggle" role="button" tabindex="0" data-toggle-box="${s.key}" aria-expanded="${isOpen}">
              <span class="zx-look-big-step">${s.step}</span>
              <div class="zx-look-box-copy"><div class="zx-look-box-kicker">第 ${s.step} 个框 · 共 4 个</div><h3>${s.label}</h3><p>${safeText(s.desc)}${chosen?" · 已选 <strong>"+safeText(chosen.label)+"</strong>":" · 尚未选择"}</p></div>
              <span class="zx-box-meta"><span class="zx-slot-count">${boxDocs.length} 件合格候选</span><span class="zx-collapse-indicator">${isOpen?"收起":"展开"}</span></span>
            </div>
            <div class="zx-look-box-body">${boxDocs.length ? `<div class="zx-asset-grid zx-look-grid">
              ${boxDocs.map(d => {
                const isChosen = selection[s.key] === d.id;
                return `<article class="zx-asset-card ${isChosen?"look-selected":""}" data-asset-card="${safeText(d.id)}">
                  <div class="zx-asset-thumb" data-doc-id="${safeText(d.id)}"><span>正在读取预览…</span><span class="zx-asset-local">${safeText(s.label)}</span></div>
                  <div class="zx-asset-info">
                    <div class="zx-asset-label" title="${safeText(d.label)}">${safeText(d.label || d.filename)} ${isChosen?'<span class="zx-picked-tag">已选</span>':""}</div>
                    <div class="zx-asset-meta">${safeText(d.uploadedBy || "同事")} · ${safeText(formatTime(d.created_at))} · ${safeText(formatBytes(d.sizeBytes))}</div>
                    <div class="zx-asset-actions"><button type="button" class="zx-mini-btn ${isChosen?"":"good"}" data-pick-asset="${safeText(d.id)}" data-pick-slot="${s.key}">${isChosen?"取消选择":"选为"+s.label}</button><a class="zx-mini-btn good zx-hidden" data-download="${safeText(d.id)}" download="${safeText(d.filename || "素材图片")}">下载</a><button type="button" class="zx-mini-btn" data-retire-doc="${safeText(d.id)}">移除</button></div>
                  </div>
                </article>`;
              }).join("")}
            </div>` : `<div class="zx-look-box-empty"><strong>这个框暂时没有合格候选图</strong>${s.key==="bottom"?"原有 B01～B09 因不是干净裤装单品、或是其他模特上身并带水印，已自动停用。请在上方选择“裤子”类别上传干净单品图，合格后继续编号 B10 起。":"请在上方上传类别选择“"+s.label+"”，再上传清晰单品图；不合格的图片会自动停用。"}</div>`}</div>
          </section>`;
        }).join("")}
        <section class="zx-look-box zx-base-model-box ${chosenModel?"chosen":""} ${openAssetBoxes.has("base_model")?"is-open":"is-collapsed"}" data-look-box="base_model">
          <div class="zx-look-box-head zx-collapse-toggle" role="button" tabindex="0" data-toggle-box="base_model" aria-expanded="${openAssetBoxes.has("base_model")}">
            <span class="zx-look-big-step">M</span>
            <div class="zx-look-box-copy"><div class="zx-look-box-kicker">第三步 · 人物基础素材</div><h3>基础模特（穿衣前）</h3><p>这里是还没有换上目标服装的数字人底图，用来确定脸、发型、年龄感和体型；它属于第三步素材，不属于第四步成衣结果。${chosenModel?" 当前基础模特：<strong>"+safeText(chosenModel.label)+"</strong>":" 当前尚未选定。"}</p></div>
            <span class="zx-box-meta"><span class="zx-slot-count">${baseModelDocs.length} 张基础底图</span><span class="zx-collapse-indicator">${openAssetBoxes.has("base_model")?"收起":"展开"}</span></span>
          </div>
          <div class="zx-look-box-body">${baseModelDocs.length ? `<div class="zx-asset-grid zx-look-grid">
            ${baseModelDocs.map(d => {
              const isChosen = selection.model === d.id;
              return `<article class="zx-asset-card ${isChosen?"look-selected":""}" data-asset-card="${safeText(d.id)}">
                <div class="zx-asset-thumb" data-doc-id="${safeText(d.id)}"><span>正在读取完整预览…</span><span class="zx-asset-local">基础模特</span></div>
                <div class="zx-asset-info">
                  <div class="zx-asset-label" title="${safeText(d.label)}">${safeText(d.label || d.filename)} ${isChosen?'<span class="zx-picked-tag">基础模特</span>':""}</div>
                  <div class="zx-asset-meta">${safeText(d.uploadedBy || "同事")} · ${safeText(formatTime(d.created_at))} · ${safeText(formatBytes(d.sizeBytes))}</div>
                  <div class="zx-asset-actions"><button type="button" class="zx-mini-btn ${isChosen?"":"good"}" data-pick-asset="${safeText(d.id)}" data-pick-slot="model">${isChosen?"取消选择":"定为基础模特"}</button><a class="zx-mini-btn good zx-hidden" data-download="${safeText(d.id)}" download="${safeText(d.filename || "基础模特图")}">下载</a><button type="button" class="zx-mini-btn" data-retire-doc="${safeText(d.id)}">移除</button></div>
                </div>
              </article>`;
            }).join("")}
          </div>` : `<div class="zx-look-box-empty"><strong>还没有基础模特底图</strong>未穿衣的数字人底图上传后会放在这里，与外套、打底、裤子、鞋子一起作为第三步的原始素材。</div>`}</div>
        </section>
        <section class="zx-look-box zx-bad-example-box ${openAssetBoxes.has("bad_example")?"is-open":"is-collapsed"}" data-look-box="bad_example">
          <div class="zx-look-box-head zx-collapse-toggle" role="button" tabindex="0" data-toggle-box="bad_example" aria-expanded="${openAssetBoxes.has("bad_example")}">
            <span class="zx-look-big-step">反</span>
            <div class="zx-look-box-copy">
              <div class="zx-look-box-kicker">第三步 · 避坑素材</div>
              <h3>反面教材</h3>
              <p>集中保存错误穿搭、显胖显老、比例失衡或用力过猛等反例，供脚本拆解和避坑对比使用。此分类自动编号为 <strong>F01、F02…</strong>，不会进入正常整套选款。</p>
            </div>
            <span class="zx-box-meta"><span class="zx-slot-count">${badExampleDocs.length} 张反面教材</span><span class="zx-collapse-indicator">${openAssetBoxes.has("bad_example")?"收起":"展开"}</span></span>
          </div>
          <div class="zx-look-box-body">${badExampleDocs.length ? `<div class="zx-asset-grid zx-look-grid">
            ${badExampleDocs.map(d => `<article class="zx-asset-card" data-asset-card="${safeText(d.id)}">
              <div class="zx-asset-thumb" data-doc-id="${safeText(d.id)}"><span>正在读取完整预览…</span><span class="zx-asset-local">反面教材</span></div>
              <div class="zx-asset-info">
                <div class="zx-asset-label" title="${safeText(d.label)}">${safeText(d.label || d.filename)}</div>
                <div class="zx-asset-meta">${safeText(d.uploadedBy || "同事")} · ${safeText(formatTime(d.created_at))} · ${safeText(formatBytes(d.sizeBytes))}</div>
                <div class="zx-asset-actions"><a class="zx-mini-btn good zx-hidden" data-download="${safeText(d.id)}" download="${safeText(d.filename || "反面教材")}">下载</a><button type="button" class="zx-mini-btn" data-retire-doc="${safeText(d.id)}">移除</button></div>
              </div>
            </article>`).join("")}
          </div>` : `<div class="zx-look-box-empty"><strong>还没有反面教材图片</strong>在上方“素材类别”中选择“反面教材”，再点击“选择图片”，可一次选中多张批量上传。</div>`}</div>
        </section>
      </div>`;
    const note = main.querySelector(".note");
    if (note) main.insertBefore(section, note); else main.appendChild(section);

    const categoryEl = document.getElementById("zxAssetCategory");
    const labelEl = document.getElementById("zxAssetLabel");
    categoryEl.addEventListener("change", () => {
      assetDraft.category = categoryEl.value;
      labelEl.placeholder = "上传后自动编号，无需填写";
      const uploadNote = document.getElementById("zxAssetUploadNote");
      if (uploadNote) uploadNote.textContent = assetUploadNote(categoryEl.value);
      setAssetBoxOpen(assetBoxKeyForCategory(categoryEl.value), true, section);
    });
    document.getElementById("zxAssetPick").addEventListener("click", () => document.getElementById("zxAssetFile").click());
    document.getElementById("zxAssetFile").addEventListener("change", event => {
      const files = Array.from(event.target.files || []);
      if (files.length) uploadAssetFiles(files);
    });
    section.querySelectorAll("[data-pick-asset]").forEach(btn => btn.addEventListener("click", () => selectLookAsset(btn.dataset.pickAsset, btn.dataset.pickSlot)));
    section.querySelectorAll("[data-retire-doc]").forEach(btn => btn.addEventListener("click", () => retireDocument(btn.dataset.retireDoc)));
    section.querySelectorAll("[data-toggle-box]").forEach(btn => {
      btn.addEventListener("click", () => toggleAssetBox(btn.dataset.toggleBox, section));
      btn.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          toggleAssetBox(btn.dataset.toggleBox, section);
        }
      });
    });
    hydrateAssetThumbnails(section);
  }

  function renderGeneratedPanel() {
    if (!onlineActive || state.current !== 3) return;
    const main = document.getElementById("main");
    if (!main) return;
    main.querySelectorAll("#zxGeneratedPanel").forEach(el => el.remove());
    // 第四步保留两套独立候选：方案A是整体效果，方案B是绑定自有基础模特的反面效果图。
    const stepTitle = main.querySelector("h1");
    if (stepTitle) stepTitle.textContent = "选择方案A或方案B的成片候选图";
    const stepHint = main.querySelector(".hint");
    if (stepHint) stepHint.textContent = "方案A保存AI穿衣整体效果候选图；方案B保存反面穿衣效果图。两套方案都可以上传、看完整大图、提意见，最后共同选定一张作为成片用图。";
    const oldOptions = main.querySelector(":scope > .options");
    if (oldOptions) oldOptions.remove();
    const stepNote = main.querySelector(":scope > .note");
    if (stepNote) stepNote.textContent = "方案A和方案B共用唯一的“成片用图”，改选任何一张都会保留旧版本备份；方案B只能绑定你在第三步选定的基础模特，绝不会采用“人物参考”里的其他人。";
    const allDocs = activeDocuments();
    const planDocs = {
      A: allDocs.filter(d => d.category === GENERATED_PLANS.A.category).slice().reverse(),
      B: allDocs.filter(d => d.category === GENERATED_PLANS.B.category).slice().reverse()
    };
    const selection = latestState.selection || {};
    const selectedModel = allDocs.find(d => d.id === selection.model && d.category === "base_model") || null;
    const chosenResult = [...planDocs.A, ...planDocs.B].find(d => d.id === selection.result) || null;
    const chosenPlanKey = chosenResult ? (chosenResult.category === GENERATED_PLANS.B.category ? "B" : "A") : "";
    const busy = generatedUploading || assetUploading;

    function planHtml(key) {
      const plan = GENERATED_PLANS[key];
      const docs = planDocs[key];
      const isB = key === "B";
      const chosen = chosenResult && chosenPlanKey === key ? chosenResult : null;
      const boxKey = "plan_" + key;
      const isOpen = openAssetBoxes.has(boxKey);
      const needsModel = isB && !selectedModel;
      const currentBanner = chosen ? `<div class="zx-generated-current">
          <span class="zx-look-big-step">${key}</span>
          <div><strong>当前成片用图：${safeText(plan.name)} · ${safeText(chosen.label || chosen.filename)}</strong><small>${isB && chosen.boundModelLabel ? "绑定基础模特：" + safeText(chosen.boundModelLabel) + " · " : ""}由 ${safeText(chosen.uploadedBy || "同事")} 上传 · ${safeText(formatTime(chosen.created_at))} · 每次改选都会保留历史备份</small></div>
        </div>` : "";
      const binding = isB ? (selectedModel
        ? `<div class="zx-plan-binding"><span class="zx-plan-binding-mark">M</span><div><strong>当前绑定基础模特：${safeText(selectedModel.label || selectedModel.filename)}</strong><small>方案B每张新上传图片都会在后台绑定这位基础模特；第三步“人物参考”中的其他人物不会被采用。</small></div></div>`
        : `<div class="zx-plan-binding missing"><span class="zx-plan-binding-mark">!</span><div><strong>还没有选定你自己的基础模特</strong><small>请先回到第三步展开“基础模特（穿衣前）”，选定你自己的数字人底图，再回来上传方案B。此限制不适用于其他人像参考。</small></div></div>`) : "";
      const uploadHint = isB
        ? (selectedModel ? `仅上传以当前基础模特「${safeText(selectedModel.label || selectedModel.filename)}」生成的反面穿衣效果图。系统会自动编号为 B01、B02…` : "需要先在第三步选定你自己的基础模特，方案B上传才会启用。")
        : "上传实际生成的AI穿衣整体效果候选图，可一次多选；每张图会保留上传人和版本记录。";
      const emptyText = isB
        ? `<div class="zx-look-box-empty"><strong>方案B还没有反面穿衣效果图</strong>${selectedModel ? "点击上方“上传方案B”，只添加以当前基础模特生成的反面效果图；上传后会自动编号并绑定这位模特。" : "先在第三步选定你自己的基础模特，才能在这里上传反面穿衣效果图。"}</div>`
        : `<div class="zx-look-box-empty"><strong>方案A还没有AI穿衣整体效果候选图</strong>点击上方“上传方案A”，把实际生成的整体试穿图传进来；若你上传过其他生成候选，它们也会显示在这里。</div>`;
      const cards = docs.map(d => {
        const isChosen = chosenResult && chosenResult.id === d.id;
        const boundCurrent = !isB || Boolean(d.boundModelId && selectedModel && d.boundModelId === selectedModel.id);
        const bindingMeta = isB
          ? `<div class="zx-plan-doc-binding ${boundCurrent ? "" : "mismatch"}">绑定基础模特：${safeText(d.boundModelLabel || "未记录")}${boundCurrent ? "" : selectedModel ? " · 不是当前选定的基础模特" : " · 当前尚未选定基础模特"}</div>`
          : "";
        return `<article class="zx-asset-card ${isChosen ? "look-selected" : ""}" data-asset-card="${safeText(d.id)}">
          <div class="zx-asset-thumb" data-doc-id="${safeText(d.id)}"><span>正在读取完整预览…</span><span class="zx-asset-local">${safeText(plan.badge)}</span></div>
          <div class="zx-asset-info">
            <div class="zx-asset-label" title="${safeText(d.label || d.filename)}">${safeText(d.label || d.filename)} ${isChosen ? '<span class="zx-picked-tag">成片用图</span>' : ""}</div>
            ${bindingMeta}
            <div class="zx-asset-meta">${safeText(d.uploadedBy || "同事")} · ${safeText(formatTime(d.created_at))} · ${safeText(formatBytes(d.sizeBytes))}</div>
            <div class="zx-asset-actions"><button type="button" class="zx-mini-btn ${isChosen ? "" : "good"}" data-pick-asset="${safeText(d.id)}" data-pick-slot="result" ${(!isChosen && !boundCurrent) ? "disabled" : ""}>${isChosen ? "取消成片用图" : boundCurrent ? "选为成片用图" : "模特不匹配"}</button><a class="zx-mini-btn good zx-hidden" data-download="${safeText(d.id)}" download="${safeText(d.filename || plan.name + "候选图")}">下载</a><button type="button" class="zx-mini-btn" data-retire-doc="${safeText(d.id)}">移除</button></div>
          </div>
        </article>`;
      }).join("");
      return `<section class="zx-plan-card zx-plan-${key.toLowerCase()} ${chosen ? "chosen" : ""} ${isOpen ? "is-open" : "is-collapsed"}" data-generated-plan="${key}" data-look-box="${boxKey}">
        <div class="zx-plan-head zx-collapse-toggle" role="button" tabindex="0" data-toggle-box="${boxKey}" aria-expanded="${isOpen}">
          <span class="zx-plan-letter">${key}</span>
          <div class="zx-plan-copy"><div class="zx-assets-kicker">第四步 · ${safeText(plan.name)}</div><h3>${safeText(plan.name)}｜${safeText(plan.title)}</h3><p>${isB ? "反面穿衣效果图只接受你自己的基础模特，必须先在第三步选定基础模特；上传时后台会自动记录绑定对象。" : "这里保存AI实际生成的整体试衣候选图，不和第三步的服装原始素材混在一起。"}</p></div>
          <span class="zx-box-meta"><span class="zx-assets-count">${docs.length} 张候选</span><span class="zx-collapse-indicator">${isOpen ? "收起" : "展开"}</span></span>
        </div>
        <div class="zx-plan-body">
          ${currentBanner}
          ${binding}
          <div class="zx-plan-upload">
            <div class="zx-plan-upload-copy"><strong>上传${safeText(plan.name)}候选图</strong><small>${uploadHint}</small></div>
            <button type="button" class="zx-online-btn primary" id="zxPlan${key}Pick" ${busy ? "disabled" : ""}>${generatedUploading && generatedUploadingPlan === key ? "正在上传…" : needsModel ? "去第三步选定基础模特" : "选择图片上传"}</button>
            <input type="file" id="zxPlan${key}File" accept="image/png,image/jpeg,image/webp" multiple hidden>
            <div class="zx-plan-status" id="zxPlan${key}Status"></div>
          </div>
          ${docs.length ? `<div class="zx-asset-grid zx-generated-grid">${cards}</div>` : emptyText}
        </div>
      </section>`;
    }

    const section = document.createElement("section");
    section.className = "zx-assets zx-generated-panel";
    section.id = "zxGeneratedPanel";
    section.innerHTML = `
      <div class="zx-assets-head">
        <div><div class="zx-assets-kicker">第四步 · 两套方案共同验收</div><h2 class="zx-assets-title">方案A / 方案B成片候选</h2>
        <p class="zx-assets-sub">两套方案分开保存、分别上传，双方都能看完整大图、提意见。最终只需要从A或B里选定一张“成片用图”；改选不会覆盖旧版本。</p></div>
        <span class="zx-assets-count">${chosenResult ? "已选定：" + safeText(GENERATED_PLANS[chosenPlanKey].name) : "等待共同挑选"} · 共 ${planDocs.A.length + planDocs.B.length} 张</span>
      </div>
      <div class="zx-plan-stack">${planHtml("A")}${planHtml("B")}</div>
      <div class="note" style="margin-top:14px">点击任意候选图可看完整大图。方案A是AI穿衣整体效果，方案B是绑定你自己的基础模特的反面穿衣效果图；只有标记为“成片用图”的那一张进入后续视频。</div>`;
    const note = main.querySelector(":scope > .note");
    if (note) main.insertBefore(section, note); else main.appendChild(section);
    const navStatus = main.querySelector(".nav-status");
    if (navStatus) navStatus.textContent = chosenResult ? "已选定成片用图：" + GENERATED_PLANS[chosenPlanKey].name + " · " + chosenResult.label.split("｜")[0] : "请先从方案A或方案B中选定一张";
    section.querySelectorAll("[data-pick-asset]").forEach(btn => btn.addEventListener("click", () => selectLookAsset(btn.dataset.pickAsset, btn.dataset.pickSlot)));
    section.querySelectorAll("[data-retire-doc]").forEach(btn => btn.addEventListener("click", () => retireDocument(btn.dataset.retireDoc)));
    ["A", "B"].forEach(key => {
      const pick = section.querySelector(`#zxPlan${key}Pick`);
      const file = section.querySelector(`#zxPlan${key}File`);
      if (!pick || !file) return;
      pick.addEventListener("click", () => {
        if (generatedUploading || assetUploading) return;
        if (key === "B") {
          const latestDocs = activeDocuments();
          const model = latestDocs.find(d => d.id === ((latestState.selection || {}).model || "") && d.category === "base_model");
          if (!model) {
            setAssetBoxOpen("base_model", true, document);
            state.current = 2;
            saveState();
            render();
            toastOnline("已带你到第三步：请在“基础模特（穿衣前）”中选定你自己的模特，再回第四步上传方案B。");
            requestAnimationFrame(() => {
              const box = document.querySelector('[data-look-box="base_model"]');
              if (box) box.scrollIntoView({ behavior: "smooth", block: "center" });
            });
            return;
          }
          const confirmed = confirm("上传方案B前请确认：\n\n接下来上传的每一张反面穿衣效果图，都必须是基于你自己的基础模特「" + (model.label || model.filename) + "」生成的，不能使用第三步“人物参考”里的其他人物形象。\n\n确认后继续选择图片。");
          if (!confirmed) return;
        }
        file.click();
      });
      file.addEventListener("change", event => {
        const files = Array.from(event.target.files || []);
        event.target.value = "";
        if (files.length) uploadGeneratedFiles(files, key);
      });
    });
    section.querySelectorAll(".zx-plan-card [data-toggle-box]").forEach(btn => {
      btn.addEventListener("click", () => toggleAssetBox(btn.dataset.toggleBox, btn.closest(".zx-plan-card")));
      btn.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          toggleAssetBox(btn.dataset.toggleBox, btn.closest(".zx-plan-card"));
        }
      });
    });
    hydrateAssetThumbnails(section);
  }

  function generatedPlanStatus(planKey, text) {
    const el = document.getElementById("zxPlan" + planKey + "Status");
    if (!el) return;
    el.textContent = text;
    el.classList.add("show");
  }

  async function uploadGeneratedFiles(files, planKey) {
    if (generatedUploading || assetUploading || !onlineActive) return;
    const plan = GENERATED_PLANS[planKey];
    if (!plan) return;
    if (planKey === "B") {
      const model = activeDocuments().find(d => d.id === ((latestState.selection || {}).model || "") && d.category === "base_model");
      if (!model) {
        toastOnline("请先到第三步选定你自己的基础模特，再上传方案B。");
        return;
      }
    }
    generatedUploading = true;
    generatedUploadingPlan = planKey;
    setAssetBoxOpen("plan_" + planKey, true, document);
    renderGeneratedPanel();
    let ok = 0, failed = 0, lastAssigned = "";
    try {
      for (let i = 0; i < files.length; i++) {
        generatedPlanStatus(planKey, `正在处理并上传 ${i + 1} / ${files.length}：${files[i].name}`);
        try {
          const prepared = await prepareAssetImage(files[i]);
          const baseName = files[i].name.replace(/\.[^.]+$/, "") || plan.name + "候选图";
          setSync("saving", "正在上传" + plan.name + "候选图");
          const data = await rpc("zx_upload_document", {
            p_project_id: roomId, p_edit_key: editKey, p_actor: actor,
            p_document_id: uid("d-"), p_category: plan.category,
            p_label: baseName, p_filename: prepared.filename,
            p_mime_type: prepared.mimeType, p_data_base64: arrayBufferToBase64(prepared.bytes)
          });
          version = Number(data.version) || version;
          latestState = data.state || latestState;
          projectTitle = data.title || projectTitle;
          const savedDoc = (data.state && data.state.documents) ? data.state.documents[data.state.documents.length - 1] : null;
          if (savedDoc && /^B\d+$/.test(String(savedDoc.label || ""))) lastAssigned = savedDoc.label;
          ok++;
          setSync("ok", "已保存 · V" + version);
          announceChange();
          renderOnlineBar();
        } catch (error) {
          failed++;
          console.error(plan.name + "候选图上传失败", error);
          if (String(error && error.message || error).includes("ZX_BASE_MODEL_REQUIRED")) {
            toastOnline(friendlyError(error));
            break;
          }
        }
      }
    } finally {
      generatedUploading = false;
      generatedUploadingPlan = "";
      renderGeneratedPanel();
      if (drawerKind === "history") loadVersionsAndRender(false);
      if (ok) {
        generatedPlanStatus(planKey, `已上传 ${ok} 张${lastAssigned ? "，最新自动编号：" + lastAssigned : ""}，双方页面会自动同步。`);
        toastOnline(`已上传 ${ok} 张${plan.name}候选图${lastAssigned ? "，最新编号：" + lastAssigned : ""}，双方页面自动同步`);
      }
      if (failed) {
        generatedPlanStatus(planKey, `有 ${failed} 张没有上传成功，请检查格式、大小、网络或基础模特绑定后重试。`);
      }
    }
  }

  function assetStatus(text) {
    const el = document.getElementById("zxAssetStatus");
    if (!el) return;
    el.textContent = text;
    el.classList.add("show");
  }

  async function loadAssetUrl(id) {
    if (assetUrls.has(id)) return assetUrls.get(id);
    const promise = rpc("zx_get_document", { p_project_id: roomId, p_edit_key: editKey, p_document_id: id }).then(data => {
      const binary = atob(data.dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return URL.createObjectURL(new Blob([bytes], { type: data.mimeType || "application/octet-stream" }));
    });
    assetUrls.set(id, promise);
    try { return await promise; } catch (error) { assetUrls.delete(id); throw error; }
  }

  function queueAssetLoad(id) {
    if (assetUrls.has(id)) return assetUrls.get(id);
    return new Promise((resolve, reject) => {
      assetLoadQueue.push({ id, resolve, reject });
      pumpAssetLoadQueue();
    });
  }

  function pumpAssetLoadQueue() {
    while (assetLoadsRunning < 4 && assetLoadQueue.length) {
      const job = assetLoadQueue.shift();
      assetLoadsRunning++;
      queueMicrotask(() => loadAssetUrl(job.id).then(job.resolve, job.reject).finally(() => {
        assetLoadsRunning--;
        pumpAssetLoadQueue();
      }));
    }
  }

  async function showAssetPreview(id) {
    const doc = (latestState.documents || []).find(d => d.id === id);
    if (!doc) return;
    try {
      const url = await loadAssetUrl(id);
      showModal(`
        <div class="zx-preview-head">
          <div><h2>${safeText(doc.label || doc.filename)}</h2><div class="zx-preview-meta">${safeText(doc.categoryName || assetCategoryLabel(doc.category))} · ${safeText(doc.uploadedBy || "同事")} · ${safeText(formatBytes(doc.sizeBytes))} · 完整原比例预览</div></div>
          <button type="button" class="zx-close" id="zxPreviewClose" aria-label="关闭大图">×</button>
        </div>
        <div class="zx-preview-stage"><img src="${url}" alt="${safeText(doc.label || doc.filename)} 完整图片"></div>
        <div class="zx-preview-actions"><span class="zx-helper">图片完整显示，没有裁掉上下或左右。可继续放大浏览器查看细节。</span><a class="zx-online-btn primary" href="${url}" download="${safeText(doc.filename || "素材图片")}">下载原图</a></div>`);
      ui.modal.classList.add("zx-preview-modal");
      document.getElementById("zxPreviewClose").addEventListener("click", hideModal);
      ui.modalBackdrop.onclick = event => { if (event.target === ui.modalBackdrop) hideModal(); };
    } catch (error) {
      toastOnline("完整图片读取失败，请稍后再点一次");
    }
  }

  function hydrateAssetThumbnails(scope) {
    scope.querySelectorAll(".zx-asset-thumb[data-doc-id]").forEach(async thumb => {
      const id = thumb.dataset.docId;
      try {
        const url = await queueAssetLoad(id);
        if (!thumb.isConnected) return;
        const img = document.createElement("img");
        img.alt = "素材完整缩略图，点击放大";
        img.tabIndex = 0;
        img.setAttribute("role", "button");
        img.title = "点击查看完整大图";
        img.src = url;
        img.addEventListener("click", () => showAssetPreview(id));
        img.addEventListener("keydown", event => {
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); showAssetPreview(id); }
        });
        thumb.querySelector("span:not(.zx-asset-local)")?.remove();
        thumb.insertBefore(img, thumb.firstElementChild);
        const zoom = document.createElement("span");
        zoom.className = "zx-asset-zoom";
        zoom.textContent = "点击看全图";
        thumb.appendChild(zoom);
        const download = scope.querySelector(`[data-download="${CSS.escape(id)}"]`);
        if (download) { download.href = url; download.classList.remove("zx-hidden"); }
      } catch (error) {
        const status = thumb.querySelector("span");
        if (status) status.textContent = "预览读取失败";
      }
    });
  }

  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunk = 0x8000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  async function prepareAssetImage(file) {
    const allowed = ["image/png", "image/jpeg", "image/webp"];
    if (!allowed.includes(file.type)) throw new Error("只支持 PNG、JPG、WEBP 图片");
    if (file.size > 20 * 1024 * 1024) throw new Error("原图超过20MB，请先导出小一点的版本");
    const bitmap = await createImageBitmap(file);
    let width = bitmap.width, height = bitmap.height;
    const maxSide = Math.max(width, height);
    const needResize = maxSide > 1800 || file.size > 1.8 * 1024 * 1024;
    if (!needResize && file.size <= 2.8 * 1024 * 1024) {
      bitmap.close();
      return { mimeType: file.type, filename: file.name, bytes: await file.arrayBuffer() };
    }
    const scale = Math.min(1, 1800 / maxSide);
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext("2d", { alpha: false });
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    let blob = null;
    for (const quality of [0.9, 0.82, 0.72]) {
      blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= 2.8 * 1024 * 1024) break;
    }
    if (!blob) throw new Error("图片压缩失败");
    return { mimeType: "image/jpeg", filename: file.name.replace(/\.[^.]+$/, "") + ".jpg", bytes: await blob.arrayBuffer() };
  }

  async function uploadAssetFiles(files) {
    if (assetUploading || !onlineActive) return;
    assetUploading = true;
    let ok = 0, failed = 0, lastAssigned = "";
    const pick = document.getElementById("zxAssetPick"); if (pick) pick.disabled = true;
    try {
      for (let i = 0; i < files.length; i++) {
        assetStatus(`正在处理并上传 ${i + 1} / ${files.length}：${files[i].name}`);
        try {
          const prepared = await prepareAssetImage(files[i]);
          const baseName = files[i].name.replace(/\.[^.]+$/, "");
          const baseLabel = assetDraft.label.trim();
          const label = baseLabel ? (files.length > 1 ? baseLabel + " · " + baseName : baseLabel) : baseName;
          setSync("saving", "正在上传素材");
          const data = await rpc("zx_upload_document", {
            p_project_id: roomId, p_edit_key: editKey, p_actor: actor,
            p_document_id: uid("d-"), p_category: assetDraft.category,
            p_label: label, p_filename: prepared.filename,
            p_mime_type: prepared.mimeType, p_data_base64: arrayBufferToBase64(prepared.bytes)
          });
          version = Number(data.version) || version;
          latestState = data.state || latestState;
          projectTitle = data.title || projectTitle;
          const savedDoc = (data.state && data.state.documents) ? data.state.documents[data.state.documents.length - 1] : null;
          if (savedDoc && (/^\d+$/.test(String(savedDoc.label || "")) || /^F\d+$/.test(String(savedDoc.label || "")))) lastAssigned = savedDoc.label;
          ok++;
          setSync("ok", "已保存 · V" + version);
          announceChange();
          renderOnlineBar();
        } catch (error) {
          failed++;
          console.error("素材上传失败", error);
        }
      }
    } finally {
      assetUploading = false;
      if (ok) setAssetBoxOpen(assetBoxKeyForCategory(assetDraft.category), true, document);
      assetDraft.label = "";
      renderAssetPanel();
      renderGeneratedPanel();
      if (drawerKind === "history") loadVersionsAndRender(false);
      if (ok) toastOnline(`已上传 ${ok} 份素材${lastAssigned ? "，自动编号：" + lastAssigned : ""}，双方页面自动同步`);
      if (failed) {
        const still = document.getElementById("zxAssetStatus");
        if (still) { still.textContent = `有 ${failed} 份没有上传成功，请检查格式、大小或网络后重试。`; still.classList.add("show"); }
      }
    }
  }

  async function selectLookAsset(docId, slotKey) {
    if (!onlineActive) return;
    const doc = activeDocuments().find(d => d.id === docId);
    if (!doc) return;
    const slotDef = slotKey === "result" ? RESULT_SLOT : slotKey === "model" ? MODEL_SLOT : LOOK_SLOTS.find(s => s.key === slotKey);
    if (!slotDef) return;
    const currentId = (latestState.selection || {})[slotKey] || "";
    const clearing = currentId === docId;
    try {
      setSync("saving", "正在保存搭配选择");
      const data = await rpc("zx_apply", {
        p_project_id: roomId, p_edit_key: editKey, p_actor: actor, p_action: "select_asset",
        p_payload: { slot: slotKey, id: clearing ? "" : docId },
        p_summary: (clearing ? "取消选择" : "选定") + slotDef.label + "：" + (doc.label || doc.filename)
      });
      version = Number(data.version) || version;
      latestState = data.state || latestState;
      setSync("ok", "已保存 · V" + version);
      announceChange();
      renderAssetPanel();
      renderGeneratedPanel();
      renderOnlineBar();
      toastOnline(clearing ? "已取消" + slotDef.label + "选择" : "已选定" + slotDef.label + "：" + (doc.label || doc.filename));
    } catch (error) {
      setSync(connected ? "ok" : "offline", connected ? "已同步 · V" + version : "网络中断");
      toastOnline(friendlyError(error));
    }
  }

  async function retireDocument(id) {
    const doc = (latestState.documents || []).find(d => d.id === id);
    if (!doc) return;
    if (!confirm("确定从当前流程移除「" + (doc.label || doc.filename) + "」吗？\n\n它不会被永久删除：旧备份仍保留，恢复到此前的版本可以重新找回。")) return;
    try {
      const data = await rpc("zx_apply", {
        p_project_id: roomId, p_edit_key: editKey, p_actor: actor, p_action: "retire_document",
        p_payload: { id }, p_summary: "从当前素材库移除：" + (doc.label || doc.filename)
      });
      version = Number(data.version) || version;
      latestState = data.state || latestState;
      setSync("ok", "已保存 · V" + version);
      announceChange();
      renderAssetPanel();
      renderGeneratedPanel();
      renderOnlineBar();
      toastOnline("已从当前流程移除；之前的备份仍保留");
    } catch (error) { toastOnline(friendlyError(error)); }
  }

  function openDrawer(kind) {
    drawerKind = kind;
    ui.drawer.classList.add("open");
    ui.drawer.setAttribute("aria-hidden", "false");
    ui.drawerBackdrop.classList.add("open");
    refreshOpenDrawer(true);
  }

  function closeDrawer() {
    drawerKind = "";
    ui.drawer.classList.remove("open");
    ui.drawer.setAttribute("aria-hidden", "true");
    ui.drawerBackdrop.classList.remove("open");
  }

  function refreshOpenDrawer(force = false) {
    if (!drawerKind) return;
    if (drawerKind === "comments") renderComments(force);
    if (drawerKind === "history") loadVersionsAndRender(force);
  }

  function currentStepInfo() {
    if (state.current >= 7) return { id: "overall", name: "完整流程", label: "完整流程" };
    const s = steps[state.current];
    return { id: s.id, name: s.short, label: "第" + s.num + "步 · " + s.short };
  }

  function formatTime(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  function renderComments(preserveDraft = false) {
    if (drawerKind !== "comments") return;
    const current = currentStepInfo();
    const draft = preserveDraft ? (document.getElementById("zxCommentInput")?.value || "") : "";
    ui.drawerKicker.textContent = "团队意见 · 实时同步";
    ui.drawerTitle.textContent = current.label;
    const list = (latestState.comments || []).filter(c => c.stepId === current.id);
    const unresolved = list.filter(c => !c.resolved);
    const resolved = list.filter(c => c.resolved);
    const card = c => `
      <article class="zx-comment ${c.resolved ? "resolved" : ""}" data-comment-id="${safeText(c.id)}">
        <div class="zx-comment-top"><div><span class="zx-comment-author">${safeText(c.author || "同事")}</span><span class="zx-comment-time">${safeText(formatTime(c.created_at))}</span></div>${c.resolved ? '<span class="zx-tag" style="font-size:10px;color:#17634f;font-weight:800">已处理</span>' : ""}</div>
        <div class="zx-comment-text">${safeText(c.text)}</div>
        <div class="zx-comment-actions"><button type="button" class="zx-mini-btn ${c.resolved ? "" : "good"}" data-resolve="${safeText(c.id)}" data-to="${c.resolved ? "false" : "true"}">${c.resolved ? "重新打开" : "标记已处理"}</button></div>
      </article>`;
    ui.drawerBody.innerHTML = list.length
      ? `${unresolved.length ? unresolved.map(card).join("") : ""}${resolved.length ? `<div style="font-size:11px;color:#868679;margin:16px 0 8px;font-weight:800">已处理 ${resolved.length} 条</div>${resolved.map(card).join("")}` : ""}`
      : `<div class="zx-empty"><strong>这里还没有意见</strong>在下面写下想法，另一位负责人会实时看到。<br>例如：“第4镜的皮鞋不够真实，建议重做。”</div>`;
    ui.drawerFoot.innerHTML = `
      <textarea class="zx-textarea" id="zxCommentInput" maxlength="2000" placeholder="写下对「${safeText(current.label)}」的意见或修改建议…">${safeText(draft)}</textarea>
      <div class="zx-drawer-foot-actions"><span class="zx-helper">会记录你的名字和时间，内容不会被覆盖。</span><button type="button" class="zx-online-btn primary" id="zxCommentSend" ${commentSending ? "disabled" : ""}>发送意见</button></div>`;
    const input = document.getElementById("zxCommentInput");
    if (draft) { input.focus(); input.setSelectionRange(draft.length, draft.length); }
    document.getElementById("zxCommentSend").addEventListener("click", () => addComment(current));
    ui.drawerBody.querySelectorAll("[data-resolve]").forEach(btn => btn.addEventListener("click", () => resolveComment(btn.dataset.resolve, btn.dataset.to === "true")));
  }

  async function addComment(current) {
    const input = document.getElementById("zxCommentInput");
    const text = input.value.trim();
    if (!text) { input.focus(); toastOnline("请先写下意见内容"); return; }
    if (!onlineActive) { toastOnline("当前离线，暂时无法发送意见"); return; }
    commentSending = true;
    document.getElementById("zxCommentSend").disabled = true;
    try {
      const data = await rpc("zx_apply", {
        p_project_id: roomId, p_edit_key: editKey, p_actor: actor, p_action: "add_comment",
        p_payload: { id: uid("c-"), stepId: current.id, stepName: current.name, text },
        p_summary: "在「" + current.label + "」提出意见：" + text.slice(0, 60)
      });
      version = Number(data.version) || version;
      latestState = data.state || latestState;
      cloudAnswers = { ...(latestState.answers || {}) };
      commentSending = false;
      setSync("ok", "已保存 · V" + version);
      announceChange();
      renderComments(false);
      renderOnlineBar();
      toastOnline("意见已保存并同步");
    } catch (error) {
      commentSending = false;
      const btn = document.getElementById("zxCommentSend"); if (btn) btn.disabled = false;
      toastOnline(friendlyError(error));
    }
  }

  async function resolveComment(id, resolved) {
    if (!onlineActive) return;
    const c = (latestState.comments || []).find(x => x.id === id);
    try {
      const data = await rpc("zx_apply", {
        p_project_id: roomId, p_edit_key: editKey, p_actor: actor, p_action: "resolve_comment",
        p_payload: { id, resolved },
        p_summary: (resolved ? "标记已处理：" : "重新打开意见：") + (c ? String(c.text).slice(0, 55) : id)
      });
      version = Number(data.version) || version;
      latestState = data.state || latestState;
      cloudAnswers = { ...(latestState.answers || {}) };
      setSync("ok", "已保存 · V" + version);
      announceChange();
      renderComments(false);
      renderOnlineBar();
    } catch (error) { toastOnline(friendlyError(error)); }
  }

  async function loadVersionsAndRender(force) {
    if (drawerKind !== "history") return;
    ui.drawerKicker.textContent = "不可覆盖的历史备份";
    ui.drawerTitle.textContent = projectTitle;
    if (!force && versionCache && versionCache.current_version === version) { renderHistory(); return; }
    ui.drawerBody.innerHTML = `<div class="zx-empty">正在读取备份版本…</div>`;
    ui.drawerFoot.innerHTML = "";
    try {
      versionCache = await rpc("zx_get_versions", { p_project_id: roomId, p_edit_key: editKey, p_limit: 300 });
      renderHistory();
    } catch (error) {
      ui.drawerBody.innerHTML = `<div class="zx-error show">${safeText(friendlyError(error))}</div>`;
    }
  }

  function actionLabel(action) {
    return ({
      create: "新建", set_answer: "修改选择", add_comment: "新增意见",
      resolve_comment: "处理意见", add_document: "上传素材",
      select_asset: "选定搭配", retire_document: "移除素材",
      assign_labels: "统一编号", reclassify_documents: "素材分类",
      batch_retire_documents: "自动筛选素材", restore: "恢复旧版本"
    })[action] || action;
  }

  function renderHistory() {
    if (drawerKind !== "history" || !versionCache) return;
    const rows = versionCache.versions || [];
    ui.drawerBody.innerHTML = rows.length ? rows.map(v => `
      <article class="zx-version ${v.version === version ? "current-version" : ""}">
        <div class="zx-version-top"><span class="zx-vnum">V${String(v.version).padStart(4, "0")}</span><span class="zx-vtag">${safeText(actionLabel(v.action))}</span><span class="zx-vwho">${safeText(v.actor || "同事")} · ${safeText(formatTime(v.created_at))}</span>${v.version === version ? '<span class="zx-vtag">当前</span>' : ""}</div>
        <div class="zx-vsummary">${safeText(v.summary || "")}</div>
        <div class="zx-vactions">${v.version === version ? "" : `<button type="button" class="zx-mini-btn good" data-restore="${v.version}">恢复到这个版本</button>`}</div>
      </article>`).join("") : `<div class="zx-empty">还没有历史记录。</div>`;
    ui.drawerFoot.innerHTML = `
      <div class="zx-helper" style="margin-bottom:9px">每次修改都会生成一个新的完整快照。恢复旧版本也不会删除任何记录，而是再生成一个新版本。</div>
      <button type="button" class="zx-online-btn" id="zxDownloadBackup">下载全部备份（JSON）</button>`;
    ui.drawerBody.querySelectorAll("[data-restore]").forEach(btn => btn.addEventListener("click", () => restoreVersion(Number(btn.dataset.restore))));
    document.getElementById("zxDownloadBackup").addEventListener("click", downloadBackup);
  }

  async function restoreVersion(targetVersion) {
    if (syncRunning) { toastOnline("请等待当前修改保存完成后再恢复"); return; }
    const versionRow = (versionCache && versionCache.versions || []).find(v => Number(v.version) === targetVersion);
    if (!versionRow) return;
    if (!confirm("确定恢复到 V" + String(targetVersion).padStart(4, "0") + " 吗？\n\n当前内容不会消失，会保留在历史里；这次恢复也会生成一个新版本。")) return;
    ui.drawerBody.style.opacity = ".55";
    try {
      const data = await rpc("zx_apply", {
        p_project_id: roomId, p_edit_key: editKey, p_actor: actor, p_action: "restore",
        p_payload: { snapshot: versionRow.state },
        p_summary: "一键恢复到 V" + String(targetVersion).padStart(4, "0")
      });
      version = Number(data.version) || version;
      latestState = data.state || latestState;
      cloudAnswers = { ...(latestState.answers || {}) };
      applyingRemote = true;
      state.answers = { ...cloudAnswers };
      state.current = firstMissingStep();
      state.furthest = 0;
      syncFurthestFromAnswers();
      originalRender();
      applyingRemote = false;
      renderAssetPanel();
      renderGeneratedPanel();
      setSync("ok", "已恢复并保存为 V" + version);
      announceChange();
      versionCache = null;
      ui.drawerBody.style.opacity = "1";
      await loadVersionsAndRender(true);
      renderOnlineBar();
      toastOnline("已恢复到 V" + String(targetVersion).padStart(4, "0") + "，恢复前内容仍在历史中");
    } catch (error) {
      ui.drawerBody.style.opacity = "1";
      toastOnline(friendlyError(error));
    }
  }

  function downloadBackup() {
    if (!versionCache) return;
    const payload = {
      exported_at: new Date().toISOString(),
      tool: "着序视频制作室",
      project: { id: roomId, title: projectTitle, current_version: versionCache.current_version },
      versions: versionCache.versions
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "着序备份_" + projectTitle.replace(/[\\/:*?\"<>|]/g, "_") + "_V" + String(version).padStart(4, "0") + ".json";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toastOnline("全部备份已保存到下载文件夹");
  }

  function showInviteModal() {
    if (!onlineActive) { toastOnline("项目尚未连接，暂时没有邀请链接"); return; }
    const url = inviteUrl();
    showModal(`
      <div class="zx-modal-mark">着</div>
      <h2>邀请同事共同编辑</h2>
      <p>把下面整段链接发给同事。对方不需要 GitHub 账号，也不用注册；打开后输入自己的名字，就能与你同权修改、提意见和查看备份。</p>
      <div class="zx-link-box" id="zxInviteText">${safeText(url)}</div>
      <div class="zx-modal-actions">
        <button type="button" class="zx-online-btn" id="zxInviteClose">关闭</button>
        <button type="button" class="zx-online-btn primary" id="zxInviteCopy">复制邀请链接</button>
      </div>
      <p class="zx-modal-note">拿到链接的人都能修改，所以请只在内部同事之间转发。项目里的每一个选择、意见和恢复操作都会自动留版本。</p>`);
    document.getElementById("zxInviteClose").addEventListener("click", hideModal);
    document.getElementById("zxInviteCopy").addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(url); toastOnline("邀请链接已复制，可以发给同事了"); }
      catch (_) {
        const range = document.createRange(); range.selectNodeContents(document.getElementById("zxInviteText"));
        const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
        toastOnline("请按 Ctrl+C 复制选中的链接");
      }
    });
  }

  function boot() {
    injectMarkup();
    renderOnlineBar();
    window.addEventListener("online", () => { if (onlineActive) { refreshProject(); processAnswerSync(); } });
    window.addEventListener("offline", () => { connected = false; setSync("offline", "当前离线，修改暂存在本机"); });
    if (!configured) {
      setSync("offline", "尚未配置在线服务");
      showLobby();
      return;
    }
    client = supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      realtime: { params: { eventsPerSecond: 8 } }
    });
    const invite = parseInvite(location.href);
    if (invite) {
      if (actor) connectProject({ ...invite, isNew: false }, true);
      else showIdentity("", "同事邀请你一起制作视频", name => connectProject({ ...invite, isNew: false }, true));
    } else {
      showLobby();
    }
  }

  boot();
})();
