import { useSyncExternalStore } from 'react';
import { ApiError, api, hasBackend } from './lib/api';
import { dayKey, splitBody } from './lib/date';
import { bodyToHtml, escapeHtml, plainText } from './lib/rich';
import * as local from './lib/db';
import { contentHash, parseMarkdownFile, toBody } from './lib/markdown-import';
import { GRADE_META, applyGrade, freshMemory, isDue, isNew } from './lib/scheduler';
import type { Account, Grade, StoredNote } from './types';

const TOKEN_KEY = 'nicenotes.token';
const NEW_PER_DAY = 3;

/** 单次推送的条数。服务端上限 500，留点余量 */
const PUSH_BATCH = 400;
const DAY = 86_400_000;

/**
 * 生成笔记 id。
 *
 * crypto.randomUUID 只在安全上下文（HTTPS 或 localhost）里有。用
 * http://192.168.x.x:8787 这种地址打开时它是 undefined，
 * 直接调用会抛 TypeError —— 表现为「一记笔记就白屏」。
 */
function newId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }

  const random = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 8);
  return `n-${Date.now().toString(36)}-${random}`;
}

export interface Toast {
  id: number;
  text: string;
  tone: 'ok' | 'warn' | 'error';
  /** 可选的操作按钮，比如删除后的「撤销」 */
  action?: { label: string; run: () => void };
}

export interface AppState {
  ready: boolean;
  fatal: string | null;
  notes: StoredNote[];
  account: Account | null;
  syncing: boolean;
  lastSyncAt: number | null;
  syncError: string | null;
  /** 浏览器报告的网络状态。断网时要说清楚「东西还在本机」，而不是让那个小圆点自己去红 */
  online: boolean;
  /** 这台服务器开不开注册。关掉之后界面里不该出现注册入口 */
  allowRegister: boolean;
  currentId: string | null;
  revealed: boolean;
  sessionDone: string[];
  newToday: number;
  newDay: string;
  log: Record<string, number>;
  toast: Toast | null;
}

const emptyState: AppState = {
  ready: false,
  fatal: null,
  notes: [],
  account: null,
  syncing: false,
  lastSyncAt: null,
  syncError: null,
  online: true,
  allowRegister: true,
  currentId: null,
  revealed: false,
  sessionDone: [],
  newToday: 0,
  newDay: '',
  log: {},
  toast: null,
};

let state: AppState = emptyState;

/**
 * 同一个浏览器里可能同时开着好几个实例：浏览器的标签页、装成应用的独立窗口。
 * 不加这一层，A 里写的笔记 B 要刷新才看得见，甚至会各自覆盖。
 */
const channel =
  typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('nicenotes-tab');

let announceTimer: ReturnType<typeof setTimeout> | null = null;
let reloadTimer: ReturnType<typeof setTimeout> | null = null;

function announceChange(): void {
  if (!channel) return;
  if (announceTimer) clearTimeout(announceTimer);
  // 连续写（比如批量操作）时合并成一次，别让别的标签页反复重载
  announceTimer = setTimeout(() => channel.postMessage({ type: 'changed' }), 80);
}

async function reloadFromDisk(): Promise<void> {
  if (!state.ready) return;

  const notes = await local.readNotes();
  set({ notes });

  // 正在看的那条可能被另一个标签页删了
  if (state.currentId && !notes.some((note) => note.id === state.currentId && !note.deletedAt)) {
    advance();
  }
}

if (channel) {
  channel.addEventListener('message', (event: MessageEvent<{ type?: string }>) => {
    if (event.data?.type !== 'changed') return;
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => void reloadFromDisk(), 120);
  });
}
const listeners = new Set<() => void>();

function set(patch: Partial<AppState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useApp(): AppState {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => emptyState,
  );
}

let toastSeq = 0;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

export function toast(text: string, tone: Toast['tone'] = 'ok', action?: Toast['action']): void {
  const id = ++toastSeq;
  set({ toast: { id, text, tone, action } });
  if (toastTimer) clearTimeout(toastTimer);

  /*
   * 带操作按钮的提示要多留一会儿，否则手还没移到按钮上就没了。
   *
   * 文案长的还要再加：中文阅读大概 6 字/秒，30 个字只给 3.2 秒等于刚扫到
   * 一半就消失。按每多 10 个字加 1.2 秒算，封顶 12 秒 —— 再长就挡住界面了。
   */
  const base = action ? 8000 : tone === 'error' ? 5200 : 3200;
  const extra = Math.max(0, Math.ceil((text.length - 16) / 10)) * 1200;
  const life = Math.min(12000, base + extra);
  toastTimer = setTimeout(() => {
    if (state.toast?.id === id) set({ toast: null });
  }, life);
}

/** 手动关掉提示条，比如点了「撤销」之后 */
export function dismissToast(): void {
  if (toastTimer) clearTimeout(toastTimer);
  set({ toast: null });
}

/* ---------------------------------------------------------------- 选题 */

interface Pick {
  note: StoredNote;
  kind: 'due' | 'new';
}

/**
 * 「随机」是加权的，不是纯随机。
 * 逾期越久权重越高，但上限定在 30 天 —— 否则一条放了半年的笔记会永远被抽中，
 * 你连续三天看到同一条会直接卸载。
 */
function weightedPick(pool: StoredNote[], now: number): StoredNote | null {
  if (pool.length === 0) return null;
  if (pool.length === 1) return pool[0] ?? null;

  const weights = pool.map((note) => 1 + Math.min(30, Math.max(0, (now - note.memory.due) / DAY)));
  const total = weights.reduce((sum, w) => sum + w, 0);
  let roll = Math.random() * total;
  for (let i = 0; i < pool.length; i += 1) {
    roll -= weights[i] ?? 0;
    if (roll <= 0) return pool[i] ?? null;
  }
  return pool[pool.length - 1] ?? null;
}

function visibleNotes(notes: StoredNote[]): StoredNote[] {
  return notes.filter((note) => !note.deletedAt);
}

/** 归档 = 不再进复习队列，但笔记本身还在流里，随时能翻到 */
function isArchived(note: StoredNote): boolean {
  return Boolean(note.archivedAt);
}

function pickNext(app: Pick['kind'] | 'any' = 'any'): Pick | null {
  const now = Date.now();
  const exclude = new Set(app === 'any' ? state.sessionDone : state.sessionDone);
  const pool = visibleNotes(state.notes).filter((note) => !exclude.has(note.id) && !isArchived(note));

  if (app !== 'new') {
    const due = pool.filter((note) => isDue(note, now));
    const picked = weightedPick(due, now);
    if (picked) return { note: picked, kind: 'due' };
  }

  if (app !== 'due' && state.newToday < NEW_PER_DAY) {
    const fresh = pool.filter(isNew).sort((a, b) => a.createdAt - b.createdAt);
    const first = fresh[0];
    if (first) return { note: first, kind: 'new' };
  }

  return null;
}

function advance(): void {
  const next = pickNext();
  set({ currentId: next?.note.id ?? null, revealed: false });
}

/* ---------------------------------------------------------------- 持久化 */

async function store(note: StoredNote): Promise<void> {
  const notes = state.notes.some((item) => item.id === note.id)
    ? state.notes.map((item) => (item.id === note.id ? note : item))
    : [...state.notes, note];
  set({ notes });
  await local.putNote(note);
  announceChange();
}

