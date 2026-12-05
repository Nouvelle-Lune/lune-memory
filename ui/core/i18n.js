// Localization catalog and formatting helpers for the Lune Memory web console.
// Each entry provides English, Simplified Chinese and Traditional Chinese in locale order.

export const LOCALES = ["en", "zh-Hans", "zh-Hant"];

export const MESSAGES = {
    documentTitle: ["Lune Memory", "Lune Memory", "Lune Memory"],
    localSettings: ["Local memory console", "本地记忆控制台", "本機記憶控制台"],
    theme: ["Theme", "主题", "主題"],
    language: ["Language", "语言", "語言"],
    themeSystem: ["System", "跟随系统", "跟隨系統"],
    themeLight: ["Light", "浅色", "淺色"],
    themeDark: ["Dark", "深色", "深色"],
    sections: ["Navigation sections", "导航页面", "導覽頁面"],
    navObserve: ["Observe", "观测与记忆", "觀測與記憶"],
    navTrace: ["Trace", "证据与追踪", "證據與追蹤"],
    navConfigure: ["Configure", "配置管理", "設定管理"],
    skipToContent: ["Skip to content", "跳转至主要内容", "跳至主要內容"],
    lockedTitle: [
        "Open Lune Memory from your terminal",
        "从终端打开 Lune Memory",
        "從終端機開啟 Lune Memory",
    ],
    lockedDescription: [
        "This page needs an access token from the local lune-memory daemon. Run the command below to start the daemon if needed and open the web view with a fresh token.",
        "此页面需要本地 lune-memory 守护进程的访问令牌。运行下面的命令即可在需要时启动守护进程，并使用新的令牌打开 Web 视图。",
        "此頁面需要本機 lune-memory 常駐程式的存取權杖。執行下列指令即可在需要時啟動常駐程式，並使用新的權杖開啟 Web 檢視。",
    ],
    lockedHint: [
        "The page keeps the token in this browser tab for the duration of the session. `lune-memory settings` opens this console as well.",
        "此页面仅在当前浏览器标签页的会话期间保留令牌。运行 `lune-memory settings` 同样可打开此控制台。",
        "此頁面僅在目前瀏覽器分頁的工作階段期間保留權杖。執行 `lune-memory settings` 同樣可開啟此控制台。",
    ],
    preferencesReadError: [
        "Could not load browser preferences. {error}",
        "无法读取浏览器偏好设置。{error}",
        "無法讀取瀏覽器偏好設定。{error}",
    ],
    preferencesWriteError: [
        "Could not save browser preferences. {error}",
        "无法保存浏览器偏好设置。{error}",
        "無法儲存瀏覽器偏好設定。{error}",
    ],
    overview: ["Overview", "概览", "概覽"],
    overviewLede: [
        "The state of the memory index, the last Dreaming pass and live activity.",
        "查看记忆索引状态、最近一次记忆整理和实时活动。",
        "查看記憶索引狀態、最近一次記憶整理與即時活動。",
    ],
    memory: ["Memory", "记忆浏览", "記憶瀏覽"],
    memoryLede: [
        "Browse the L1 startup preview, L2 wiki and index pages, and L3 memory items with bidirectional links, evidence and revision history.",
        "浏览 L1 启动预览、L2 Wiki 与项目总览页，以及 L3 记忆条目，查看双向链接、证据溯源与变更历史。",
        "瀏覽 L1 啟動預覽、L2 Wiki 與專案總覽頁，以及 L3 記憶項目，查看雙向連結、證據溯源與變更歷史。",
    ],
    graph: ["Graph", "关系图谱", "關係圖譜"],
    graphLede: [
        "Explore wiki links, coverage relationships, global preference exceptions and session provenance.",
        "交互式探索 Wiki 链接、覆盖关系、全局偏好例外与会话证据脉络。",
        "互動式探索 Wiki 連結、覆蓋關係、全域偏好例外與工作階段證據脈絡。",
    ],
    state: ["State", "状态诊断", "狀態診斷"],
    stateLede: [
        "Inspect Dreaming eligibility queues, Git branches, shared instruction file drift, global promotions and view generations.",
        "诊断记忆整理资格队列、Git 分支状态、共享指令文件漂移、全局偏好晋升与视图代际健康。",
        "診斷記憶整理資格佇列、Git 分支狀態、共享指令檔案漂移、全域偏好晉升與檢視代際健康。",
    ],
    search: ["L4 Search", "L4 检索", "L4 檢索"],
    searchLede: [
        "Full-text search across imported session transcripts with filters for project, harness and time.",
        "按项目、工具来源与时间范围对已导入的 L4 会话记录进行全文检索。",
        "依專案、工具來源與時間範圍對已匯入的 L4 工作階段紀錄進行全文檢索。",
    ],
    sources: ["Sources", "导入来源", "匯入來源"],
    sourcesLede: [
        "The harnesses whose sessions lune-memory imports, and how often it looks.",
        "选择要导入会话的工具，并设置扫描间隔。",
        "選擇要匯入工作階段的工具，並設定掃描間隔。",
    ],
    dreaming: ["Dreaming", "记忆整理", "記憶整理"],
    dreamingLede: [
        "The model that turns sessions into memory, and the limits of each pass.",
        "选择将会话整理为记忆的模型，并设置每轮整理的上限。",
        "選擇將工作階段整理為記憶的模型，並設定每輪整理的上限。",
    ],
    models: ["Models & keys", "模型与密钥", "模型與金鑰"],
    modelsLede: [
        "Manage API keys and custom OpenAI or Anthropic endpoints. Keys stay in the local credential file.",
        "管理 API 密钥和自定义 OpenAI 或 Anthropic 端点。密钥保存在本地凭据文件中。",
        "管理 API 金鑰和自訂 OpenAI 或 Anthropic 端點。金鑰儲存在本機憑證檔案中。",
    ],
    projects: ["Projects", "项目", "專案"],
    projectsLede: [
        "Projects group sessions from clones and worktrees of the same code.",
        "项目汇集同一仓库的各个克隆和工作树中的会话。",
        "專案彙整同一個儲存庫的各個複本和工作樹中的工作階段。",
    ],
    sessions: ["L4 Sessions", "L4 会话", "L4 工作階段"],
    sessionsLede: [
        "Imported sessions, their Dreaming state and readable L4 event streams.",
        "查看已导入的会话、整理状态以及可读的 L4 事件流。",
        "查看已匯入的工作階段、整理狀態以及可讀的 L4 事件流。",
    ],
    runs: ["Runs", "运行记录", "執行紀錄"],
    runsLede: [
        "Each commit of a Dreaming pass. Inspect item diffs or revert a run.",
        "查看每次整理提交的记录与条目变更差异，并可撤销单次运行。",
        "查看每次整理提交的紀錄與項目變更差異，並可復原單次執行。",
    ],
    logs: ["Logs", "日志", "日誌"],
    logsLede: [
        "Recent daemon logs, updated while this page is open.",
        "页面打开时会实时更新守护进程的近期日志。",
        "頁面開啟時會即時更新常駐程式的近期日誌。",
    ],
    storage: ["Storage", "存储", "儲存"],
    storageLede: [
        "Where memory lives on disk, and how long old data stays.",
        "查看记忆的磁盘位置，并设置历史数据保留时间。",
        "查看記憶的磁碟位置，並設定歷史資料保留時間。",
    ],
    cancel: ["Cancel", "取消", "取消"],
    close: ["Close", "关闭", "關閉"],
    back: ["Back", "返回", "返回"],
    discard: ["Discard", "放弃更改", "捨棄變更"],
    saveChanges: ["Save changes", "保存更改", "儲存變更"],
    savingChanges: ["Saving changes…", "正在保存更改…", "正在儲存變更…"],
    invalidValues: ["Some values are out of range", "部分数值超出范围", "部分數值超出範圍"],
    unsavedChanges: ["You have unsaved changes", "有未保存的更改", "有未儲存的變更"],
    settingsSaved: ["Settings saved", "设置已保存", "設定已儲存"],
    loading: ["Loading…", "正在加载…", "載入中…"],
    loadingProviders: ["Loading providers…", "正在加载服务商…", "正在載入供應商…"],
    connected: ["Connected", "已连接", "已連線"],
    reconnecting: ["Reconnecting", "正在重新连接", "正在重新連線"],
    dreamingActive: ["Dreaming…", "正在整理记忆…", "正在整理記憶…"],
    never: ["Never", "从未", "尚未發生"],
    none: ["None", "无", "無"],
    noneYet: ["None yet", "暂无", "目前沒有"],
    on: ["On", "开启", "開啟"],
    off: ["Off", "关闭", "關閉"],
    all: ["All", "全部", "全部"],
    noProject: ["No project", "未归入项目", "未歸入專案"],
    allProjects: ["All projects", "所有项目", "所有專案"],
    globalScope: ["Global memory", "全局记忆", "全域記憶"],
    projectScope: ["Project", "单项目", "單一專案"],
    allScope: ["All projects & global", "跨项目全景", "跨專案全景"],
    projectFilter: ["Filter by project", "按项目筛选", "依專案篩選"],
    callsCount: ["{n} call{s}", "{n} 次调用", "{n} 次呼叫"],
    tokensCount: ["{n} tokens", "{n} 个 token", "{n} 個 token"],
    errorsCount: ["{n} error{s}", "{n} 个错误", "{n} 個錯誤"],
    eligibleCount: ["{n} eligible session{s}", "{n} 个待整理会话", "{n} 個待整理工作階段"],
    projectsCount: ["{n} project{s}", "{n} 个项目", "{n} 個專案"],
    providersCount: ["{n} provider{s}", "{n} 家服务商", "{n} 家供應商"],
    providersWithoutKeys: [
        "{n} provider{s} without API keys",
        "{n} 家无需 API 密钥的服务商",
        "{n} 家無須 API 金鑰的供應商",
    ],
    modelsCount: ["{n} model{s}", "{n} 个模型", "{n} 個模型"],
    sessionsCount: ["{n} session{s}", "{n} 个会话", "{n} 個工作階段"],
    itemsCount: ["{n} item{s}", "{n} 条记忆", "{n} 則記憶"],
    nodesCount: ["{n} node{s}", "{n} 个节点", "{n} 個節點"],
    edgesCount: ["{n} edge{s}", "{n} 条连边", "{n} 條連線"],
    orphansCount: ["{n} orphan{s}", "{n} 个孤立节点", "{n} 個孤立節點"],
    eventsCount: ["{n} event{s}", "{n} 条事件", "{n} 筆事件"],
    changesCount: ["{n} change{s}", "{n} 项变更", "{n} 項變更"],
    hitsCount: ["{n} hit{s}", "{n} 条命中", "{n} 筆命中"],
    itemKindCount: ["{n} {kind}", "{n} 条{kind}", "{n} 則{kind}"],
    storedKey: ["Stored key", "已保存密钥", "已儲存金鑰"],
    oauthSource: ["Signed in with OAuth", "已通过 OAuth 登录", "已透過 OAuth 登入"],
    otherKeySource: ["From {source}", "来源：{source}", "來源：{source}"],
    secondsDuration: ["{seconds}s", "{seconds} 秒", "{seconds} 秒"],
    minutesDuration: [
        "{minutes}m {seconds}s",
        "{minutes} 分 {seconds} 秒",
        "{minutes} 分 {seconds} 秒",
    ],
    seconds: ["seconds", "秒", "秒"],
    minutes: ["minutes", "分钟", "分鐘"],
    hours: ["hours", "小时", "小時"],
    days: ["days", "天", "天"],
    rangeMin: ["Range: {min} or more", "范围：至少 {min}", "範圍：至少 {min}"],
    rangeBetween: ["Range: {min} to {max}", "范围：{min} 至 {max}", "範圍：{min} 至 {max}"],
    apiStatus: [
        "The daemon answered {status}",
        "守护进程返回了状态码 {status}",
        "常駐程式傳回了狀態碼 {status}",
    ],
    accessTokenInvalid: [
        "The access token is missing or expired",
        "访问令牌缺失或已过期",
        "存取權杖遺失或已過期",
    ],
    actionFailed: [
        "Could not complete the action: {error}",
        "操作失败：{error}",
        "操作失敗：{error}",
    ],
    requiredField: ["This field is required.", "请填写此项。", "請填寫此欄位。"],
    invalidUrl: ["Enter a valid URL.", "请输入有效的 URL。", "請輸入有效的 URL。"],
    invalidProviderId: [
        "Use 1–64 letters, digits, dots, dashes or underscores, starting with a letter or digit.",
        "请以字母或数字开头，使用 1 至 64 个字母、数字、点、连字符或下划线。",
        "請以字母或數字開頭，使用 1 至 64 個字母、數字、句點、連字號或底線。",
    ],
    "status.unknown": ["Unknown", "未知", "未知"],
    "status.ok": ["OK", "成功", "成功"],
    "status.idle": ["Idle", "空闲", "閒置"],
    "status.running": ["Running", "运行中", "執行中"],
    "status.partial": ["Partial", "部分完成", "部分完成"],
    "status.skipped": ["Skipped", "已跳过", "已略過"],
    "status.reverted": ["Reverted", "已撤销", "已復原"],
    "status.busy": ["Busy", "忙碌", "忙碌"],
    "status.no-model": ["No model", "未设置模型", "未設定模型"],
    "status.failed": ["Failed", "失败", "失敗"],
    "thinking.off": ["Off", "关闭", "關閉"],
    "thinking.minimal": ["Minimal", "最低", "最低"],
    "thinking.low": ["Low", "低", "低"],
    "thinking.medium": ["Medium", "中", "中"],
    "thinking.high": ["High", "高", "高"],
    "thinking.xhigh": ["Extra high", "极高", "極高"],
    "thinking.max": ["Max", "最高", "最高"],
    "kind.decision": ["{n} decision{s}", "{n} 条决定", "{n} 則決定"],
    "kind.lesson": ["{n} lesson{s}", "{n} 条经验", "{n} 則經驗"],
    "kind.fact": ["{n} fact{s}", "{n} 条事实", "{n} 則事實"],
    "kind.open_item": ["{n} open item{s}", "{n} 项待办", "{n} 項待辦"],
    "kind.reference": ["{n} reference{s}", "{n} 条参考", "{n} 則參考"],
    "kind.preference": ["{n} preference{s}", "{n} 条偏好", "{n} 則偏好"],
    "kind.working_state": ["{n} working state{s}", "{n} 条工作状态", "{n} 則工作狀態"],
    "kind.wiki": ["{n} wiki page{s}", "{n} 页 Wiki", "{n} 頁 Wiki"],
    "kind.index": ["{n} index record{s}", "{n} 条索引", "{n} 則索引"],
    "kind.note": ["{n} note{s}", "{n} 条笔记", "{n} 則筆記"],
    "kindLabel.index": ["Project Index", "项目总览", "專案總覽"],
    "kindLabel.wiki": ["Wiki", "Wiki", "Wiki"],
    "kindLabel.working_state": ["Working State", "工作状态", "工作狀態"],
    "kindLabel.preference": ["Preference", "偏好", "偏好"],
    "kindLabel.decision": ["Decision", "决定", "決定"],
    "kindLabel.lesson": ["Lesson", "经验教训", "經驗教訓"],
    "kindLabel.fact": ["Fact", "事实", "事實"],
    "kindLabel.open_item": ["Open Item", "待办事项", "待辦事項"],
    "kindLabel.reference": ["Reference", "参考", "參考"],
    "kindLabel.note": ["Note", "笔记", "筆記"],
    "itemStatus.active": ["Active", "活跃", "活躍"],
    "itemStatus.provisional": ["Provisional", "待审核", "待審核"],
    "itemStatus.source-missing": ["Source missing", "来源缺失", "來源缺失"],
    "itemStatus.retired": ["Retired", "已退役", "已退役"],
    "trust.user": ["User", "用户明示", "使用者明示"],
    "trust.tool": ["Tool", "工具验证", "工具驗證"],
    "trust.inference": ["Inference", "推断", "推斷"],
    "origin.dreaming": ["Dreaming", "Dreaming 提炼", "Dreaming 提煉"],
    "origin.agent_note": ["Agent note", "Agent 笔记", "Agent 筆記"],
    "queueState.processed": ["Processed", "已处理", "已處理"],
    "queueState.eligible": ["Eligible", "待整理就绪", "待整理就緒"],
    "queueState.waiting_idle": ["Waiting idle", "静默等待中", "靜默等待中"],
    "queueState.review_needed": ["Review needed", "待证据复核", "待證據覆核"],
    "queueState.partial_progress": ["Partial progress", "分段处理中", "分段處理中"],
    "queueState.trivial": ["Trivial", "无新增证据", "無新增證據"],
    "queueState.stopped": ["Stopped", "达重试上限", "達重試上限"],
    "queueState.import_error": ["Import error", "导入错误", "匯入錯誤"],
    "evidenceStatus.live": ["Live", "有效", "有效"],
    "evidenceStatus.missing": ["Missing", "已丢失", "已遺失"],
    "evidenceStatus.inactive_branch": ["Abandoned branch", "非活跃分支", "非活躍分支"],
    "evidenceStatus.memory_derived": ["Memory-derived", "记忆派生", "記憶衍生"],
    "evidenceStatus.instruction_derived": ["Instruction file", "指令文件", "指令檔案"],
    "edgeType.wikilink": ["Wiki link [[...]]", "Wiki 内链 [[...]]", "Wiki 內鏈 [[...]]"],
    "edgeType.wiki_covers": ["Wiki covers", "主题覆盖 (links)", "主題覆蓋 (links)"],
    "edgeType.exception_to": ["Global exception", "全局偏好例外", "全域偏好例外"],
    "edgeType.item_ref": ["Item reference", "条目引用", "項目參照"],
    "edgeType.index_lists": ["Index hub", "项目总览归属", "專案總覽歸屬"],
    "edgeType.evidence": ["Session evidence", "会话证据", "工作階段證據"],
    "edgeType.co_session": ["Shared session", "同源会话关联", "同源工作階段關聯"],
    "branchStatus.open": ["Open", "活跃", "活躍"],
    "branchStatus.merged": ["Merged", "已合并", "已合併"],
    "branchStatus.deleted": ["Deleted", "已删除", "已刪除"],
    "instrStatus.in_sync": ["In sync", "已同步", "已同步"],
    "instrStatus.changed": ["Changed", "已变更", "已變更"],
    "instrStatus.unchecked": ["Unchecked", "未检查", "未檢查"],
    "changeType.created": ["Created", "新建", "新建"],
    "changeType.updated": ["Updated", "更新", "更新"],
    "changeType.retired": ["Retired", "退役", "退役"],
    "changeType.restored": ["Restored", "恢复", "復原"],
    "changeType.deleted": ["Deleted", "删除", "刪除"],
    "role.user": ["User", "用户", "使用者"],
    "role.assistant": ["Assistant", "助手", "助手"],
    "role.tool_call": ["Tool call", "工具调用", "工具呼叫"],
    "role.tool_result": ["Tool result", "工具输出", "工具輸出"],
    "role.summary": ["Summary", "摘要", "摘要"],
    "role.notice": ["Notice", "通知", "通知"],
    "run.project": ["Project", "项目整理", "專案整理"],
    "run.global": ["Global", "全局整理", "全域整理"],
    "run.branches": ["Branches", "分支整理", "分支整理"],
    "run.note": ["Note", "笔记", "筆記"],
    "run.forget": ["Forget", "删除会话", "刪除工作階段"],
    "run.revert": ["Revert", "撤销", "復原"],
    "run.synthesis": ["L2 Synthesis", "L2 综合整理", "L2 綜合整理"],
    "synthesisTrigger.backfill": ["Backfill", "首次补建", "首次補建"],
    "synthesisTrigger.missing_index": ["Missing index", "缺少项目总览", "缺少專案總覽"],
    "synthesisTrigger.delta": ["New changes", "新增变更", "新增變更"],
    "synthesisTrigger.dirty": ["Stale pages", "页面过期", "頁面過期"],
    "synthesisTrigger.instructions": [
        "Instruction files changed",
        "指令文件已变更",
        "指令檔案已變更",
    ],
    "synthesisTrigger.manual": ["Manual", "手动", "手動"],
    "trigger.manual": ["Manual", "手动", "手動"],
    "trigger.scan": ["Scheduled scan", "定时扫描", "排程掃描"],
    "trigger.note_write": ["Note creation", "创建笔记", "建立筆記"],
    "trigger.note_update": ["Note update", "更新笔记", "更新筆記"],
    "trigger.note_retract": ["Note retraction", "撤回笔记", "撤回筆記"],
    "trigger.backfill": ["Synthesis backfill", "首次补建", "首次補建"],
    "trigger.missing_index": ["Missing index", "缺少项目总览", "缺少專案總覽"],
    "trigger.delta": ["New changes", "新增变更", "新增變更"],
    "trigger.dirty": ["Stale pages", "页面过期", "頁面過期"],
    "trigger.instructions": ["Instruction files changed", "指令文件已变更", "指令檔案已變更"],
    "locator.git_common_dir": ["Git repository", "Git 仓库", "Git 儲存庫"],
    "locator.remote": ["Remote", "远程仓库", "遠端儲存庫"],
    "locator.path": ["Path", "路径", "路徑"],
    importNow: ["Import now", "立即导入", "立即匯入"],
    importDone: [
        "Import complete. {imported} imported, {unchanged} unchanged, {skipped} skipped.",
        "导入完成。已导入 {imported} 个，未变更 {unchanged} 个，跳过 {skipped} 个。",
        "匯入完成。已匯入 {imported} 個，未變更 {unchanged} 個，略過 {skipped} 個。",
    ],
    importWithErrors: [
        "{errors} files failed. {imported} imported, {unchanged} unchanged, {skipped} skipped. See Logs for file names and reasons.",
        "{errors} 个文件导入失败。已导入 {imported} 个，未变更 {unchanged} 个，跳过 {skipped} 个。文件名和原因见日志。",
        "{errors} 個檔案匯入失敗。已匯入 {imported} 個，未變更 {unchanged} 個，略過 {skipped} 個。檔名和原因見日誌。",
    ],
    dreamNow: ["Dream now", "立即整理", "立即整理"],
    dreamProject: ["Dream project", "整理此项目", "整理此專案"],
    dreamSession: ["Dream", "整理", "整理"],
    dreamStarted: ["Dreaming pass started", "记忆整理已开始", "記憶整理已開始"],
    synthesizeNow: ["Synthesize L2 now", "立即生成 L2", "立即產生 L2"],
    synthesisStarted: ["L2 synthesis started", "L2 综合整理已开始", "L2 綜合整理已開始"],
    regenerateViews: ["Regenerate views", "重新生成视图", "重新產生檢視"],
    viewsRegenerated: [
        "Views regenerated ({generation})",
        "视图已重新生成（{generation}）",
        "檢視已重新產生（{generation}）",
    ],
    viewsOutOfDate: [
        "Markdown views are out of date: {error}",
        "Markdown 视图尚未同步：{error}",
        "Markdown 檢視尚未同步：{error}",
    ],
    waitForDreaming: ["{n} waiting for Dreaming", "{n} 个待整理", "{n} 個待整理"],
    memoryItems: ["Memory items", "记忆条目", "記憶項目"],
    events: ["Events", "事件", "事件"],
    currentGeneration: ["Current generation", "当前视图版本", "目前檢視版本"],
    noModelNotice: [
        "Choose a model to run Dreaming.",
        "设置模型后即可开始记忆整理。",
        "設定模型後即可開始記憶整理。",
    ],
    chooseModel: ["Choose a model", "选择模型", "選擇模型"],
    model: ["Model", "模型", "模型"],
    thinking: ["Thinking", "推理级别", "推理等級"],
    schedule: ["Schedule", "调度", "排程"],
    manualPassesOnly: ["Manual passes only", "仅手动运行", "僅手動執行"],
    lastPass: ["Last pass", "最近一轮", "最近一輪"],
    lastPassWork: ["Last pass work", "最近一轮处理量", "最近一輪處理量"],
    edit: ["Edit", "编辑", "編輯"],
    memoryHome: ["Memory home", "记忆目录", "記憶目錄"],
    views: ["Views", "视图", "檢視"],
    lastRun: ["Last run", "最近一次运行", "最近一次執行"],
    activity: ["Activity", "近期活动", "近期活動"],
    activityLive: ["Live from the daemon", "守护进程实时活动", "常駐程式即時活動"],
    noActivity: [
        "Nothing yet. Events appear here as they happen.",
        "暂无活动。新事件会实时显示在这里。",
        "目前沒有活動。新事件會即時顯示於此。",
    ],
    noItems: ["No items yet", "暂无记忆条目", "目前沒有記憶項目"],
    staleBannerText: [
        "Memory updated while you were viewing.",
        "浏览期间记忆已有更新。",
        "瀏覽期間記憶已有更新。",
    ],
    refreshView: ["Refresh view", "刷新视图", "重新整理檢視"],
    openMemory: ["Memory", "记忆", "記憶"],
    openGraph: ["Graph", "图谱", "圖譜"],
    openInGraph: ["Open in graph", "在图谱中查看", "在圖譜中查看"],
    openInMemory: ["Open in reader", "在阅读器中打开", "在閱讀器中開啟"],
    readOnlyHint: [
        "Read-only view from SQLite",
        "来自 SQLite 的只读视图",
        "來自 SQLite 的唯讀檢視",
    ],
    generalFlag: ["General candidate", "跨项目候选", "跨專案候選"],
    tabL1: ["L1 Startup", "L1 启动预览", "L1 啟動預覽"],
    tabWiki: ["L2 Wiki & Index", "L2 Wiki 与总览", "L2 Wiki 與總覽"],
    tabItems: ["L3 Items", "L3 记忆条目", "L3 記憶項目"],
    tabWikiCount: ["L2 Wiki & Index ({n})", "L2 Wiki 与总览（{n}）", "L2 Wiki 與總覽（{n}）"],
    tabL3Count: ["L3 Items ({n})", "L3 记忆条目（{n}）", "L3 記憶項目（{n}）"],
    tabL3Global: ["L3 Global Items", "L3 全局条目", "L3 全域項目"],
    layerL2Hint: [
        "L2: a synthesized Project Index or Topic Wiki page",
        "L2：综合生成的项目总览或主题 Wiki 页",
        "L2：綜合生成的專案總覽或主題 Wiki 頁",
    ],
    layerL3Hint: [
        "L3: a single memory item written from session evidence",
        "L3：根据会话证据写入的单条记忆",
        "L3：根據工作階段證據寫入的單則記憶",
    ],
    includeL2Pages: ["Include L2 pages", "包含 L2 页面", "包含 L2 頁面"],
    includeL2PagesHint: [
        "Also list Project Index and Topic Wiki pages in this list",
        "在此列表中同时列出项目总览与主题 Wiki 页",
        "在此清單中同時列出專案總覽與主題 Wiki 頁",
    ],
    l2EmptyTitle: [
        "No synthesized Project Index or Topic Wiki pages yet",
        "尚未生成项目总览或主题 Wiki 页",
        "尚未生成專案總覽或主題 Wiki 頁",
    ],
    l2EmptyBody: [
        "This project has {items} L3 items from {sessions} sessions, but Dreaming has not written L2 pages for it yet. The overview below is built from the stored items.",
        "该项目已有来自 {sessions} 个会话的 {items} 条 L3 记忆，但记忆整理尚未为其写入 L2 页面。下方概览由已存储的条目生成。",
        "此專案已有來自 {sessions} 個工作階段的 {items} 則 L3 記憶，但記憶整理尚未為其寫入 L2 頁面。下方概覽由已儲存的項目產生。",
    ],
    l2EmptyNoItems: [
        "This project has no memory items yet. Dreaming writes L3 items first, then L2 pages from them.",
        "该项目还没有记忆条目。记忆整理会先写入 L3 条目，再据此生成 L2 页面。",
        "此專案還沒有記憶項目。記憶整理會先寫入 L3 項目，再據此產生 L2 頁面。",
    ],
    l2EmptyBrowse: ["Browse {n} L3 items", "浏览 {n} 条 L3 记忆", "瀏覽 {n} 則 L3 記憶"],
    l2EmptyNone: ["Nothing to show yet.", "暂无内容。", "暫無內容。"],
    l2EmptyNoBranches: ["No open branches.", "没有未关闭的分支。", "沒有未關閉的分支。"],
    l2EmptyProcessed: ["Sessions processed", "已处理会话", "已處理工作階段"],
    l2EmptyDeferred: ["Deferred", "已推迟", "已延後"],
    l2EmptyKinds: ["L3 items by kind", "按类型分布的 L3 条目", "依類型分佈的 L3 項目"],
    l2EmptyWorkingState: ["Working state", "工作状态", "工作狀態"],
    l2EmptyHubs: ["Most linked items", "关联最多的条目", "關聯最多的項目"],
    l2EmptyRecent: ["Recently updated", "最近更新", "最近更新"],
    l2EmptyBranches: ["Open branches", "未关闭的分支", "未關閉的分支"],
    searchItems: [
        "Filter title, body or branch…",
        "搜索标题、正文或分支…",
        "搜尋標題、正文或分支…",
    ],
    sortUpdated: ["Recently updated", "最近更新", "最近更新"],
    sortCreated: ["Recently created", "最近创建", "最近建立"],
    sortTitle: ["Title A–Z", "按标题排序", "依標題排序"],
    sortLinks: ["Most linked", "按关联数排序", "依關聯數排序"],
    includeRetired: ["Show retired", "显示已退役", "顯示已退役"],
    selectItemPrompt: [
        "Select a wiki page or memory item on the left to inspect its content, links, evidence and revision history.",
        "在左侧选择一篇 Wiki 或记忆条目，即可查看渲染正文、双向链接、L4 证据溯源与变更历史。",
        "在左側選擇一篇 Wiki 或記憶項目，即可查看渲染正文、雙向連結、L4 證據溯源與變更歷史。",
    ],
    provisionalNotice: [
        "Agent note awaiting Dreaming review. Treat as an unverified claim.",
        "此条目为 Agent 写入的待审核笔记，尚未经过 Dreaming 证据复核。",
        "此項目為 Agent 寫入的待審核筆記，尚未經過 Dreaming 證據覆核。",
    ],
    sourceMissingNotice: [
        "Supporting source events are missing. Verify before relying on this item.",
        "该条目引用的原始事件已缺失，依赖前请先核实。",
        "該項目引用的原始事件已缺失，依賴前請先核實。",
    ],
    retiredNotice: [
        "Retired item. Excluded from Markdown views and L1 injection, preserved in SQLite history.",
        "已退役条目。已从 Markdown 视图和 L1 注入中移除，仅保留在 SQLite 历史中。",
        "已退役項目。已從 Markdown 檢視與 L1 注入中移除，僅保留在 SQLite 歷史中。",
    ],
    outgoingLinks: ["Outgoing links", "出链与覆盖", "出鏈與覆蓋"],
    backlinks: ["Backlinks", "反向链接", "反向連結"],
    evidenceSources: ["Evidence (L4)", "L4 证据来源", "L4 證據來源"],
    revisionHistory: ["History", "变更历史", "變更歷史"],
    noLinks: ["No linked items.", "暂无关联条目。", "目前沒有關聯項目。"],
    noBacklinks: [
        "No items link here yet.",
        "暂无其他条目引用此页。",
        "目前沒有其他項目引用此頁。",
    ],
    noEvidence: [
        "No session events cited.",
        "暂无引用的会话事件。",
        "目前沒有引用的工作階段事件。",
    ],
    l2TransitiveEvidence: [
        "Grounded transitively through the linked L3 items above.",
        "通过上方关联的 L3 条目传递溯源至 L4 证据。",
        "透過上方關聯的 L3 項目傳遞溯源至 L4 證據。",
    ],
    noHistory: ["No revision history recorded.", "暂无变更历史记录。", "目前沒有變更歷史紀錄。"],
    unresolvedLink: ["Unresolved link", "未解析链接", "未解析連結"],
    inspectInSession: ["Inspect event", "查看会话原文", "查看工作階段原文"],
    inspectRun: ["View run", "查看运行", "查看執行"],
    localGraph: ["Local graph", "局部图谱", "局部圖譜"],
    hops1: ["1 hop", "1 跳", "1 跳"],
    hops2: ["2 hops", "2 跳", "2 跳"],
    l1Branch: ["Branch context", "分支上下文", "分支上下文"],
    l1ProjectWide: ["Project-wide (no branch)", "项目全局（无特定分支）", "專案全域（無特定分支）"],
    l1BudgetLines: ["Lines", "行数", "行數"],
    l1BudgetBytes: ["Bytes", "字节", "位元組"],
    l1BudgetEntries: ["Preview entries", "预览条目数", "預覽項目數"],
    l1OverBudget: [
        "All eligible entries exceed the startup budget; overflow links to the full view file.",
        "全部合格条目超出启动预算，溢出部分将通过链接指向完整视图文件。",
        "全部合格項目超出啟動預算，溢出部分將透過連結指向完整檢視檔案。",
    ],
    l1RawText: ["Raw injected text", "原始注入文本", "原始注入文字"],
    l1Structured: ["Structured entries", "结构化条目", "結構化項目"],
    l1Included: ["Injected", "已注入", "已注入"],
    l1Overflow: ["Overflow only", "仅完整视图", "僅完整檢視"],
    l1ExceptionOf: ["Exception to: {titles}", "覆写全局偏好：{titles}", "覆寫全域偏好：{titles}"],
    l1Empty: [
        "No active L1 entries for this context.",
        "当前上下文没有活跃的 L1 条目。",
        "目前上下文沒有活躍的 L1 項目。",
    ],
    graphControls: ["Graph controls", "图谱控制", "圖譜控制"],
    graphPresetAll: ["All active", "活跃与待审", "活躍與待審"],
    graphPresetWiki: ["Wiki & Index", "仅 Wiki 与总览", "僅 Wiki 與總覽"],
    graphPresetEvidence: ["+ Sessions", "+ 会话证据", "+ 工作階段證據"],
    graphPresetAudit: ["+ Retired & Ghosts", "+ 退役与断链", "+ 退役與斷鏈"],
    graphFilters: ["Filters", "筛选器", "篩選器"],
    graphSearch: ["Search nodes…", "搜索节点…", "搜尋節點…"],
    graphKinds: ["Item kinds", "条目类型", "項目類型"],
    graphStatuses: ["Visibility", "可见性", "可見性"],
    graphShowProvisional: ["Provisional notes", "待审核笔记", "待審核筆記"],
    graphShowMissing: ["Source-missing", "来源缺失", "來源缺失"],
    graphShowRetired: ["Retired items", "已退役条目", "已退役項目"],
    graphShowOrphans: ["Orphan nodes", "孤立节点", "孤立節點"],
    graphShowGhosts: ["Unresolved links (ghosts)", "悬空断链（幽灵节点）", "懸空斷鏈（幽靈節點）"],
    graphShowSessions: ["L4 Session nodes", "L4 会话节点", "L4 工作階段節點"],
    graphEdgeLayers: ["Edge layers", "关系图层", "關係圖層"],
    graphDisplay: ["Display", "显示设置", "顯示設定"],
    graphArrows: ["Show arrows", "显示方向箭头", "顯示方向箭頭"],
    graphColorBy: ["Color by", "着色维度", "著色維度"],
    graphColorKind: ["Kind", "按类型", "依類型"],
    graphColorStatus: ["Status", "按状态", "依狀態"],
    graphSizeBy: ["Node size", "节点大小", "節點大小"],
    graphSizeDegree: ["Link degree", "按连接度", "依連線度"],
    graphSizeEvidence: ["Evidence count", "按证据数", "依證據數"],
    graphSizeUniform: ["Uniform", "统一大小", "統一大小"],
    graphLabelThreshold: ["Label fade", "标签显隐阈值", "標籤顯隱門檻"],
    graphForces: ["Forces (d3-force)", "力场参数（d3-force）", "力場參數（d3-force）"],
    graphRepel: ["Repel force", "节点斥力", "節點斥力"],
    graphLinkDistance: ["Link distance", "理想边长", "理想邊長"],
    graphCenterForce: ["Center force", "向心引力", "向心引力"],
    graphFit: ["Fit", "适应画布", "適應畫布"],
    graphReset: ["Re-layout", "重新布局", "重新佈局"],
    graphFreeze: ["Freeze", "冻结物理", "凍結物理"],
    graphResume: ["Resume", "恢复物理", "恢復物理"],
    graphTruncated: [
        "Graph capped at {shown} of {total} nodes. Narrow filters or choose a single project.",
        "图谱已截断显示 {total} 个节点中的 {shown} 个，请收窄筛选或切换单项目视角。",
        "圖譜已截斷顯示 {total} 個節點中的 {shown} 個，請收窄篩選或切換單一專案視角。",
    ],
    graphNoWikiLinks: [
        "This project has no wiki links or wiki coverage yet, so most items have no edges. Show shared-session edges to connect items that came from the same sessions.",
        "该项目还没有 Wiki 链接或 Wiki 覆盖关系，因此多数条目没有连边。可显示同源会话关联，把来自相同会话的条目连接起来。",
        "此專案還沒有 Wiki 連結或 Wiki 覆蓋關係，因此多數項目沒有連線。可顯示同源工作階段關聯，把來自相同工作階段的項目連接起來。",
    ],
    graphShowCoSession: ["Show shared-session edges", "显示同源会话关联", "顯示同源工作階段關聯"],
    graphEmpty: [
        "No nodes match the current filters.",
        "当前筛选条件下没有可显示的节点。",
        "目前篩選條件下沒有可顯示的節點。",
    ],
    graphGhostHint: [
        "Referenced by [[wikilink]] but no active item matches this title.",
        "被正文 [[wikilink]] 引用，但尚未匹配到活跃条目。",
        "被正文 [[wikilink]] 引用，但尚未比對到活躍項目。",
    ],
    graphSessionHint: [
        "L4 session node connected to items citing its events.",
        "L4 会话节点，连接到引用其事件的记忆条目。",
        "L4 工作階段節點，連接到引用其事件的記憶項目。",
    ],
    stateRefreshLive: ["Refresh live check", "刷新实时检查", "重新整理即時檢查"],
    stateItemsMatrix: ["Memory items breakdown", "记忆条目分布", "記憶項目分佈"],
    stateLayerL2: ["L2 — Wiki & Index", "L2 — Wiki 与总览", "L2 — Wiki 與總覽"],
    stateLayerL3: ["L3 — Notes & Items", "L3 — 记忆条目", "L3 — 記憶項目"],
    statePipeline: ["Dreaming eligibility queue", "记忆整理资格队列", "記憶整理資格佇列"],
    stateBranches: ["Git branches", "Git 分支状态", "Git 分支狀態"],
    stateInstructions: ["Shared instruction files", "共享指令文件", "共享指令檔案"],
    stateGlobalPass: ["Global preference promotion", "全局偏好晋升", "全域偏好晉升"],
    stateProjection: ["Markdown projection", "Markdown 视图投影", "Markdown 檢視投影"],
    stateSynthesis: [
        "L2 Synthesis & Organizer coverage",
        "L2 综合整理与整理窗口覆盖",
        "L2 綜合整理與整理視窗覆蓋",
    ],
    stateSynthesisEmpty: ["No synthesis data yet.", "暂无综合整理数据。", "暫無綜合整理資料。"],
    synthesisDue: ["Due: {trigger}", "待执行：{trigger}", "待執行：{trigger}"],
    synthesisUpToDate: ["Up to date", "已是最新", "已是最新"],
    synthesisLastRun: ["Last synthesis", "上次综合整理", "上次綜合整理"],
    synthesisNext: ["Next", "下一次", "下一次"],
    synthesisIndex: ["Project Index", "项目总览", "專案總覽"],
    synthesisIndexPresent: ["Present", "已有", "已有"],
    synthesisIndexMissing: ["Missing", "缺失", "缺少"],
    synthesisWikiPages: ["Wiki pages", "Wiki 页", "Wiki 頁"],
    synthesisCoverage: ["L2 coverage", "L2 覆盖", "L2 覆蓋"],
    synthesisCoverageValue: [
        "{covered} of {total} durable items",
        "{total} 条长期记忆中的 {covered} 条",
        "{total} 則長期記憶中的 {covered} 則",
    ],
    synthesisChanged: [
        "Changes since last synthesis",
        "自上次综合整理以来的变更",
        "自上次綜合整理以來的變更",
    ],
    synthesisDirtyPages: ["Stale pages", "过期页面", "過期頁面"],
    synthesisCooldown: ["Automatic runs wait until", "自动运行等待至", "自動執行等待至"],
    synthesisCoolingDown: ["Waiting", "等待中", "等待中"],
    organizerWindow: ["Organizer window", "整理窗口", "整理視窗"],
    organizerWindowItems: [
        "{shown} of {total} items",
        "{total} 条中的 {shown} 条",
        "{total} 則中的 {shown} 則",
    ],
    organizerWindowDurable: ["Durable items in window", "窗口中的长期记忆", "視窗中的長期記憶"],
    organizerWindowTruncated: ["Truncated", "已截断", "已截斷"],
    "synthesisHint.backfill": [
        "This project has many durable items but no wiki pages. The next Dreaming pass builds the first Project Index and Topic Wiki pages.",
        "该项目已有大量长期记忆，但还没有 Wiki 页。下一次记忆整理会首次生成项目总览与主题 Wiki 页。",
        "此專案已有大量長期記憶，但還沒有 Wiki 頁。下一次記憶整理會首次產生專案總覽與主題 Wiki 頁。",
    ],
    "synthesisHint.missing_index": [
        "This project has no Project Index. The next Dreaming pass writes one.",
        "该项目没有项目总览。下一次记忆整理会写入一份。",
        "此專案沒有專案總覽。下一次記憶整理會寫入一份。",
    ],
    "synthesisHint.delta": [
        "Many items changed since the last synthesis. The next Dreaming pass updates the L2 pages.",
        "自上次综合整理以来有大量条目变更。下一次记忆整理会更新 L2 页面。",
        "自上次綜合整理以來有大量項目變更。下一次記憶整理會更新 L2 頁面。",
    ],
    "synthesisHint.dirty": [
        "Items that L2 pages cite have changed. The next Dreaming pass rewrites the stale pages.",
        "L2 页面引用的条目已变更。下一次记忆整理会重写过期页面。",
        "L2 頁面引用的項目已變更。下一次記憶整理會重寫過期頁面。",
    ],
    "synthesisHint.instructions": [
        "The project instruction files changed. The next Dreaming pass checks the L2 pages against them.",
        "项目指令文件已变更。下一次记忆整理会据此检查 L2 页面。",
        "專案指令檔案已變更。下一次記憶整理會據此檢查 L2 頁面。",
    ],
    "synthesisHint.cooldown": [
        "Automatic synthesis is waiting for its cooldown to end. Use Synthesize L2 now to run a synthesis immediately.",
        "自动综合整理正在等待冷却结束。可用“立即生成 L2”立即手动执行一次。",
        "自動綜合整理正在等待冷卻結束。可用「立即產生 L2」立即手動執行一次。",
    ],
    "synthesisHint.none": [
        "No trigger is due. Use Synthesize L2 now to run a synthesis for this project anyway.",
        "当前没有待触发的条件。可用“立即生成 L2”为该项目手动执行一次综合整理。",
        "目前沒有待觸發的條件。可用「立即產生 L2」為此專案手動執行一次綜合整理。",
    ],
    stateForgotten: [
        "Forgotten source files ({n})",
        "已遗忘的源文件（{n}）",
        "已遺忘的來源檔案（{n}）",
    ],
    stateQueueEmpty: [
        "All imported sessions are up to date with Dreaming.",
        "所有已导入会话均已完成记忆整理。",
        "所有已匯入工作階段均已完成記憶整理。",
    ],
    stateBranchesEmpty: [
        "No tracked Git branches yet.",
        "暂无追踪中的 Git 分支。",
        "目前沒有追蹤中的 Git 分支。",
    ],
    stateSelectProjectForInstructions: [
        "Select a specific project above to inspect its shared instruction files against disk.",
        "请在上方选择一个具体项目，以实时比对磁盘上的共享指令文件。",
        "請在上方選擇一個具體專案，以即時比對磁碟上的共享指令檔案。",
    ],
    stateNoSharedInstructions: [
        "No instruction file is shared across every harness and checkout of this project.",
        "该项目目前没有在所有 Harness 与工作树间共同加载的指令文件。",
        "該專案目前沒有在所有 Harness 與工作樹間共同載入的指令檔案。",
    ],
    branchCheckedOut: ["Checked out (L1)", "当前检出（注入 L1）", "目前檢出（注入 L1）"],
    branchPendingClosure: ["Pending closure", "待下轮清理", "待下輪清理"],
    eligibleAtLabel: ["Ready {time}", "预计就绪 {time}", "預計就緒 {time}"],
    changedLinesCount: ["{n} changed line{s}", "{n} 行变更", "{n} 行變更"],
    activeGlobals: ["Active global preferences", "活跃全局偏好", "活躍全域偏好"],
    generalCandidates: ["General project candidates", "跨项目候选偏好", "跨專案候選偏好"],
    globalExceptions: ["Project exceptions", "项目例外覆写", "專案例外覆寫"],
    globalPendingWork: ["Pending global pass", "全局整理待运行", "全域整理待執行"],
    globalFailedStreak: ["Consecutive failures", "连续失败次数", "連續失敗次數"],
    generationsKept: ["Stored generations", "保留代际", "保留代際"],
    sessionEventsTitle: ["Session transcript", "会话事件流", "工作階段事件流"],
    inspectEvents: ["Events", "事件流", "事件流"],
    showBackgroundEvents: [
        "Show background events",
        "显示背景事件（记忆/指令）",
        "顯示背景事件（記憶/指令）",
    ],
    eventProcessed: ["Processed", "已处理", "已處理"],
    initialArchiveOnly: ["Archived on first import", "首次导入仅归档", "首次匯入僅封存"],
    eventPending: ["Pending", "待整理", "待整理"],
    eventPartial: ["Partial ({chars} chars)", "已分析 {chars} 字符", "已分析 {chars} 字元"],
    eventFlagUntrusted: ["Untrusted", "外部文本", "外部文字"],
    eventFlagMemory: ["Memory-derived", "记忆派生", "記憶衍生"],
    eventFlagInstruction: ["Instruction file", "指令文件", "指令檔案"],
    eventFlagUserAnswer: ["User answer", "用户回答", "使用者回答"],
    eventFlagAbandoned: ["Abandoned branch", "已放弃分支", "已放棄分支"],
    citedByItems: ["Cited by", "支撑条目", "支撐項目"],
    expandText: [
        "Show full text ({chars} chars)",
        "展开全文（{chars} 字符）",
        "展開全文（{chars} 字元）",
    ],
    collapseText: ["Collapse", "收起", "收合"],
    prevPage: ["Previous", "上一页", "上一頁"],
    nextPage: ["Next", "下一页", "下一頁"],
    pageIndicator: [
        "Showing {from}–{to} of {total}",
        "显示第 {from}–{to} 条，共 {total} 条",
        "顯示第 {from}–{to} 筆，共 {total} 筆",
    ],
    runChanges: ["Changes", "变更明细", "變更明細"],
    runChangesTitle: ["Run #{id} changes", "运行 #{id} 的记忆变更", "執行 #{id} 的記憶變更"],
    noRunChanges: [
        "This run recorded no item mutations.",
        "本次运行未记录任何条目变更。",
        "本次執行未紀錄任何項目變更。",
    ],
    searchPlaceholder: [
        'Search transcripts (use "quotes" for exact phrases)…',
        '检索会话记录（使用 "引号" 精确匹配短语）…',
        '檢索工作階段紀錄（使用 "引號" 精確比對片語）…',
    ],
    searchButton: ["Search", "检索", "檢索"],
    searchAllHarnesses: ["All harnesses", "全部工具", "全部工具"],
    searchSince: ["Since", "起始时间", "起始時間"],
    searchUntil: ["Until", "截止时间", "截止時間"],
    searchContext: ["Context events", "上下文事件数", "上下文事件數"],
    searchPromptEmpty: [
        "Enter keywords to search imported L4 session transcripts.",
        "输入关键词以全文检索已导入的 L4 会话记录。",
        "輸入關鍵字以全文檢索已匯入的 L4 工作階段紀錄。",
    ],
    searchNoHits: [
        "No matching events found.",
        "未找到匹配的会话事件。",
        "找不到相符的工作階段事件。",
    ],
    searchLimited: [
        "Showing top {n} matches; narrow your query or time window for more.",
        "仅显示前 {n} 条匹配结果，可细化关键词或时间范围。",
        "僅顯示前 {n} 筆相符結果，可細化關鍵字或時間範圍。",
    ],
    diffMetadata: ["Metadata changes", "元信息变化", "中繼資料變化"],
    diffBody: ["Body diff", "正文差异", "正文差異"],
    diffNoBodyChange: ["Body unchanged.", "正文无变化。", "正文無變化。"],
    // Existing activity & settings messages preserved verbatim
    activityDreamStarted: [
        "Dreaming pass started ({trigger})",
        "记忆整理已开始（{trigger}）",
        "記憶整理已開始（{trigger}）",
    ],
    activityAnalyzed: ["Analyzed {session}", "已分析 {session}", "已分析 {session}"],
    activityAnalyzeFailed: [
        "Could not analyze {session}",
        "无法分析 {session}",
        "無法分析 {session}",
    ],
    activityMemoryUpdated: [
        "Memory updated for {project}",
        "已更新 {project} 的记忆",
        "已更新 {project} 的記憶",
    ],
    activityMemoryFailed: [
        "Memory update failed for {project}",
        "无法更新 {project} 的记忆",
        "無法更新 {project} 的記憶",
    ],
    activityGlobalUpdated: ["Global memory updated", "全局记忆已更新", "全域記憶已更新"],
    activityGlobalFinished: [
        "Global memory: {status}",
        "全局记忆状态：{status}",
        "全域記憶狀態：{status}",
    ],
    activitySynthesisStarted: [
        "L2 synthesis started for {project} ({trigger})",
        "已开始 {project} 的 L2 综合整理（{trigger}）",
        "已開始 {project} 的 L2 綜合整理（{trigger}）",
    ],
    activitySynthesisUpdated: [
        "Index and wiki updated for {project}",
        "已更新 {project} 的项目总览和 Wiki",
        "已更新 {project} 的專案總覽和 Wiki",
    ],
    activitySynthesisFinished: [
        "L2 synthesis for {project}: {status}",
        "{project} 的 L2 综合整理：{status}",
        "{project} 的 L2 綜合整理：{status}",
    ],
    activityViewsWritten: [
        "Views written ({generation})",
        "已写入视图（{generation}）",
        "已寫入檢視（{generation}）",
    ],
    activityDreamFinished: [
        "Dreaming pass finished: {status}",
        "记忆整理已结束：{status}",
        "記憶整理已結束：{status}",
    ],
    activityImportFailed: ["Import failed: {error}", "导入失败：{error}", "匯入失敗：{error}"],
    activityImported: ["{n} imported", "已导入 {n} 个", "已匯入 {n} 個"],
    activityPurged: ["{n} removed", "已删除 {n} 个", "已刪除 {n} 個"],
    activityImport: ["Import: {work}", "导入：{work}", "匯入：{work}"],
    activityReverted: ["Run #{run} reverted", "已撤销运行 #{run}", "已復原執行 #{run}"],
    activityForgot: [
        "Forgot session {session}",
        "已删除会话 {session}",
        "已刪除工作階段 {session}",
    ],
    activityNoteWritten: ["Note written", "已写入笔记", "已寫入筆記"],
    activityNoteUpdated: ["Note updated", "已更新笔记", "已更新筆記"],
    activityNoteRetracted: ["Note retracted", "已撤回笔记", "已撤回筆記"],
    activityProviderAdded: [
        "Provider {provider} added",
        "已添加服务商 {provider}",
        "已新增供應商 {provider}",
    ],
    activityProviderRemoved: [
        "Provider {provider} removed",
        "已移除服务商 {provider}",
        "已移除供應商 {provider}",
    ],
    activityProviderScanned: [
        "Models listed for {provider} ({models})",
        "已列出 {provider} 的模型（{models}）",
        "已列出 {provider} 的模型（{models}）",
    ],
    importing: ["Importing", "已启用导入", "已啟用匯入"],
    importHarness: ["Import {harness} sessions", "导入 {harness} 会话", "匯入 {harness} 工作階段"],
    sessionFolder: ["Session folder", "会话目录", "工作階段資料夾"],
    sessionFolderHint: [
        "The folder that holds the native session files.",
        "存放原始会话文件的目录。",
        "存放原始工作階段檔案的資料夾。",
    ],
    piSetupHint: [
        "To find the Pi extension’s install command, run",
        "运行以下命令可查看 Pi 扩展的安装命令：",
        "執行下列指令即可查看 Pi 擴充功能的安裝指令：",
    ],
    hookSetupHint: [
        "To load memory at session start, install the hook with",
        "运行以下命令安装钩子，以便在会话开始时加载记忆：",
        "執行下列指令安裝掛鉤，以便在工作階段開始時載入記憶：",
    ],
    import: ["Import", "导入", "匯入"],
    importInterval: ["Import interval", "导入间隔", "匯入間隔"],
    importIntervalHint: [
        "Time between import scans in the daemon.",
        "守护进程两次导入扫描之间的时间。",
        "常駐程式兩次匯入掃描之間的時間。",
    ],
    autoStart: ["Start the daemon when needed", "在需要时启动守护进程", "在需要時啟動常駐程式"],
    autoStartHint: [
        "Hooks, the MCP server and the Pi extension start the daemon in the background when it does not run.",
        "当守护进程未运行时，钩子、MCP 服务器和 Pi 扩展会在后台启动它。",
        "常駐程式未執行時，掛鉤、MCP 伺服器和 Pi 擴充功能會在背景啟動它。",
    ],
    noDreamingModel: ["None (no Dreaming)", "无（停用记忆整理）", "無（停用記憶整理）"],
    modelNotListed: ["Not among the listed models", "不在模型列表中", "不在模型清單中"],
    searchModels: ["Search models and providers", "搜索模型和服务商", "搜尋模型與供應商"],
    reasoning: ["Reasoning", "支持推理", "支援推理"],
    modelContext: ["{size} context", "上下文 {size}", "上下文 {size}"],
    providers: ["Providers", "服务商", "供應商"],
    noKeyYet: ["No key yet", "尚未设置密钥", "尚未設定金鑰"],
    modelList: ["Models", "模型", "模型"],
    modelListLimit: [
        "Showing {shown} of {total} models. Search to narrow the list.",
        "显示 {total} 个模型中的 {shown} 个。可通过搜索缩小范围。",
        "顯示 {total} 個模型中的 {shown} 個。可透過搜尋縮小範圍。",
    ],
    noModelMatch: [
        "No model matches the search.",
        "没有符合搜索条件的模型。",
        "沒有符合搜尋條件的模型。",
    ],
    clearModel: ["Use no model", "清除模型选择", "清除模型選擇"],
    dreamingModel: ["Default Dreaming model", "默认记忆整理模型", "預設記憶整理模型"],
    dreamingModelHint: [
        "Used by the Session Analyzer and any upper stage without an override. Pick one whose provider has a key.",
        "用于会话分析（Analyzer）以及未单独配置覆盖的上层阶段。请选择已设置密钥的服务商提供的模型。",
        "用於工作階段分析（Analyzer）以及未單獨設定覆寫的上層階段。請選擇已設定金鑰的供應商所提供的模型。",
    ],
    providerNeedsKey: [
        "{provider} has no key yet.",
        "{provider} 尚未设置密钥。",
        "{provider} 尚未設定金鑰。",
    ],
    addKey: ["Add a key", "添加密钥", "新增金鑰"],
    thinkingLevel: ["Thinking level", "推理级别", "推理等級"],
    thinkingHint: [
        "Used when the model supports configurable reasoning.",
        "仅在模型支持可配置推理级别时生效。",
        "僅在模型支援可設定推理等級時生效。",
    ],
    thinkingClampedOption: [
        "{requested} → {effective} (model limit)",
        "{requested} → {effective}（模型限制）",
        "{requested} → {effective}（模型限制）",
    ],
    thinkingClampedNotice: [
        "{model} clamps {requested} to {effective}.",
        "{model} 会将推理级别 {requested} 裁剪为 {effective}。",
        "{model} 會將推理等級 {requested} 裁剪為 {effective}。",
    ],
    modelNoReasoningNotice: [
        "{model} has no configurable reasoning levels; requests run with thinking off.",
        "{model} 不支持可配置的推理级别；请求将以关闭推理级别发送。",
        "{model} 不支援可設定的推理等級；請求將以關閉推理等級送出。",
    ],
    modelNoReasoningHint: [
        "This model has no configurable reasoning levels.",
        "该模型不支持可配置的推理级别。",
        "此模型不支援可設定的推理等級。",
    ],
    stageOverrides: ["Layer overrides", "分层模型覆盖", "分層模型覆寫"],
    stageOverridesHint: [
        "Optionally use a stronger model or thinking level for upper Dreaming stages. Leave unset to inherit the default.",
        "可为上层记忆整理阶段单独指定更强的模型或推理级别。留空则继承默认配置。",
        "可為上層記憶整理階段單獨指定更強的模型或推理等級。留空則繼承預設設定。",
    ],
    followDefaultModel: ["Follow default model", "继承默认模型", "繼承預設模型"],
    followDefaultModelWith: [
        "Follow default ({model})",
        "继承默认（{model}）",
        "繼承預設（{model}）",
    ],
    followDefaultThinking: [
        "Follow default ({level})",
        "继承默认（{level}）",
        "繼承預設（{level}）",
    ],
    "stage.organizer": [
        "L3 Project Organizer",
        "L3 项目整理（Organizer）",
        "L3 專案整理（Organizer）",
    ],
    "stage.organizerHint": [
        "Reconciles session candidates into project L3 items and runs instruction-file checks.",
        "将单次会话候选项整合为项目 L3 条目，并检查共享指令文件。",
        "將單次工作階段候選項整合為專案 L3 條目，並檢查共用指令檔案。",
    ],
    "stage.global": ["Global Pass", "全局偏好整理（Global）", "全域偏好整理（Global）"],
    "stage.globalHint": [
        "Promotes, merges and retires cross-project user preferences.",
        "跨项目提升、合并与退役全局用户偏好。",
        "跨專案提升、合併與退役全域使用者偏好。",
    ],
    "stage.synthesis": [
        "L2 Wiki & Index Synthesis",
        "L2 Wiki 与索引合成（Synthesis）",
        "L2 Wiki 與索引合成（Synthesis）",
    ],
    "stage.synthesisHint": [
        "Plans topic clusters, consolidates duplicates and superseded items, and writes Wiki pages and the Project Index.",
        "规划专题聚类、合并重复或过时条目，并撰写 Wiki 页面与项目总览索引。",
        "規劃專題聚類、合併重複或過時條目，並撰寫 Wiki 頁面與專案總覽索引。",
    ],
    schedulePasses: ["Run scheduled passes", "定时整理记忆", "排程整理記憶"],
    scheduleHint: [
        "When off, Dreaming runs only when you start it.",
        "关闭后，记忆整理仅在手动启动时运行。",
        "關閉後，記憶整理僅在手動啟動時執行。",
    ],
    idleHours: ["Idle time before Dreaming", "整理前的空闲时间", "整理前的閒置時間"],
    idleHoursHint: [
        "A session waits this long after its last change.",
        "会话最后一次更新后，需等待这么久才会纳入整理。",
        "工作階段的最後一次更新後，需等待這段時間才會納入整理。",
    ],
    scanInterval: ["Scan interval", "扫描间隔", "掃描間隔"],
    scanIntervalHint: [
        "Time between eligibility scans.",
        "两次待整理会话扫描之间的时间。",
        "兩次待整理工作階段掃描之間的時間。",
    ],
    historyLimit: ["History limit", "历史范围", "歷史範圍"],
    historyLimitHint: [
        "Older sessions are archived on first import. Later changes can enter Dreaming. 0 means no limit.",
        "首次导入超出期限的会话时仅归档。后续变更可以进入整理。0 表示不限时间。",
        "首次匯入超出期限的工作階段時僅封存。後續變更可以進入整理。0 表示不限時間。",
    ],
    passLimits: ["Pass limits", "每轮整理的上限", "每輪整理的上限"],
    sessionsPerPass: ["Sessions per pass", "每轮会话数", "每輪工作階段數"],
    charsPerSession: ["Characters per session", "单个会话字符数", "單一工作階段的字元數"],
    charsPerSessionHint: [
        "Longer sessions are analyzed across multiple windows.",
        "超出上限的会话会分多个窗口整理。",
        "超出上限的工作階段會分多個視窗整理。",
    ],
    windowsPerSession: ["Windows per session", "单会话批处理窗口数", "單一工作階段批次視窗數"],
    windowsPerSessionHint: [
        "Consecutive windows batched per long session in one pass, using spare pass slots.",
        "长会话在单轮整理中可利用空闲名额连续批处理的窗口上限。",
        "長工作階段在單輪整理中可利用空閒名額連續批次處理的視窗上限。",
    ],
    parallelCalls: ["Parallel model calls", "模型调用并发数", "模型呼叫並行數"],
    retries: ["Retries", "重试", "重試"],
    attemptsPerSession: ["Attempts per session", "每个会话的尝试次数", "每個工作階段的嘗試次數"],
    attemptsHint: [
        "After this many failed passes, a session waits for new content.",
        "整理失败达到此次数后，只有在会话内容更新时才会再次处理。",
        "整理失敗達到此上限後，工作階段須有新內容才會再次處理。",
    ],
    retriesPerCall: ["Retries per model call", "单次模型调用的重试次数", "單次模型呼叫的重試次數"],
    retention: ["Retention", "保留期限", "保留期限"],
    keepEvents: ["Keep session events", "会话事件保留期限", "工作階段事件保留期限"],
    retentionHint: [
        "Events of older sessions are deleted. 0 keeps everything.",
        "早于此期限的会话事件会被删除。0 表示全部保留。",
        "早於此期限的工作階段事件會被刪除。0 表示全部保留。",
    ],
    viewGenerations: ["View generations", "保留的视图版本数", "保留的檢視版本數"],
    viewGenerationsHint: [
        "Older Markdown views kept for restore.",
        "保留历史 Markdown 视图，以便恢复。",
        "保留歷史 Markdown 檢視，以便還原。",
    ],
    locations: ["Locations", "存储位置", "儲存位置"],
    markdownViews: ["Markdown views", "Markdown 视图", "Markdown 檢視"],
    memoryHomeHint: [
        "Set LUNE_MEMORY_HOME before the daemon starts to move the memory home.",
        "如需移动记忆目录，请在启动守护进程前设置 LUNE_MEMORY_HOME。",
        "如需移動記憶目錄，請在啟動常駐程式前設定 LUNE_MEMORY_HOME。",
    ],
    filterProviders: ["Filter providers", "筛选服务商", "篩選供應商"],
    addProvider: ["Add provider", "添加服务商", "新增供應商"],
    noProviderMatch: [
        "No provider matches the filter.",
        "没有符合筛选条件的服务商。",
        "沒有符合篩選條件的供應商。",
    ],
    otherProvidersHint: [
        "These providers use another sign-in method, such as Pi OAuth or cloud credentials. Lune Memory uses them when configured.",
        "这些服务商使用其他验证方式，例如 Pi OAuth 或云服务凭据。设置后，Lune Memory 即可使用这些服务。",
        "這些供應商使用其他驗證方式，例如 Pi OAuth 或雲端服務憑證。設定後，Lune Memory 即可使用這些服務。",
    ],
    ready: ["Ready", "可用", "可用"],
    notSetUp: ["Not set up", "尚未配置", "尚未設定"],
    replaceKey: ["Replace key", "更换密钥", "更換金鑰"],
    setKey: ["Set key", "设置密钥", "設定金鑰"],
    providerApiKey: ["{provider} API key", "{provider} API 密钥", "{provider} API 金鑰"],
    keySaveHint: [
        "The key is saved in the local credential file with owner-only access. It is not shown again.",
        "密钥保存在仅文件所有者可访问的本地凭据文件中，保存后不会再次显示。",
        "金鑰儲存在僅檔案擁有者可存取的本機憑證檔案中，儲存後不會再次顯示。",
    ],
    saveKey: ["Save key", "保存密钥", "儲存金鑰"],
    apiKey: ["API key", "API 密钥", "API 金鑰"],
    keySaved: ["Key saved for {provider}", "已保存 {provider} 的密钥", "已儲存 {provider} 的金鑰"],
    removeKey: ["Remove key", "移除密钥", "移除金鑰"],
    removeKeyTitle: [
        "Remove the {provider} key?",
        "移除 {provider} 的密钥？",
        "移除 {provider} 的金鑰？",
    ],
    removeKeyHint: [
        "Without a stored key or one from an environment variable, Dreaming cannot use this provider’s models.",
        "若环境变量中也没有密钥，记忆整理将无法使用该服务商的模型。",
        "若環境變數中也沒有金鑰，記憶整理將無法使用此供應商的模型。",
    ],
    keyRemoved: [
        "Key removed for {provider}",
        "已移除 {provider} 的密钥",
        "已移除 {provider} 的金鑰",
    ],
    custom: ["Custom", "自定义", "自訂"],
    noKey: ["No key", "未设置密钥", "未設定金鑰"],
    scanModels: ["Scan models", "扫描模型", "掃描模型"],
    modelsListed: [
        "{provider}: {models} listed",
        "{provider}：已列出 {models}",
        "{provider}：已列出 {models}",
    ],
    removeProvider: ["Remove provider", "移除服务商", "移除供應商"],
    removeProviderTitle: ["Remove {provider}?", "移除 {provider}？", "移除 {provider}？"],
    removeProviderHint: [
        "Remove this provider from models.json and delete its stored key. Dreaming stops while one of its models is selected.",
        "此操作会从 models.json 中移除服务商并删除已保存的密钥。如果当前选中了该服务商的模型，记忆整理会停止。",
        "此操作會從 models.json 移除供應商並刪除已儲存的金鑰。如果目前選用了該供應商的模型，記憶整理會停止。",
    ],
    providerRemoved: ["{provider} removed", "已移除 {provider}", "已移除 {provider}"],
    addProviderTitle: ["Add a provider", "添加服务商", "新增供應商"],
    addProviderHint: [
        "Choose one of the supported protocols. Lune Memory can list the endpoint’s models and store them in Pi’s models.json format.",
        "选择一种支持的协议。Lune Memory 可以列出端点提供的模型，并按 Pi 的 models.json 格式保存。",
        "選擇一種支援的協定。Lune Memory 可以列出端點提供的模型，並以 Pi 的 models.json 格式儲存。",
    ],
    providerId: ["Provider ID", "服务商 ID", "供應商 ID"],
    providerIdHint: [
        "Model references read my-gateway/model-id. Letters, digits, dots, dashes and underscores are allowed.",
        "模型引用的格式为 my-gateway/model-id。可使用字母、数字、点、连字符和下划线。",
        "模型參照的格式為 my-gateway/model-id。可使用字母、數字、句點、連字號和底線。",
    ],
    name: ["Name", "名称", "名稱"],
    optional: ["Optional", "选填", "選填"],
    protocol: ["Protocol", "协议", "協定"],
    baseUrl: ["Base URL", "基础 URL", "基礎 URL"],
    baseUrlHint: [
        "With the OpenAI protocols, the URL ends in /v1. With Anthropic Messages, use the host without /v1.",
        "使用 OpenAI 协议时，URL 以 /v1 结尾。使用 Anthropic Messages 时，请填写不带 /v1 的主机地址。",
        "使用 OpenAI 協定時，URL 以 /v1 結尾。使用 Anthropic Messages 時，請填寫不含 /v1 的主機位址。",
    ],
    customKeyHint: [
        "Dreaming needs a key. Any text works for a local endpoint that ignores keys. It stays in the local credential file.",
        "记忆整理需要密钥。如果本地端点不验证密钥，可以填写任意文本。密钥仅保存在本地凭据文件中。",
        "記憶整理需要金鑰。如果本機端點不驗證金鑰，可以輸入任意文字。金鑰僅儲存在本機憑證檔案中。",
    ],
    scanOnAdd: [
        "List models from the endpoint after adding it",
        "添加后列出该端点的模型",
        "新增後列出該端點的模型",
    ],
    providerScanFailed: [
        "Added {provider}. Could not list its models: {error}",
        "已添加 {provider}。无法列出其模型：{error}",
        "已新增 {provider}。無法列出其模型：{error}",
    ],
    providerAddedWithModels: [
        "{provider} added with {models}",
        "已添加 {provider}，包含 {models}",
        "已新增 {provider}，包含 {models}",
    ],
    providerAdded: ["{provider} added", "已添加 {provider}", "已新增 {provider}"],
    providersError: [
        "There is a problem with models.json. Providers that fail to load are hidden. Dreaming pauses while the file cannot be read.",
        "models.json 存在问题。无法加载的服务商不会显示。文件无法读取期间，记忆整理暂停。",
        "models.json 發生問題。無法載入的供應商不會顯示。檔案無法讀取期間，記憶整理暫停。",
    ],
    registerProject: ["Register project", "登记项目", "登錄專案"],
    registerProjectTitle: ["Register a project", "登记项目", "登錄專案"],
    registerProjectHint: [
        "Sessions under this folder, or under other clones of the same repository, join the project.",
        "该目录及同一仓库其他克隆中的会话将归入此项目。",
        "此資料夾及同一個儲存庫其他複本中的工作階段將歸入此專案。",
    ],
    register: ["Register", "登记", "登錄"],
    folder: ["Folder", "目录", "資料夾"],
    projectRegistered: ["Registered {project}", "已登记 {project}", "已登錄 {project}"],
    showMerged: ["Show merged projects", "显示已合并的项目", "顯示已合併的專案"],
    noProjects: [
        "No projects yet. They appear when sessions are imported.",
        "暂无项目。导入会话后，相关项目会显示在这里。",
        "目前沒有專案。匯入工作階段後，相關專案會顯示於此。",
    ],
    rename: ["Rename", "重命名", "重新命名"],
    renameProject: ["Rename project", "重命名项目", "重新命名專案"],
    projectRenamed: ["Project renamed", "项目已重命名", "專案已重新命名"],
    mergeInto: ["Merge into…", "合并到…", "合併至…"],
    mergeProject: ["Merge {project}", "合并 {project}", "合併 {project}"],
    mergeProjectHint: [
        "Its sessions, memory and locators move to the target project. A locator seen again later brings the project back.",
        "其会话、记忆和定位信息将移至目标项目。如果日后再次发现其定位信息，该项目会恢复。",
        "其工作階段、記憶和定位資訊將移至目標專案。如果日後再次找到其定位資訊，該專案會復原。",
    ],
    merge: ["Merge", "合并", "合併"],
    targetProject: ["Target project", "目标项目", "目標專案"],
    projectMerged: ["Merged {project}", "已合并 {project}", "已合併 {project}"],
    splitAction: ["Split…", "拆分…", "分割…"],
    splitProject: ["Split {project}", "拆分 {project}", "分割 {project}"],
    splitProjectHint: [
        "Move one locator and its matching sessions to a separate project. If that locator belonged to a merged project, restore that project. The sessions are analyzed again.",
        "将一条定位信息及其匹配的会话移至独立项目。如果它原本属于已合并的项目，该项目会恢复。相关会话会重新分析。",
        "將一筆定位資訊及其相符的工作階段移至獨立專案。若它原本屬於已合併的專案，該專案會復原。相關工作階段會重新分析。",
    ],
    split: ["Split", "拆分", "分割"],
    locator: ["Locator", "定位信息", "定位資訊"],
    locatorOption: ["{kind}: {value}", "{kind}：{value}", "{kind}：{value}"],
    projectName: ["Project name", "项目名称", "專案名稱"],
    projectSplit: ["Project split", "项目已拆分", "專案已分割"],
    projectMergedInto: ["Merged into {project}", "已合并到 {project}", "已合併至 {project}"],
    noSessions: ["No sessions here yet.", "暂无会话。", "目前沒有工作階段。"],
    session: ["Session", "会话", "工作階段"],
    project: ["Project", "项目", "專案"],
    updated: ["Updated", "更新时间", "更新時間"],
    actions: ["Actions", "操作", "操作"],
    sessionFailed: ["Failed {attempts}×", "失败 {attempts} 次", "失敗 {attempts} 次"],
    done: ["Done", "已完成", "已完成"],
    waiting: ["Waiting", "等待中", "等待中"],
    forget: ["Forget", "删除", "刪除"],
    forgetSessionTitle: ["Forget this session?", "删除此会话？", "刪除此工作階段？"],
    forgetSessionHint: [
        "Delete the session, its events and the transcript copy, and retire memory based only on this session. The original file stays. This cannot be undone.",
        "删除此会话、相关事件和会话副本，并停用仅由此会话支持的记忆。原始文件会保留。此操作无法撤销。",
        "刪除此工作階段、相關事件和逐字稿副本，並停用僅由此工作階段支持的記憶。原始檔案仍會保留。此操作無法復原。",
    ],
    forgetSession: ["Forget session", "删除会话", "刪除工作階段"],
    sessionForgotten: ["Session forgotten", "会话已删除", "工作階段已刪除"],
    untitled: ["Untitled", "无标题", "無標題"],
    noRuns: [
        "No runs yet. A run appears when a Dreaming pass commits memory.",
        "暂无运行记录。一轮整理提交记忆后，记录会显示在这里。",
        "目前沒有執行紀錄。一輪整理提交記憶後，紀錄會顯示於此。",
    ],
    run: ["Run", "运行", "執行"],
    started: ["Started", "开始时间", "開始時間"],
    status: ["Status", "状态", "狀態"],
    detail: ["Detail", "详情", "詳細資料"],
    revert: ["Revert", "撤销", "復原"],
    revertTitle: ["Revert run #{run}?", "撤销运行 #{run}？", "復原執行 #{run}？"],
    revertHint: [
        "Remove memory items created by this run and restore the earlier versions of the items it changed.",
        "删除此轮创建的记忆条目，并将修改过的条目恢复到之前的状态。",
        "刪除此輪建立的記憶項目，並將修改過的項目還原為先前狀態。",
    ],
    revertRun: ["Revert run", "撤销运行", "復原執行"],
    reprocess: [
        "Analyze its sessions again in the next pass",
        "在下一轮中重新分析相关会话",
        "在下一輪重新分析相關工作階段",
    ],
    runReverted: [
        "Run #{run} reverted ({items})",
        "已撤销运行 #{run}（{items}）",
        "已復原執行 #{run}（{items}）",
    ],
    "logLevel.INFO": ["Info", "信息", "資訊"],
    "logLevel.WARN": ["Warning", "警告", "警告"],
    "logLevel.ERROR": ["Error", "错误", "錯誤"],
    "logLevel.OUTPUT": ["Output", "输出", "輸出"],
    "logSource.DAEMON": ["Daemon", "守护进程", "常駐程式"],
    "logSource.IMPORT": ["Import", "导入", "匯入"],
    "logSource.DREAMING": ["Dreaming", "记忆整理", "記憶整理"],
    "logSource.VIEWS": ["Views", "视图", "檢視"],
    allKinds: ["All kinds", "全部类型", "全部類型"],
    allTrust: ["All trust", "全部可信度", "全部可信度"],
    totalSuffix: [" ({n} total)", "（共 {n} 条）", "（共 {n} 筆）"],
    linesCount: ["{n} line{s}", "{n} 行", "{n} 行"],
    evidenceShort: ["{n} ev", "{n} 证据", "{n} 證據"],
    coversShort: ["{n} covered", "覆盖 {n} 条", "覆蓋 {n} 則"],
    linksShort: ["{n} link{s}", "{n} 链接", "{n} 連結"],
    scopeFilter: ["Memory scope", "记忆范围", "記憶範圍"],
    kindFilter: ["Filter by kind", "按类型筛选", "依類型篩選"],
    trustFilter: ["Filter by trust", "按可信度筛选", "依可信度篩選"],
    sortItems: ["Sort items", "排序方式", "排序方式"],
    zoomIn: ["Zoom in", "放大", "放大"],
    zoomOut: ["Zoom out", "缩小", "縮小"],
    dismiss: ["Dismiss", "忽略", "關閉提示"],
    deferredCount: ["Deferred: {n}", "顺延：{n}", "順延：{n}"],
    reviewShort: ["{n} review", "{n} 待审", "{n} 待審"],
    overflowBadge: ["overflow", "超出上限", "超出上限"],
    branchColumn: ["Branch", "分支", "分支"],
    idleCount: ["{n} idle", "{n} 等待空闲", "{n} 等待閒置"],
    branchBadge: ["branch: {name}", "分支：{name}", "分支：{name}"],
    runBadge: ["run #{id}", "运行 #{id}", "執行 #{id}"],
    revBadge: ["rev {n}", "版本 {n}", "版本 {n}"],
    "logSource.HTTP": ["HTTP", "HTTP", "HTTP"],
    process: ["Process", "进程", "程序"],
    noTimestamp: ["Timestamp unavailable", "时间戳不可用", "時間戳記無法取得"],
    daemonLog: ["Daemon log", "守护进程日志", "常駐程式日誌"],
    refreshing: ["Refreshing…", "正在刷新…", "正在重新整理…"],
    refresh: ["Refresh", "刷新", "重新整理"],
    logLimit: [
        "Up to 200 recent complete lines, oldest first.",
        "最多显示最近 200 条完整日志，按时间从旧到新排列。",
        "最多顯示最近 200 筆完整日誌，按時間由舊至新排列。",
    ],
    logTruncated: [
        "Older log content is omitted.",
        "更早的日志内容已省略。",
        "較早的日誌內容已省略。",
    ],
    logReadError: [
        "Could not load logs: {error}",
        "无法加载日志：{error}",
        "無法載入日誌：{error}",
    ],
    logWriteError: [
        "Could not write log: {error}",
        "无法写入日志：{error}",
        "無法寫入日誌：{error}",
    ],
    loadingLogs: ["Loading logs…", "正在加载日志…", "正在載入日誌…"],
    noLogs: ["No log entries yet.", "暂无日志。", "目前沒有日誌。"],
    recentDaemonLog: ["Recent daemon log", "近期守护进程日志", "近期常駐程式日誌"],
};