/* ---------------------------------------------------------------- 初始化 */

function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function setToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* 无痕模式下写不进去，忽略 */
  }
}

export function authToken(): string | null {
  return getToken();
}

const SEED: { title: string; rest: string; daysAgo: number }[] = [
  {
    title: 'probe 慢，先怀疑 regulator 的上电时序，最后才怀疑内核。',
    rest: '顺序是：量 `regulator enable` 到输出稳定的时间 → 看 driver 的 probe 里有没有 I2C 轮询等待 → 查有没有 `-EPROBE_DEFER` 反复重试 → 才轮到调度和 CPU 频率。\n大多数「内核慢」最后都是硬件时序。',
    daysAgo: 0,
  },
  {
    title: '看到 -517 就是 EPROBE_DEFER，不是失败。',
    rest: '`-517` 的意思是「我依赖的东西还没准备好」，内核让你等一等。真正要查的是那个依赖为什么没起来 —— 常见是 `regulator`、`clk`、`gpio` 的驱动还没 probe 完。',
    daysAgo: 1,
  },
  {
    title: 'dmesg 里 Freeing unused kernel memory 是内核态和用户态的分界线。',
    rest: '它之前全是内核初始化，之后才是 init。算启动耗时必须先按这一刀切开，否则会把用户态的慢算到内核头上。',
    daysAgo: 2,
  },
  {
    title: '两份 dts 用了同一个 GPIO，编译一声不响，上板才发现。',
    rest: 'pinctrl 里 A 节点用了 `GPIO3_A2`，B 节点也用了。合并时不会报冲突，因为语法完全合法。只有运行时读 pinmux 寄存器才知道谁赢了。\n多人并行改 dts 时这是高频事故。',
    daysAgo: 3,
  },
  {
    title: 'initcall_debug 只能启动前打开，别人的 log 事后用不上。',
    rest: '所以拿到一份现成的 dmesg，只能靠时间戳差值人工找嫌疑：\n```text\n[    0.823] probe of 1c28000.i2c returned 0 after 1204 usecs\n[    1.457] probe of fe2b0000.ethernet returned -517 after 3 usecs\n```\n这两行差了 0.6 秒，真正的嫌疑是第一行 —— 它自己花了 1.2ms。',
    daysAgo: 5,
  },
  {
    title: 'I2C 通信失败，先量上拉电阻，再看时序。',
    rest: '`4.7k` 上拉在 `400k` 速率下边沿常常太慢。示波器看 SCL 上升沿，如果爬到 3.3V 用了几百纳秒，就是它。\n```bash\n# 先确认设备在不在总线上\ni2cdetect -y 1\n# 再读一遍寄存器，看有没有响应\ni2cget -y 1 0x38 0x00\n```\n曾经因为这个换过一整批板子上的电阻。',
    daysAgo: 6,
  },
  {
    title: '设备树 reg 区间重叠，编译器不报，运行时内存被踩。',
    rest: '两个节点都从 `0x10000000` 起、长度各 `0x1000` —— 完全合法。这类问题只能自己写脚本扫，靠 review 看是看不出来的。',
    daysAgo: 8,
  },
  {
    title: '间隔重复的关键不是复习，是在「快忘记」的那一刻复习。',
    rest: '太早复习是浪费，太晚复习等于重学。所以真正要算的不是「第几天复习」，是「你有多大概率还记得」。\n难度系数 `ease` 就是这个估计。',
    daysAgo: 10,
  },
  {
    title: '本地优先不是「离线能用」，是「本地数据才是唯一真相」。',
    rest: '服务器只是另一台设备。同步是两台设备交换各自知道的事实，不是把数据上传备份。\n这个区别决定了断网时你到底还能不能干活。',
    daysAgo: 12,
  },
];

async function seedIfEmpty(): Promise<void> {
  if (await local.readMeta<boolean>('seeded')) return;
  const now = Date.now();
  const notes: StoredNote[] = SEED.map((item, index) => {
    const created = now - item.daysAgo * DAY - index * 37 * 60_000;
    return {
      // 用固定 id：两个标签页同时首次打开会各 seed 一次，随机 id 会让示例翻倍
      id: `demo-seed-${String(index + 1).padStart(4, '0')}`,
      body: `${item.title}\n${item.rest}`,
      createdAt: created,
      updatedAt: created,
      deletedAt: null,
      memory: { ...freshMemory(now), due: now },
      reviewCount: 0,
      baseUpdatedAt: 0,
      origin: 'demo',
    };
  });

  state = { ...state, notes: [...state.notes, ...notes] };
  await local.putNotes(notes);
  await local.writeMeta('seeded', true);
}

let initializing = false;

/**
 * 盯住网络状态。
 *
 * navigator.onLine 只说明「有没有网卡」，连不上服务器它照样是 true —— 所以
 * 这里只管真断网。服务端挂了属于另一回事，由 syncError 那条路负责提示。
 * 恢复联网时立刻补一次同步，不用等用户再写一条笔记才想起来。
 */
let onlineBound = false;

function bindOnlineEvents(): void {
  if (onlineBound || typeof window === 'undefined') return;
  onlineBound = true;

  const sync = () => set({ online: navigator.onLine });
  sync();

  window.addEventListener('offline', sync);
  window.addEventListener('online', () => {
    sync();
    if (getToken() && hasBackend) void syncNow(true);
  });
}

/**
 * 跨标签页的登录状态。
 *
 * token 放在 localStorage 里，两个标签页共享同一份 —— 但一个改了它，
 * 另一个不会自己知道，得靠 storage 事件。
 *
 * 不接的话：在 A 里登出，B 仍当自己在线，下一次同步拿到 401 弹一句
 * 「登录过期了」—— 明明是用户自己刚在别处退的。
 */
function bindStorageEvents(): void {
  if (!hasBackend) return;

  window.addEventListener('storage', (event) => {
    if (event.key !== TOKEN_KEY) return;

    if (!event.newValue) {
      set({ account: null, lastSyncAt: null, syncError: null });
      return;
    }

    // 另一个标签页登录了：确认是谁，然后这边也跟着切过去并拉一遍数据
    void api
      .me(event.newValue)
      .then((result) => {
        set({ account: { email: result.user.email }, syncError: null });
        void syncNow(true);
      })
      .catch(() => undefined);
  });
}

/**
 * 切回这个标签页时，跟上一次同步隔得久就补一次。
 *
 * 场景很具体：在手机上记了一条，回到电脑上切回这个标签页 —— 不补的话
 * 得等下一次排期（可能几分钟后）才看得见，或者手动点顶栏那个点。
 */
function bindVisibilityEvents(): void {
  if (!hasBackend) return;

  const catchUp = () => {
    if (document.visibilityState !== 'visible') return;
    if (!getToken()) return;
    if (Date.now() - (state.lastSyncAt ?? 0) < 60_000) return;
    void syncNow(true);
  };

  document.addEventListener('visibilitychange', catchUp);

  /*
   * 页面一直开着、人也一直不动的时候，别的设备改了什么这边永远收不到 ——
   * 只有切标签、断网恢复、或者手动点顶栏那三种时机才拉。五分钟问一次，
   * 代价是一次很小的请求，换来「另一台机器上刚记的东西这边能自己出现」。
   */
  window.setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (!getToken()) return;
    void syncNow(true);
  }, 5 * 60_000);
}

export async function init(): Promise<void> {
  if (state.ready || initializing) return;
  initializing = true;
  try {
    bindOnlineEvents();
    bindStorageEvents();
    bindVisibilityEvents();
    const notes = await local.readNotes();
    const log = (await local.readMeta<Record<string, number>>('log')) ?? {};
    const today = dayKey(Date.now());
    const storedDay = (await local.readMeta<string>('newDay')) ?? '';
    const storedCount = (await local.readMeta<number>('newToday')) ?? 0;
    const lastSyncAt = (await local.readMeta<number>('lastSyncAt')) ?? null;

    state = {
      ...state,
      notes,
      log,
      newDay: storedDay === today ? today : today,
      newToday: storedDay === today ? storedCount : 0,
    };

    if (notes.length === 0) await seedIfEmpty();

    // 顺带问一句这台服务器开不开注册，界面据此决定要不要显示注册入口
    if (hasBackend) {
      void api
        .health()
        .then((result) => set({ allowRegister: result.allowRegister !== false }))
        .catch(() => undefined);
    }

    const token = getToken();
    if (token && hasBackend) {
      try {
        const me = await api.me(token);
        set({ account: { email: me.user.email } });
      } catch (error) {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) setToken(null);
      }
    }

    set({ ready: true, lastSyncAt });
    advance();

    if (getToken() && hasBackend) void syncNow(true);
  } catch (error) {
    set({ ready: true, fatal: error instanceof Error ? error.message : '本地存储初始化失败' });
  }
}

/* ---------------------------------------------------------------- 写操作 */

/**
 * 统一换行、去掉首尾空白。
 *
 * Windows 剪贴板过来的是 \r\n，直接存下去的话代码块每行尾巴都挂着一个
 * 看不见的 \r：显示上没问题，但内容去重、内链标题精确匹配都会对不上。
 */
function normalizeBody(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').trim();
}

/**
 * 正文上限。服务端校验用的是同一个数，超了也会被截断。
 *
 * 以前这里是静默 slice，粘 10 万字符的 log 进去、提示「记下了」，
 * 实际只存了五分之一 —— 用户永远不知道自己丢了东西。
 */
export const MAX_BODY = 20_000;

/** 按上限截断。别把一个 emoji 切成半个 —— 它在 UTF-16 里占两个单元 */
function clipBody(text: string): string {
  if (text.length <= MAX_BODY) return text;
  const last = text.charCodeAt(MAX_BODY - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? MAX_BODY - 1 : MAX_BODY);
}

export async function addNote(body: string): Promise<boolean> {
  const text = normalizeBody(body);
  if (!text) return false;
  const now = Date.now();
  const tooLong = text.length > MAX_BODY;
  const note: StoredNote = {
    id: newId(),
    body: clipBody(text),
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    memory: freshMemory(now),
    reviewCount: 0,
    baseUpdatedAt: 0,
  };
  await store(note);

  /*
   * 新建之后，如果当前没有正在复习的（比如刚把笔记清空过），把这条顶上来。
   *
   * 不补这一句的话首屏会停在「随手翻到」那张卡上 —— 它没有评分按钮，
   * 这条新笔记就进不了复习流程，只能靠刷新页面才恢复。
   */
  if (!state.currentId) set({ currentId: note.id, revealed: false });

  if (tooLong) {
    toast(`这条太长，只存了前 2 万字符。剩下的建议拆成另一条`, 'warn');
  } else {
    toast('记下了。它会在合适的时候回来找你');
  }
  scheduleSync();
  return true;
}

/**
 * 改一条已有的笔记。
 *
 * 返回 false 表示没存进去，调用方别急着关弹窗 —— 否则用户写了半天的东西
 * 连个提示都没有就没了。最典型的情况：这条在另一台设备上被删了。
 */
export async function editNote(id: string, body: string): Promise<boolean> {
  const note = state.notes.find((item) => item.id === id);
  const text = normalizeBody(body);

  if (!note) {
    toast('这条已经不在了（可能在别的设备上删掉了），内容还在输入框里', 'error');
    return false;
  }
  // 删除是软删除，笔记还在数组里。不管它的话，保存下去的东西永远看不见 ——
  // 用户只会觉得「改了没反应」。
  if (note.deletedAt) {
    toast('这条已经在别处删掉了，改的内容没有保存', 'error');
    return false;
  }
  /*
   * 删光了不算「改好了」。原来这里和「没改」走同一个分支直接返回成功，
   * 弹窗一关、内容其实没变 —— 用户会以为自己清空了。
   * 想删掉一条有专门的「删除」，编辑框不该兼这个职。
   */
  if (!text) {
    toast('内容不能为空。想删掉这条的话用「删除」', 'warn');
    return false;
  }

  if (text === note.body) return true;

  const tooLong = text.length > MAX_BODY;
  await store({ ...note, body: clipBody(text), updatedAt: Date.now() });

  /*
   * 改了标题的话，别处用 [[旧标题]] 写的内链就全断了 —— 而且断得很安静：
   * 点过去只会得到「没有找到」。这里数一下有多少条还在用旧标题，说一声。
   *
   * 只提示，不自动改别人的正文：那等于替用户改了他没让改的东西。
   */
  const oldTitle = plainText(splitBody(note.body).title).trim();
  const newTitle = plainText(splitBody(text).title).trim();
  let brokenLinks = 0;
  if (oldTitle && newTitle && oldTitle !== newTitle) {
    /*
     * 内链跳转本来就是「精确优先，否则包含匹配」：
     * [[probe 慢，先怀疑 regulator]] 能点到，[[prob]] 也能点到。
     * 所以改标题时要扫所有内链，看旧标题是否包含链接文本 —— 只查精确的
     * [[旧标题]] 会漏掉那些缩写式的引用，改完悄悄断掉还不提示。
     */
    const linkRe = /\[\[([^[\]\n]+)\]\]/g;
    brokenLinks = state.notes.filter((item) => {
      if (item.id === id || item.deletedAt) return false;
      for (const match of item.body.matchAll(linkRe)) {
        const wanted = (match[1] ?? '').trim();
        if (wanted && oldTitle.includes(wanted)) return true;
      }
      return false;
    }).length;
  }

  if (tooLong) {
    toast('改完还是超过 2 万字符，只存了前面那段', 'warn');
  } else if (brokenLinks > 0) {
    toast(`改好了。有 ${brokenLinks} 条笔记还在用旧标题「${oldTitle}」引用它`, 'warn');
  } else {
    toast('改好了', 'ok');
  }

  scheduleSync();
  return true;
}

export async function removeNote(id: string): Promise<void> {
  const note = state.notes.find((item) => item.id === id);
  if (!note) return;
  const now = Date.now();
  await store({ ...note, deletedAt: now, updatedAt: now });
  if (state.currentId === id) advance();
  toast('删掉了', 'ok', { label: '撤销', run: () => void restoreNote(id) });
  scheduleSync();
}