let currentLocale = "en";
let relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
let numberFormat = new Intl.NumberFormat("en");
let logTimeFormat = new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
});

export function preferredLocale(languages) {
    for (const tag of languages) {
        const { language, script, region } = new Intl.Locale(tag);
        if (language === "en") return "en";
        if (language === "zh") {
            const traditional =
                script === "Hant" || (!script && ["TW", "HK", "MO"].includes(region));
            return traditional ? "zh-Hant" : "zh-Hans";
        }
    }
    return "en";
}

export function setLocale(value) {
    currentLocale = LOCALES.includes(value) ? value : "en";
    relative = new Intl.RelativeTimeFormat(currentLocale, { numeric: "auto" });
    numberFormat = new Intl.NumberFormat(currentLocale);
    logTimeFormat = new Intl.DateTimeFormat(currentLocale, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    });
}

export function getLocale() {
    return currentLocale;
}

export function hasMessage(key) {
    return Object.hasOwn(MESSAGES, key);
}

export function translate(locale, key, values = {}) {
    const entry = MESSAGES[key];
    if (!entry) return key;
    const message = entry[LOCALES.indexOf(locale)] ?? entry[0];
    return message.replace(/\{(\w+)\}/g, (_, name) => {
        if (!Object.hasOwn(values, name)) throw new Error(`Missing ${name} in message ${key}`);
        return String(values[name]);
    });
}