/** 撤销删除。软删除的好处就在这里：内容一直没走，只是标了一笔 */
export async function restoreNote(id: string): Promise<void> {
  const note = state.notes.find((item) => item.id === id);
  if (!note || !note.deletedAt) return;
  await store({ ...note, deletedAt: null, updatedAt: Date.now() });
  if (!state.currentId) advance();
  toast('恢复了');
  scheduleSync();
}

/** 不再复习这条。笔记本身留着，想翻回来随时能找到 */
export async function archiveNote(id: string): Promise<void> {
  const note = state.notes.find((item) => item.id === id);
  if (!note) return;

  // 展开的归档笔记上显示的是「恢复复习」，点和它走同一个按钮 —— 原来
  // 遇到 archivedAt 直接 return，按钮点了毫无反应
  if (note.archivedAt) {
    await unarchiveNote(id);
    return;
  }

  const now = Date.now();
  await store({ ...note, archivedAt: now, updatedAt: now });
  if (state.currentId === id) advance();
  toast('不再复习这条了', 'ok', { label: '恢复', run: () => void unarchiveNote(id) });
  scheduleSync();
}

export async function unarchiveNote(id: string): Promise<void> {
  const note = state.notes.find((item) => item.id === id);
  if (!note || !note.archivedAt) return;
  await store({ ...note, archivedAt: null, updatedAt: Date.now() });
  if (!state.currentId) advance();
  toast('恢复复习了');
  scheduleSync();
}

/** 批量改若干条笔记的共同字段 */
async function patchNotes(ids: string[], patch: Partial<StoredNote>): Promise<StoredNote[]> {
  const wanted = new Set(ids);
  const now = Date.now();
  const changed: StoredNote[] = [];

  const next = state.notes.map((note) => {
    if (!wanted.has(note.id)) return note;
    const updated = { ...note, ...patch, updatedAt: now };
    changed.push(updated);
    return updated;
  });

  if (changed.length === 0) return [];
  set({ notes: next });
  await local.putNotes(changed);
  announceChange();
  return changed;
}

export async function removeNotes(ids: string[]): Promise<number> {
  const changed = await patchNotes(ids, { deletedAt: Date.now() });
  if (changed.length === 0) return 0;

  if (state.currentId && ids.includes(state.currentId)) advance();
  toast(`删掉 ${changed.length} 条`, 'ok', {
    label: '撤销',
    run: () => void restoreNotes(changed.map((note) => note.id)),
  });
  scheduleSync();
  return changed.length;
}

export async function archiveNotes(ids: string[]): Promise<number> {
  const changed = await patchNotes(ids, { archivedAt: Date.now() });
  if (changed.length === 0) return 0;

  if (state.currentId && ids.includes(state.currentId)) advance();
  toast(`归档了 ${changed.length} 条`, 'ok', {
    label: '撤销',
    run: () => void unarchiveNotes(changed.map((note) => note.id)),
  });
  scheduleSync();
  return changed.length;
}

export async function restoreNotes(ids: string[]): Promise<void> {
  const changed = await patchNotes(ids, { deletedAt: null });
  if (changed.length === 0) return;
  if (!state.currentId) advance();
  toast(`恢复了 ${changed.length} 条`);
  scheduleSync();
}

/** 删掉的笔记都还在库里（软删除），这里把「删除」标记清掉 */
export async function restoreDeletedNotes(): Promise<number> {
  const ids = state.notes.filter((note) => note.deletedAt).map((note) => note.id);
  if (ids.length === 0) return 0;

  const changed = await patchNotes(ids, { deletedAt: null });
  if (changed.length === 0) return 0;

  toast(`找回了 ${changed.length} 条`);
  scheduleSync();
  return changed.length;
}

/**
 * 把排期放回起点：所有没归档的笔记都变回「刚记下」。
 *
 * 用了一段时间之后可能想重新过一遍 —— 比如之前评分一直闭着眼按「记得」，
 * 排期全乱了。这不是清空数据，笔记内容一条不动，只是把复习进度归零。
 */
export async function resetSchedule(): Promise<number> {
  const now = Date.now();
  const targets = state.notes.filter((note) => !note.deletedAt && !note.archivedAt);
  if (targets.length === 0) return 0;

  for (const note of targets) {
    await store({ ...note, memory: freshMemory(now), reviewCount: 0, updatedAt: now });
  }

  /*
   * 本轮已看过的清单也清空。不清的话，今天评过的那些虽然排期归零了，
   * 还是被 pickNext 排除在外 —— 用户点「放回起点」想重新过一遍，卡片区
   * 却说「今天的都看完了」。
   */
  set({ sessionDone: [], revealed: false });
  advance();
  toast(`把 ${targets.length} 条的排期放回了起点`);
  scheduleSync();
  return targets.length;
}

/**
 * 把选中的一批往后推几天。
 *
 * 出差、赶版本的时候，一批笔记天天冒出来但没空看 —— 与其一条条跳过
 * （跳过只管本次会话），不如直接往后挪一周。
 *
 * 已经过期的按「现在」算起：due 停在三个月前的，加七天还是过去。
 */
export async function postponeNotes(ids: string[], days: number): Promise<number> {
  const wanted = new Set(ids);
  const now = Date.now();
  const changed: StoredNote[] = [];

  for (const note of state.notes) {
    // 归档的已经不复习了，改它的 due 没有意义，还会悄悄污染数据
    if (!wanted.has(note.id) || note.deletedAt || note.archivedAt) continue;
    const base = Math.max(note.memory.due, now);
    changed.push({
      ...note,
      memory: { ...note.memory, due: base + days * DAY },
      updatedAt: now,
    });
  }

  for (const note of changed) await store(note);
  if (changed.length === 0) return 0;

  if (state.currentId && wanted.has(state.currentId)) advance();
  toast(`往后推了 ${changed.length} 条`);
  scheduleSync();
  return changed.length;
}

export async function unarchiveNotes(ids: string[]): Promise<void> {
  const changed = await patchNotes(ids, { archivedAt: null });
  if (changed.length === 0) return;
  if (!state.currentId) advance();
  toast(`恢复了 ${changed.length} 条的复习`);
  scheduleSync();
}

/**
 * 正在写盘的那几条。
 *
 * 手抖双击「记得」的话两次点击都会拿到评分前的同一份 note，各算一次
 * —— reps 加两次、间隔从 2 天直接跳到 5 天。按 id 加锁：同一条处理完之前
 * 不接第二次，不同的条互不影响。
 */
const grading = new Set<string>();

export async function grade(id: string, value: Grade): Promise<void> {
  if (grading.has(id)) return;

  const note = state.notes.find((item) => item.id === id);
  if (!note) return;

  grading.add(id);
  try {
    await applyGradeAndStore(id, note, value);
  } finally {
    grading.delete(id);
  }
}

async function applyGradeAndStore(
  id: string,
  note: StoredNote,
  value: Grade,
): Promise<void> {
  const now = Date.now();
  const wasNew = isNew(note);
  // 手滑点到「忘记了」会把间隔直接打回原点，得留一条退路
  const before = { memory: note.memory, reviewCount: note.reviewCount, updatedAt: note.updatedAt };
  const graded: StoredNote = { ...applyGrade(note, value, now), baseUpdatedAt: note.baseUpdatedAt };
  await store(graded);

  const today = dayKey(now);
  /*
   * 跨过午夜还开着页面的时候，昨天看过几条不能算到今天头上 ——
   * 不判断的话，昨天满额的 3 条会让今天一条新笔记都不给。
   */
  const baseNew = state.newDay === today ? state.newToday : 0;
  const log = { ...state.log, [today]: (state.log[today] ?? 0) + 1 };
  const newToday = wasNew ? baseNew + 1 : baseNew;

  const sessionDone = state.sessionDone.includes(id) ? state.sessionDone : [...state.sessionDone, id];
  set({ log, newDay: today, newToday, sessionDone });
  void local.writeMeta('log', log);
  if (wasNew) {
    void local.writeMeta('newDay', today);
    void local.writeMeta('newToday', newToday);
  }

  advance();
  scheduleSync();

  toast(GRADE_META.find((item) => item.grade === value)?.label ?? '记下了', 'ok', {
    label: '撤销',
    run: () => void undoGrade(id, before, log, wasNew, today),
  });
}

/** 把上一次评分退回去 */
async function undoGrade(
  id: string,
  before: { memory: StoredNote['memory']; reviewCount: number; updatedAt: number },
  log: Record<string, number>,
  wasNew: boolean,
  scoredDay: string,
): Promise<void> {
  const note = state.notes.find((item) => item.id === id);
  if (!note) {
    toast('这条已经不在了，撤销不了', 'warn');
    return;
  }

  /*
   * updatedAt 也退回评分前的值。
   *
   * 不退回的话，撤销会留下一个「内容没变、时间更新」的版本：同步要多推一次，
   * 另一台设备也会当成一次新的改动。
   */
  await store({ ...note, memory: before.memory, reviewCount: before.reviewCount, updatedAt: before.updatedAt });

  /*
   * 评分那天记的那一笔要退回到那一天。
   *
   * 原来用「撤销时的今天」去减：23:59 评分、00:01 点撤销的话，昨天那笔还留着，
   * 反而把今天已有的复习数扣掉了一次。跨天时「新笔记今天看几条」也不该动。
   */
  const today = dayKey(Date.now());
  const reverted = { ...log };
  // 减到 0 就把这个键去掉，别在记录里留一串值为 0 的日期
  const left = (reverted[scoredDay] ?? 0) - 1;
  if (left > 0) reverted[scoredDay] = left;
  else delete reverted[scoredDay];

  const newToday =
    wasNew && today === scoredDay ? Math.max(0, state.newToday - 1) : state.newToday;
  const sessionDone = state.sessionDone.filter((item) => item !== id);

  /*
   * 卡片也退回去：评分后 advance() 已经把当前卡片换成了下一条，撤销完却
   * 停在别的笔记上，用户想再评刚才那条还得自己翻回去。
   * revealed 保持 true —— 刚才是看过内容才评的，不必再看一遍封面。
   */
  set({ log: reverted, newToday, sessionDone, currentId: id, revealed: true });
  void local.writeMeta('log', reverted);
  void local.writeMeta('newToday', newToday);

  scheduleSync();
  toast('撤销了，下次复习时间也退回去了');
}

export function reveal(): void {
  set({ revealed: true });
}

export function skip(): void {
  if (!state.currentId) return;
  set({ sessionDone: [...state.sessionDone, state.currentId] });
  advance();
}

/** 今天没有到期的了，但用户想提前看一条 */
/**
 * 今天没有到期的了，但用户想提前看一条。
 *
 * 返回 false 表示没有可提前复习的（一条都还没复习过）—— 调用方据此给个
 * 说明，免得按钮点下去毫无反应。
 */
export function reviewEarly(): boolean {
  const pool = visibleNotes(state.notes).filter((note) => !isNew(note) && !isArchived(note));
  if (pool.length === 0) return false;
  pool.sort((a, b) => a.memory.due - b.memory.due);
  const note = pool[0];
  if (!note) return false;
  set({ currentId: note.id, revealed: false });
  return true;
}

export function nextSoonest(): number | null {
  const upcoming = visibleNotes(state.notes)
    .filter((note) => !isNew(note) && !isArchived(note) && note.memory.due > Date.now())
    .sort((a, b) => a.memory.due - b.memory.due);
  return upcoming[0]?.memory.due ?? null;
}

/* ---------------------------------------------------------------- 账号与同步 */

let syncTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleSync(): void {
  if (!getToken() || !hasBackend) return;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    void syncNow(true);
  }, 2500);
}

/**
 * 同步失败后的自动重试。
 *
 * 断网、服务端重启、地铁里进隧道，这些都会让一次同步失败。以前失败就
 * 停在那儿，除非用户又写了一条笔记，否则不会再试。
 */
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelay = 15_000;

function scheduleRetry(): void {
  if (!getToken() || !hasBackend) return;
  if (retryTimer) return;

  const delay = retryDelay;
  retryDelay = Math.min(retryDelay * 2, 5 * 60 * 1000);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void syncNow(true);
  }, delay);
}

export async function syncNow(silent = false): Promise<number | null> {
  const token = getToken();
  if (!token || !hasBackend || state.syncing) return null;

  set({ syncing: true, syncError: silent ? state.syncError : null });
  try {
    const byId = new Map(state.notes.map((note) => [note.id, note]));
    const touched: StoredNote[] = [];
    let cursor = (await local.readMeta<number>('cursor')) ?? 0;
    let pulled = 0;
    let lost = 0;
    let dropped = 0;

    /*
     * 分批推。
     *
     * 服务端一次最多收 500 条，多的直接切掉、也不报错。客户端原来把所有未
     * 同步的笔记一次推上去 —— 导入几百条之后第一次登录正好踩中：第 501 条
     * 起永远排不上，那条笔记就一直堵在本机。
     *
     * 每批 400 条留点余量，推完看还剩多少。一轮下来数量没减少就停 ——
     * 被服务端拒绝的笔记会一直留在待推列表里，不设这个判断会转成死循环。
     */
    const isDirty = (note: StoredNote) =>
      note.origin !== 'demo' && note.updatedAt !== note.baseUpdatedAt;
    let remaining = Number.POSITIVE_INFINITY;

    for (let round = 0; round < 100; round += 1) {
      const pending = [...byId.values()].filter(isDirty);
      if (pending.length >= remaining) break;
      remaining = pending.length;

      const result = await api.sync(token, { since: cursor, notes: pending.slice(0, PUSH_BATCH) });
      cursor = result.since;
      pulled += result.notes.length;
      lost += result.conflicts.filter((item) => item.winner === 'remote').length;
      dropped += result.rejected?.length ?? 0;

      for (const remote of result.notes) {
        const current = byId.get(remote.id);
        if (!current || remote.updatedAt >= current.updatedAt) {
          const merged: StoredNote = { ...remote, baseUpdatedAt: remote.updatedAt };
          byId.set(remote.id, merged);
          touched.push(merged);
        }
      }

      if (pending.length <= PUSH_BATCH) break;
    }

    const notes = [...byId.values()];
    state = { ...state, notes };
    await local.putNotes(touched);
    await local.writeMeta('cursor', cursor);
    await local.writeMeta('lastSyncAt', Date.now());

    const now = Date.now();
    set({ syncing: false, lastSyncAt: now, currentId: state.currentId, syncError: null });

    // 这次通了，把退避重置回起点
    retryDelay = 15_000;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }

    // 当前卡片可能被远端覆盖了，重算一下
    if (state.currentId && !byId.has(state.currentId)) advance();

    if (dropped > 0) {
      // 被拒的笔记留在本机，只是上不去。得说出来，不然用户以为同步好了
      toast(`${dropped} 条笔记没同步上去（服务端不认这个格式），本机数据还在`, 'warn');
    } else if (lost > 0) {
      toast(`${lost} 条笔记在另一台设备上改过，旧内容已存进历史`, 'warn');
    } else if (!silent) {
      toast(pulled > 0 ? `已同步，拿回 ${pulled} 条` : '已是最新');
    }
    return pulled;
  } catch (error) {
    const message = error instanceof Error ? error.message : '同步失败';
    set({ syncing: false, syncError: message });
    if (!silent) toast(message, 'error');
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      setToken(null);
      set({ account: null });
      // 令牌 30 天过期。不解释的话，用户只会看到自己「莫名其妙退出了」，
      // 而且笔记不再同步也不知道为什么。
      toast('登录过期了，重新登录一下就能继续同步', 'warn');
      return null;
    }

    // 网络类错误就等着再试，别让一次断网把后面的笔记都堵在本机
    scheduleRetry();
    return null;
  }
}