export function t(key, values) {
    return translate(currentLocale, key, values);
}

export function enumLabel(group, value) {
    const key = `${group}.${value}`;
    return hasMessage(key) ? t(key) : String(value ?? "");
}

export function timeOf(value) {
    if (value === null || value === undefined) return null;
    const date = new Date(typeof value === "number" ? value : String(value));
    return Number.isNaN(date.getTime()) ? null : date;
}

export function ago(value) {
    const date = timeOf(value);
    if (!date) return t("never");
    const seconds = Math.round((date.getTime() - Date.now()) / 1000);
    const steps = [
        [60, "second"],
        [60, "minute"],
        [24, "hour"],
        [7, "day"],
        [4.35, "week"],
        [12, "month"],
        [Infinity, "year"],
    ];
    let amount = seconds;
    for (const [size, unit] of steps) {
        if (Math.abs(amount) < size) return relative.format(Math.round(amount), unit);
        amount /= size;
    }
    return date.toLocaleString(currentLocale);
}

export function formatLogTime(date) {
    return logTimeFormat.format(date);
}

export function duration(start, end) {
    const a = timeOf(start);
    const b = timeOf(end);
    if (!a || !b) return "";
    const seconds = Math.max(0, Math.round((b.getTime() - a.getTime()) / 1000));
    if (seconds < 60) return t("secondsDuration", { seconds: count(seconds) });
    const minutes = Math.floor(seconds / 60);
    return t("minutesDuration", { minutes: count(minutes), seconds: count(seconds % 60) });
}

export function count(value) {
    return numberFormat.format(Number(value) || 0);
}

export function generationName(value) {
    return value ? String(value).split(/[\\/]/).pop() : t("none");
}

export function quantity(key, n) {
    return t(key, { n: count(n), s: n === 1 ? "" : "s" });
}

export function joinList(parts) {
    return parts.join(currentLocale === "en" ? ", " : "、");
}

export function shortId(value) {
    const text = String(value ?? "");
    return text.length > 14 ? `${text.slice(0, 8)}…${text.slice(-4)}` : text;
}

export function usageText(usage) {
    if (!usage || typeof usage !== "object") return "";
    const parts = [];
    if (usage.calls) parts.push(quantity("callsCount", usage.calls));
    if (usage.totalTokens) parts.push(t("tokensCount", { n: count(usage.totalTokens) }));
    if (usage.cost) parts.push(`$${Number(usage.cost).toFixed(4)}`);
    return parts.join(" · ");
}

export function sourceText(source) {
    if (!source) return "";
    if (source === "stored credential") return t("storedKey");
    if (source === "OAuth") return t("oauthSource");
    return t("otherKeySource", { source });
}