/** 账号里已经有笔记时，把本机的示例笔记清掉，别让它们混进真实数据 */
async function dropDemoNotes(): Promise<void> {
  const demoIds = state.notes.filter((note) => note.origin === 'demo').map((note) => note.id);
  if (demoIds.length === 0) return;
  const gone = new Set(demoIds);
  set({ notes: state.notes.filter((note) => !gone.has(note.id)) });
  await local.deleteNotes(demoIds);
  if (state.currentId && gone.has(state.currentId)) advance();
}

/** 账号是空的（刚注册），把示例笔记变成真笔记，跟着一起同步上去 */
async function promoteDemoNotes(): Promise<void> {
  const demos = state.notes.filter((note) => note.origin === 'demo');
  if (demos.length === 0) return;
  const promoted = demos.map<StoredNote>((note) => ({
    id: note.id,
    body: note.body,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    deletedAt: note.deletedAt,
    memory: note.memory,
    reviewCount: note.reviewCount,
    baseUpdatedAt: 0,
  }));
  const byId = new Map(state.notes.map((note) => [note.id, note]));
  for (const note of promoted) byId.set(note.id, note);
  set({ notes: [...byId.values()] });
  await local.putNotes(promoted);
}

const LAST_EMAIL_KEY = 'nicenotes.lastEmail';

/** 这台设备上次登录的是谁。换账号时用来判断要不要提醒 */
function readLastEmail(): string | null {
  try {
    return localStorage.getItem(LAST_EMAIL_KEY);
  } catch {
    return null;
  }
}

function writeLastEmail(email: string): void {
  try {
    localStorage.setItem(LAST_EMAIL_KEY, email.toLowerCase());
  } catch {
    /* 无痕模式之类写不进去，忽略：顶多下次少一句提醒 */
  }
}

export async function signIn(email: string, password: string, mode: 'login' | 'register'): Promise<void> {
  const result = mode === 'register' ? await api.register(email, password) : await api.login(email, password);

  /*
   * 本地笔记是和「这台设备」绑定的，不是和账号绑定的。换一个账号登录时，
   * 上一个人的笔记仍然留在列表里，还会跟着一起同步过去。
   * 不提醒的话，两个人共用一台电脑就会串数据。
   */
  const previous = readLastEmail();
  const switched = Boolean(previous && previous !== result.user.email.toLowerCase());
  const mine = state.notes.filter((note) => note.origin !== 'demo').length;

  setToken(result.token);
  set({ account: { email: result.user.email }, syncError: null });
  writeLastEmail(result.user.email);

  // 换账号要从头拉一遍，否则会带着上一个账号的游标
  await local.writeMeta('cursor', 0);

  const pulled = await syncNow(true);
  if (pulled === null) {
    toast('登录了，但第一次同步没成功，稍后会自动重试', 'warn');
    return;
  }

  if (pulled > 0) {
    await dropDemoNotes();
    toast(
      switched && mine > 0
        ? `接上了，拿到 ${pulled} 条。这台设备上还有 ${previous} 的 ${mine} 条笔记，会一起出现在这里`
        : `接上了，拿到 ${pulled} 条笔记`,
      switched && mine > 0 ? 'warn' : 'ok',
    );
    return;
  }

  await promoteDemoNotes();
  await syncNow(true);
  toast(
    switched && mine > 0
      ? `账号建好了。这台设备上还有 ${previous} 的 ${mine} 条笔记，会一起同步到这个账号`
      : mode === 'register'
        ? '账号建好了，本机的笔记开始同步'
        : '登录成功，这台设备的笔记已接上',
    switched && mine > 0 ? 'warn' : 'ok',
  );
}

/**
 * 改密码。
 *
 * 改完之后服务端会把其他设备上的会话吊销，只留当前这条 —— 改密码的动机
 * 通常就是「怀疑别人登过」，留着旧会话等于白改。
 */
export async function changePassword(current: string, next: string): Promise<boolean> {
  const token = getToken();
  if (!token) return false;

  try {
    const result = await api.changePassword(token, current, next);
    toast(
      result.revoked > 0
        ? `密码改好了，其他 ${result.revoked} 个会话已经退出`
        : '密码改好了',
    );
    return true;
  } catch (error) {
    toast(error instanceof Error ? error.message : '改密码失败', 'error');
    return false;
  }
}

export async function signOut(): Promise<void> {
  const token = getToken();
  setToken(null);
  set({ account: null, lastSyncAt: null, syncError: null });
  if (token) {
    await api.logout(token).catch(() => undefined);
  }
  toast('已退出。数据仍然留在这台设备上');
}

/* ---------------------------------------------------------------- 导入导出 */

/**
 * 整份备份。
 *
 * includeArchived 为 false 时把「不再复习」的那些排除掉 —— 归档不是删除，
 * 它们还在库里；但一份给别的工具读的备份里，通常不希望它们出现。
 */
export function buildExport(includeArchived = true): string {
  const source = includeArchived
    ? visibleNotes(state.notes)
    : visibleNotes(state.notes).filter((note) => !note.archivedAt);

  return JSON.stringify(
    {
      app: 'nicenotes',
      version: 2,
      exportedAt: new Date().toISOString(),
      notes: source.map(({ baseUpdatedAt, ...rest }) => {
        void baseUpdatedAt;
        return rest;
      }),
    },
    null,
    2,
  );
}

export interface ImportResult {
  added: number;
  /** 本机已经有这个 id 的，保留本机版本，只计数 */
  skipped: number;
}

export async function importJson(raw: string): Promise<ImportResult> {
  const parsed = JSON.parse(raw) as { app?: string; notes?: Partial<StoredNote>[] };

  /*
   * 先认一下这是不是自己导出的东西。
   *
   * 之前不管什么 JSON 都往下走，结果选错文件时提示「文件里没有笔记」——
   * 用户会以为文件坏了，其实只是拿错了。
   */
  if (parsed.app !== 'nicenotes' && !Array.isArray(parsed.notes)) {
    throw new Error('这个文件不是 NiceNotes 导出的格式');
  }

  /*
   * 版本比当前新就别导了。
   *
   * 现在只有 v2，但将来加了字段之后，老版本读新备份会「读进来一半」——
   * 笔记是在的，某些属性悄悄丢了。宁可整份拒绝并说清楚。
   */
  const version = (parsed as { version?: unknown }).version;
  if (typeof version === 'number' && version > 2) {
    throw new Error(`这份备份是 v${version} 导出的，当前版本读不全，先把应用更新一下`);
  }

  const incoming = Array.isArray(parsed.notes) ? parsed.notes : [];
  const now = Date.now();
  const merged: StoredNote[] = [];
  let skipped = 0;

  for (const item of incoming) {
    if (!item?.body) continue;
    const id = typeof item.id === 'string' ? item.id : newId();

    /*
     * 本机已经有这条，就留着本机的。
     *
     * 导入最常见的用法是「换设备」和「补回来」，不是「回退到某天」。
     * 原来这里直接覆盖，结果很吓人：导出一份备份、又写了几天、再导入
     * 那份旧的 —— 中间写的全被换回旧版本，而且没有任何提示。
     */
    if (state.notes.some((note) => note.id === id)) {
      skipped += 1;
      continue;
    }

    // JSON 是用户手改得动的文件：某个字段写成字符串或 null 时，直接展开
    // 会把 due 变成字符串（排序算出 NaN）、把 deletedAt 变成真值（笔记永远
    // 不显示）。每个数值字段都过一遍有限数检查，坏值退回默认。
    const finite = (value: unknown, fallback: number): number => {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : fallback;
    };
    const updatedAt = finite(item.updatedAt ?? now, now);
    const fresh = freshMemory(updatedAt);
    const rawMemory = (item.memory ?? {}) as typeof fresh;
    const note: StoredNote = {
      id,
      body: clipBody(normalizeBody(String(item.body))),
      createdAt: finite(item.createdAt ?? updatedAt, updatedAt),
      updatedAt,
      deletedAt:
        typeof item.deletedAt === 'number' && Number.isFinite(item.deletedAt)
          ? item.deletedAt
          : null,
      // 归档状态也要带回来，否则「不再复习」的笔记会重新涌进复习队列
      archivedAt: typeof item.archivedAt === 'number' && Number.isFinite(item.archivedAt)
        ? item.archivedAt
        : null,
      memory: {
        due: finite(rawMemory.due, fresh.due),
        interval: finite(rawMemory.interval, fresh.interval),
        ease: finite(rawMemory.ease, fresh.ease),
        reps: finite(rawMemory.reps, fresh.reps),
        lapses: finite(rawMemory.lapses, fresh.lapses),
        lastReviewedAt:
          rawMemory.lastReviewedAt == null ? null : finite(rawMemory.lastReviewedAt, updatedAt),
        lastGrade: (() => {
          const grade = finite(rawMemory.lastGrade, -1);
          return grade === 0 || grade === 1 || grade === 2 ? grade : null;
        })(),
      },
      reviewCount: finite(item.reviewCount ?? 0, 0),
      /*
       * 示例笔记的标记也得带回来。
       *
       * 不带的话，备份导出再导入之后它们就成了「真实笔记」：同步时会
       * 一路推到云端，从此在别的设备上也删不掉，混在自己写的里面。
       */
      origin: item.origin === 'demo' ? 'demo' : undefined,
      baseUpdatedAt: 0,
    };
    merged.push(note);
  }

  if (merged.length === 0) return { added: 0, skipped };

  const byId = new Map(state.notes.map((note) => [note.id, note]));
  for (const note of merged) byId.set(note.id, note);
  set({ notes: [...byId.values()] });
  await local.putNotes(merged);
  advance();
  scheduleSync();
  return { added: merged.length, skipped };
}

/**
 * 清空这台设备上的数据。
 *
 * 未登录：笔记真的没了，所以界面上要二次确认。
 * 已登录：本机清空后立刻从服务器重新拉一遍 —— 相当于把本地缓存扔掉重来，
 * 云端那份不受影响。
 */
export async function wipeLocal(): Promise<void> {
  await local.clearAll();
  // 清空就是真的空着。不写这个标记的话，下次打开又会塞回 9 条示例
  await local.writeMeta('seeded', true);

  set({
    notes: [],
    currentId: null,
    revealed: false,
    sessionDone: [],
    newToday: 0,
    newDay: dayKey(Date.now()),
    log: {},
    lastSyncAt: null,
  });

  if (getToken() && hasBackend) {
    await local.writeMeta('cursor', 0);
    const pulled = await syncNow(true);
    if (pulled === null) {
      toast('本机清空了，但没连上服务器，稍后会自动重试', 'warn');
    } else {
      toast(`本机清空了，从服务器拉回 ${pulled} 条`, 'ok');
    }
    return;
  }

  toast('这台设备上的笔记清空了');
}

export interface ImportResult {
  added: number;
  skipped: number;
}/**
 * 批量导入 Markdown。一个文件里如果有 `## ` 分节，会拆成多条。
 * 内容指纹相同的直接跳过 —— 同一个文件导两次不该变成两份。
 */
export async function importMarkdownFiles(
  files: { name: string; text: string }[],
): Promise<ImportResult> {
  const seen = new Set(visibleNotes(state.notes).map((note) => contentHash(note.body)));
  const now = Date.now();
  const incoming: StoredNote[] = [];
  let skipped = 0;

  for (const file of files) {
    for (const parsed of parseMarkdownFile(file.name, file.text)) {
      const body = clipBody(normalizeBody(toBody(parsed)));
      if (!body) continue;

      const hash = contentHash(body);
      if (seen.has(hash)) {
        skipped += 1;
        continue;
      }

      seen.add(hash);
      incoming.push({
        id: newId(),
        body,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        memory: freshMemory(now),
        reviewCount: 0,
        baseUpdatedAt: 0,
      });
    }
  }

  if (incoming.length > 0) {
    // 时间按导入顺序递减，列表里第一条就是文件里的第一段
    incoming.forEach((note, index) => {
      const ts = now - index * 1000;
      note.createdAt = ts;
      note.updatedAt = ts;
    });

    set({ notes: [...state.notes, ...incoming] });
    await local.putNotes(incoming);
    scheduleSync();
  }

  return { added: incoming.length, skipped };
}

/** 转义 HTML，导出独立页面用 */


/**
 * 正文转成 HTML：该转义的转义，写着的网址留成可点的链接。
 *
 * 切段在转义之前做 —— 先转义再找网址的话，「&」已经变成「&amp;」，
 * 带查询串的地址会被切错位置。
 */


/**
 * 导出成一个直接在浏览器里打开的 HTML。
 *
 * 和 Markdown 那份不一样：那个是给工具读的，这个是给人读的 ——
 * 发给不装应用的人，双击就能看，排版也保住了。
 */
/** 笔记够多时才生成目录，两三页的文档不需要 */
const TOC_MIN = 8;

/**
 * 导出文档的目录，按月份折叠。
 *
 * 用 <details> 而不是脚本折叠 —— 这份 HTML 不能带脚本，而原生元素自带
 * 展开收起，默认全折叠，页面一打开就是干净的。
 */
function buildToc(notes: StoredNote[]): string {
  if (notes.length < TOC_MIN) return '';

  const groups = new Map<string, StoredNote[]>();
  for (const note of notes) {
    const date = new Date(note.createdAt);
    const key = `${date.getFullYear()}-${date.getMonth()}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(note);
    else groups.set(key, [note]);
  }

  const sections = [...groups.values()]
    .map((list) => {
      const first = list[0];
      if (!first) return '';
      const date = new Date(first.createdAt);
      const label = `${date.getFullYear()} 年 ${date.getMonth() + 1} 月`;
      const links = list
        .map((note) => {
          const { title } = splitBody(note.body);
          return `<li><a href="#n-${note.id}">${escapeHtml(plainText(title))}</a></li>`;
        })
        .join('');
      return `<details><summary>${label} <span class="count">${list.length}</span></summary><ul>${links}</ul></details>`;
    })
    .join('');

  return `<nav class="toc"><p class="toc-title">目录 · ${notes.length} 条</p>${sections}</nav>`;
}

export function buildHtml(): string {
  const notes = visibleNotes(state.notes).sort((a, b) => b.createdAt - a.createdAt);

  const items = notes
    .map((note) => {
      const { title, rest } = splitBody(note.body);
      const date = new Date(note.createdAt).toLocaleDateString('zh-CN');
      // 归档的笔记不再参与复习，导出时标一下，读者才知道哪些是「旧账」
      const archived = note.archivedAt ? ' <span class="tag">已归档</span>' : '';
      return `  <article id="n-${note.id}">
    <h2>${escapeHtml(plainText(title))}${archived}</h2>
    <p class="meta">${escapeHtml(date)}</p>
    <div class="body">${bodyToHtml(rest)}</div>
  </article>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NiceNotes · ${notes.length} 条笔记 · ${new Date().toLocaleDateString('zh-CN')}</title>
<style>
  :root { color-scheme: light; }
  /* 点目录跳过去的时候平滑一点，一屏一屏地闪太晕 */
  html { scroll-behavior: smooth; }
  body {
    margin: 0; padding: 40px 20px 80px; background: #f7f4ee; color: #2a2722;
    font: 16px/1.9 "Noto Serif SC", "Songti SC", Georgia, serif;
  }
  main { max-width: 680px; margin: 0 auto; }
  article {
    background: #fff; border: 1px solid #e6e0d4; border-radius: 14px;
    padding: 24px 26px; margin-bottom: 18px;
  }
  h2 { margin: 0 0 4px; font-size: 20px; font-weight: 600; line-height: 1.5; }
  .meta { margin: 0 0 14px; color: #9a9488; font-size: 12px; font-family: system-ui, sans-serif; }
  .tag {
    display: inline-block; margin-left: 8px; padding: 1px 7px; border-radius: 999px;
    border: 1px solid #e2dbcd; background: #f7f4ee; color: #9a9488;
    font-size: 11px; font-weight: 400; vertical-align: middle;
    font-family: system-ui, sans-serif;
  }
  .body p { margin: 0 0 10px; }
  .body p:last-child { margin-bottom: 0; }
  .body code {
    background: #f1ece1; border-radius: 5px; padding: 1px 5px;
    font: 13px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace;
    word-break: break-word;
  }
  .body pre {
    margin: 12px 0; padding: 12px 14px; border-radius: 10px;
    background: #f7f4ee; border: 1px solid #e6e0d4; overflow-x: auto;
  }
  .body pre code {
    background: none; padding: 0; border-radius: 0;
    font: 13.5px/1.8 ui-monospace, SFMono-Regular, Menlo, monospace;
    white-space: pre; word-break: normal;
  }
  .table-scroll { overflow-x: auto; margin: 12px 0; }
  .body table { border-collapse: collapse; font-size: 13px; }
  .body th, .body td {
    border: 1px solid #e2dbcd; padding: 6px 10px; text-align: left; vertical-align: top;
  }
  .body th { background: #f7f4ee; font-weight: 600; }
  .body ul, .body ol { margin: 10px 0; padding-left: 22px; }
  .body li { margin: 3px 0; }
  a { color: #8d5a2c; text-decoration: none; border-bottom: 1px solid #e2cdb2; word-break: break-all; }
  .toc {
    max-width: 680px; margin: 0 auto 22px; padding: 16px 20px;
    background: #fff; border: 1px solid #e6e0d4; border-radius: 14px;
    font-family: system-ui, -apple-system, "PingFang SC", sans-serif;
  }
  .toc-title {
    margin: 0 0 8px; font-size: 11px; letter-spacing: 0.1em;
    text-transform: uppercase; color: #b3ac9f;
  }
  .toc details { padding: 5px 0; border-top: 1px solid #f2ede3; }
  .toc details:first-of-type { border-top: none; }
  .toc summary { cursor: pointer; font-size: 13.5px; color: #5a544b; }
  .toc summary .count { color: #b3ac9f; font-size: 12px; margin-left: 3px; }
  .toc ul { list-style: none; margin: 6px 0 2px; padding: 0 0 0 16px; }
  .toc li { margin: 3px 0; font-size: 13.5px; line-height: 1.6; }
  .toc a { border-bottom: none; }
  .toc a:hover { border-bottom: 1px solid #e2cdb2; }
  .foot {
    max-width: 680px; margin: 26px auto 0; padding: 14px 4px 0;
    border-top: 1px solid #e6e0d4; color: #b3ac9f; font-size: 12px;
    font-family: system-ui, -apple-system, "PingFang SC", sans-serif;
  }

  /*
   * 打印的时候：目录用不上（点不了），去掉能省一页；每条笔记不许被
   * 分页从中间切开 —— 一条笔记拆在两张纸上，读的人得来回翻。
   */
  @media print {
    .toc { display: none; }
    .note { break-inside: avoid; }
    .foot { break-inside: avoid; }
    body { padding: 0; }
  }
  @media (max-width: 520px) {
    body { padding: 20px 14px 60px; }
    article { padding: 18px; }
  }
</style>
</head>
<body>
${buildToc(notes)}
<main>
${items}
</main>
<footer class="foot">由 NiceNotes 导出 · ${notes.length} 条 · ${new Date().toLocaleString('zh-CN')}</footer>
</body>
</html>`;
}

/**
 * 导出成 Markdown。格式刻意和导入规则对齐：一条笔记就是 `## 标题` 加正文，
 * 所以这个文件能原样导回来，不会被拆散或合并。
 */
export function buildMarkdown(onlyIds?: Set<string>, includeArchived = true): string {
  /*
   * 和 HTML 那份保持同一个顺序：新的在前。
   *
   * 原来是正序（读起来像一本按时间翻的册子），但列表和 HTML 都是倒序，
   * 同一份数据导出两次顺序相反，用户会以为漏了什么。
   */
  // 批量导出时只取选中的那些
  const source = visibleNotes(state.notes).filter(
    (note) => (!onlyIds || onlyIds.has(note.id)) && (includeArchived || !note.archivedAt),
  );
  const notes = source.sort((a, b) => b.createdAt - a.createdAt);

  return notes
    .map((note) => {
      const { title, rest } = splitBody(note.body);
      const heading = `## ${title || '未命名'}`;
      return rest ? `${heading}\n\n${rest}` : heading;
    })
    .join('\n\n');
}
