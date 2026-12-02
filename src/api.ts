import type { Transport } from "./transport";
import { delay } from "./timer";

/**
 * 谛听开放 API 客户端（只覆盖插件需要的两个端点）。
 *
 * 为什么走 /v1 开放 API 而不是网页端接口：
 * 网页端的 /api/v1 需要 JWT，等于把某个真实账号的凭证塞进插件里；
 * 开放 API 用 API Key + 租户额度，身份是「这个 Key」，出问题能追溯、能单独吊销。
 *
 * 传输层从外面注入（见 transport.ts）：同一个客户端既能跑在 Obsidian 的 requestUrl 上，
 * 也能跑在 Node 的 fetch 上——冒烟脚本和单测才可能覆盖到真实的接口行为。
 */

// 已知状态用于补全和类型收窄，服务端将来新增状态也要能兜住。
// 写成 `"queued" | ... | string` 会被目录静态检查判为「字面量被 string 覆盖」
// （连着报 4 条 warning），故用 `(string & {})` 保留字面量又不封死类型。
export type TaskStatus = "queued" | "processing" | "completed" | "failed" | (string & {});

export interface TaskView {
  taskId: string;
  status: TaskStatus;
  progress?: number;
  durationSeconds?: number;
  fileName?: string;
  sourceType?: string;
  text?: string;
  textWithTimestamp?: string;
  summary?: string;
  errorMessage?: string;
  createdAt?: string;
  completedAt?: string;
}

/** 单文件上限，与网页端一致（超过后端也是 413，但先在前端拦掉能省一次无用上传） */
export const MAX_FILE_BYTES = 200 * 1024 * 1024;

const UPLOAD_TIMEOUT_NOTE = "上传中断。检查网络后重试，或先用网页入口确认 Key 是否可用。";

import type { Platform, PlatformMatch } from "./platform";

/** 平台链接解析出的「可提交的一集」 */
export interface PlatformPart {
  url: string;
  title: string;
  /** 秒数，用于展示与额度提示 */
  seconds: number;
  /**
   * 后端原始时长文本（B站要 "MM:SS" 字符串，提交时原样回传）。
   * 抖音/小红书的时长是整数秒，这里统一成 "MM:SS" 文本，提交时只取 seconds。
   */
  durationText: string;
  /** 分P序号，从 1 开始；非 B站恒为 1 */
  page: number;
  thumbnail?: string;
  bvid?: string;
  aid?: number;
  cid?: number;
}

export interface PlatformCheckResult {
  platform: Platform;
  title: string;
  parts: PlatformPart[];
}

/** 后端端点用的是 `xhs`，与 platform.ts 里的取值一致 */
function platformEndpoint(platform: Platform): string {
  return platform;
}

/**
 * 客户端标识：让服务端能分清「这个任务是插件交的还是网页交的」。
 *
 * 为什么必须是固定值而不是 `obsidian-0.2.0`：服务端的 client 列是白名单列
 * （models/video_task.go 的 Client* 常量），版本号拼进来会被整条丢弃，
 * 结果是插件的任务全被记成 api。版本号另有去处（manifest.json / 请求 UA），
 * 不该挤进这列。
 */
const CLIENT_HEADER = "X-Aiditing-Client";
const CLIENT_NAME = "obsidian";

/** "12:30" / "1:02:30" / "750" → 秒 */
function toSeconds(text: string): number {
  const t = text.trim();
  if (!t) return 0;
  if (t.includes(":")) {
    const parts = t.split(":").map((n) => Number(n));
    if (parts.some((n) => Number.isNaN(n))) return 0;
    return parts.length === 3
      ? parts[0] * 3600 + parts[1] * 60 + parts[2]
      : parts[0] * 60 + parts[1];
  }
  const n = Number(t);
  return Number.isFinite(n) ? n : 0;
}

/** 秒 → "MM:SS"（超过 1 小时给 "HH:MM:SS"） */
function secondsToText(total: number): string {
  const s = Math.max(0, Math.floor(total));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

export class AiditingApi {
  constructor(
    private readonly base: string,
    private readonly key: string,
    private readonly send: Transport,
  ) {}

  /**
   * 上传一个本地文件，返回 taskId。
   *
   * requestUrl 不支持 FormData，只能手工拼 multipart——这不是取巧，
   * Obsidian 的 requestUrl 对 body 的类型要求就是 string | ArrayBuffer。
   */
  async upload(fileName: string, mime: string, data: ArrayBuffer): Promise<string> {
    const boundary = `----aiditing${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`;

    // 文件名里的引号和换行会把 multipart 头撕开，必须转义掉
    const safeName = fileName.replace(/["\r\n]/g, "_");
    const head = new TextEncoder().encode(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
        `Content-Type: ${mime}\r\n\r\n`,
    );
    const tail = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);

    const body = new Uint8Array(head.byteLength + data.byteLength + tail.byteLength);
    body.set(head, 0);
    body.set(new Uint8Array(data), head.byteLength);
    body.set(tail, head.byteLength + data.byteLength);

    let res;
    try {
      res = await this.send({
        url: `${this.base}/v1/transcriptions/upload`,
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.key}`,
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          [CLIENT_HEADER]: CLIENT_NAME,
        },
        body: body.buffer,
      });
    } catch (err) {
      throw new Error(`${UPLOAD_TIMEOUT_NOTE}（${describe(err)}）`);
    }

    const payload = parseJson(res.text);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(pickMessage(payload) ?? `上传失败（HTTP ${res.status}）`);
    }

    const taskId = extractTaskId(payload);
    if (!taskId) throw new Error("上传成功但没拿到任务号，请把这条信息反馈给我们。");
    return taskId;
  }

  async getTask(taskId: string): Promise<TaskView> {
    const res = await this.send({
      url: `${this.base}/v1/transcriptions/${encodeURIComponent(taskId)}`,
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.key}`,
        [CLIENT_HEADER]: CLIENT_NAME,
      },
    });

    const payload = parseJson(res.text);
    if (res.status === 404) throw new Error("任务不存在或已过期，请重新整理这一段。");
    if (res.status < 200 || res.status >= 300) {
      throw new Error(pickMessage(payload) ?? `查询失败（HTTP ${res.status}）`);
    }

    const data = (payload as { data?: TaskView } | null)?.data;
    if (!data) throw new Error("查询返回里没有任务数据。");
    return data;
  }

  /**
   * 轮询到任务结束。
   *
   * 刻意不给「预计还有 X 分钟」：真实耗时取决于文件时长、网络与队列，
   * 估出来的数字一定会被打脸（项目铁律：不承诺转写耗时）。只报当前状态。
   */
  async waitForTask(
    taskId: string,
    onTick: (task: TaskView) => void,
    options: { intervalMs?: number; timeoutMs?: number } = {},
  ): Promise<TaskView> {
    const intervalMs = options.intervalMs ?? 3000;
    const timeoutMs = options.timeoutMs ?? 40 * 60 * 1000;
    const started = Date.now();

    for (;;) {
      const task = await this.getTask(taskId);
      if (task.status === "completed" || task.status === "failed" || task.status === "error") return task;

      onTick(task);

      if (Date.now() - started > timeoutMs) {
        throw new Error(
          `等待超时。任务 ${taskId} 可能仍在队列里，可以稍后在网页端用同一个 Key 查询结果。`,
        );
      }
      await sleep(intervalMs);
    }
  }

  /** POST JSON，返回统一的 data 字段 */
  private async postJson(path: string, body: unknown): Promise<unknown> {
    const res = await this.send({
      url: `${this.base}${path}`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.key}`,
        "Content-Type": "application/json",
        [CLIENT_HEADER]: CLIENT_NAME,
      },
      // 别在这里加 `as ArrayBuffer`：Uint8Array.buffer 的类型已经是 ArrayBufferLike，
      // 目录扫描会把它判成「多余断言」（0.1.12 的唯一一条代码类 medium）
      body: new TextEncoder().encode(JSON.stringify(body)).buffer,
    });

    const payload = parseJson(res.text);
    if (res.status < 200 || res.status >= 300) {
      // 原样透出后端 message：额度不足（E2004）这类信息吞掉，用户只会看到「参数错误」
      throw new Error(pickMessage(payload) ?? `请求失败（HTTP ${res.status}）`);
    }
    return (payload as { data?: unknown } | null)?.data;
  }

  /**
   * 链接预检：拿到标题、时长、多P列表。
   *
   * 三种平台响应结构不同，这里统一成 `parts[]`，上层只处理这一种形状：
   * - B站：`parts[]`（多P），时长是字符串 "MM:SS"
   * - 抖音/小红书：单条，时长是整数秒
   */
  async checkPlatform(match: PlatformMatch): Promise<PlatformCheckResult> {
    const data = (await this.postJson(
      `/v1/transcriptions/${platformEndpoint(match.platform)}/check`,
      { video_url: match.url },
    )) as Record<string, unknown> | null;

    if (!data) throw new Error("检查链接时没有拿到数据，请稍后重试。");

    const title = typeof data.title === "string" ? data.title : "";

    if (match.platform === "bilibili") {
      const raw = Array.isArray(data.parts) ? data.parts : [];
      const parts: PlatformPart[] = raw.map((item, index) => {
        const o = (item ?? {}) as Record<string, unknown>;
        const durationText = String(o.duration ?? "");
        return {
          url: String(o.url ?? match.url),
          title: String(o.title ?? `第${index + 1}P`),
          seconds: toSeconds(durationText),
          durationText,
          page: index + 1,
          thumbnail: typeof o.thumbnail === "string" ? o.thumbnail : undefined,
          bvid: typeof o.bvid === "string" ? o.bvid : match.bvid,
          aid: typeof o.aid === "number" ? o.aid : undefined,
          cid: typeof o.cid === "number" ? o.cid : undefined,
        };
      });

      // 单P 但后端没给 parts 时用顶层信息兜底，不能让用户看到「0 集可选」
      if (parts.length === 0) {
        const durationText = String(data.duration ?? "");
        parts.push({
          url: match.url,
          title: title || "未命名视频",
          seconds: toSeconds(durationText),
          durationText,
          page: 1,
          thumbnail: typeof data.thumbnail === "string" ? data.thumbnail : undefined,
          bvid: match.bvid,
        });
      }

      return { platform: "bilibili", title, parts };
    }

    const seconds = Number(data.duration ?? 0);
    const safeSeconds = Number.isFinite(seconds) ? seconds : 0;
    return {
      platform: match.platform,
      title,
      parts: [
        {
          url: typeof data.video_url_resolved === "string" ? data.video_url_resolved : match.url,
          title: title || "未命名视频",
          seconds: safeSeconds,
          durationText: secondsToText(safeSeconds),
          page: 1,
          thumbnail: typeof data.cover === "string" ? data.cover : undefined,
        },
      ],
    };
  }

  /**
   * 提交转写，返回任务号数组与同序的文件名。
   *
   * 响应形状不同：B站是 `data.task_ids[]` + `data.file_names[]`，抖音/小红书是单个 `data.task_id`。
   * 统一成数组，上层就能一次提交多P再逐个轮询。
   *
   * **为什么要把 file_names 一起返回**：服务端是多 goroutine 并发建任务的（services/video_service.go），
   * `task_ids` 的 append 顺序取决于谁先跑完，不等于提交顺序；失败的那几集也不会出现在 `task_ids` 里。
   * 上层若按索引 `parts[i]` 配对，就会把第 3 集的正文写成第 1 集的标题和链接，时间点还跳到错误的 P。
   * `file_names` 与 `task_ids` 在同一个锁内成对 append，是唯一可靠的对应关系。
   */
  async submitPlatform(match: PlatformMatch, parts: PlatformPart[]): Promise<SubmitResult> {
    if (parts.length === 0) throw new Error("没有选中任何一集。");

    // 同一批里重复的链接只提交一次：重复提交 = 重复扣时长（用户反馈过这个问题）
    const seen = new Set<string>();
    const unique = parts.filter((p) => {
      const key = p.url.trim();
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    const skipped = parts.length - unique.length

    if (match.platform === "bilibili") {
      const toVideo = (p: PlatformPart) => ({
        url: p.url,
        title: p.title,
        // B站要求字符串时长，缺了直接 400
        duration: p.durationText,
        thumbnail: p.thumbnail ?? "",
        ...(p.aid !== undefined ? { aid: p.aid } : {}),
        ...(p.cid !== undefined ? { cid: p.cid } : {}),
      })

      try {
        const data = (await this.postJson(`/v1/transcriptions/bilibili`, {
          videos: unique.map(toVideo),
        })) as Record<string, unknown> | null
        return {
          taskIds: toStringList(data?.task_ids),
          fileNames: toStringList(data?.file_names),
          skipped,
        }
      } catch (err) {
        // 整批被拒（用户反馈里的 M2002）时降级为逐条提交：
        // 一条坏链接不该把整批拖下水，也不该让用户自己拆开重试。
        const errors: SubmitFailure[] = []
        const taskIds: string[] = []
        const fileNames: string[] = []
        for (const p of unique) {
          try {
            const data = (await this.postJson(`/v1/transcriptions/bilibili`, {
              videos: [toVideo(p)],
            })) as Record<string, unknown> | null
            const ids = toStringList(data?.task_ids)
            const names = toStringList(data?.file_names)
            if (ids.length) {
              taskIds.push(ids[0])
              fileNames.push(names[0] || p.title)
            } else {
              errors.push({ title: p.title, message: "服务端没返回任务号" })
            }
          } catch (e) {
            errors.push({ title: p.title, message: humanizeSubmitError(e) })
          }
        }
        if (!taskIds.length) throw new Error(humanizeSubmitError(err))
        return { taskIds, fileNames, skipped, errors }
      }
    }

    const part = unique[0];
    const data = (await this.postJson(`/v1/transcriptions/${platformEndpoint(match.platform)}`, {
      video_url: part.url,
      title: part.title,
      // 抖音/小红书要整数秒
      duration: Math.max(0, Math.floor(part.seconds)),
      ...(part.thumbnail ? { thumbnail: part.thumbnail } : {}),
    })) as Record<string, unknown> | null;

    const id = data?.task_id;
    return {
      taskIds: typeof id === "string" ? [id] : [],
      fileNames: typeof data?.file_name === "string" ? [data.file_name] : [],
      skipped,
    };
  }
}

/** 单集提交失败：带着标题，用户才知道是哪一集要重试 */
export interface SubmitFailure {
  title: string;
  message: string;
}

/** 提交结果：任务号与文件名同序（见 submitPlatform 的注释） */
export interface SubmitResult {
  taskIds: string[];
  fileNames: string[];
  /** 本批因链接重复被跳过的数量（不扣时长） */
  skipped?: number;
  /** 逐条降级提交后仍失败的集 */
  errors?: SubmitFailure[];
}

/**
 * 把服务端错误码翻译成人话（2026-12-02）
 *
 * M2002 是后端「请求参数解析失败」的 message ID。用户看到裸码只会以为插件坏了，
 * 实际通常是某一集的链接/时长字段不合法；降级逐条提交后多数能绕过去。
 */
export function humanizeSubmitError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "")
  if (/M2002/.test(raw)) {
    return "服务端没看懂这一集的提交参数（M2002），请把链接单独再试一次"
  }
  if (/M2004|E2004|额度|时长不足/.test(raw)) return raw
  return raw || "提交失败，请稍后重试"
}

function toStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => String(v)) : [];
}

/** 已知的媒体扩展名；只切这些，避免把「第 1.P」这种标题误削成「第 1」 */
const MEDIA_EXT_RE = /\.(mp4|m4a|mp3|webm|flv|mkv|wav|aac|mov|avi|m4v)$/i;

/**
 * 把服务端返回的任务还原到用户勾选的那一集。
 *
 * 优先用文件名反查（服务端的 FileName 就是 `title + ".mp4"`）；
 * 拿不到文件名（旧后端 / 单条平台）时才退回索引——退回索引是**降级**，不是等价方案：
 * 服务端并发建任务，索引对不上的概率随集数上升。
 */
export function matchPart(
  parts: PlatformPart[],
  fileName: string | undefined,
  index: number,
): PlatformPart | undefined {
  if (fileName) {
    const stem = fileName.replace(MEDIA_EXT_RE, "");
    const hit = parts.find((p) => p.title === stem || p.title === fileName);
    if (hit) return hit;
  }
  return parts[index];
}

/** 状态接口返回的是标准结构，上传接口多套一层（实测 2026-11-13），两层都要扫 */
export function extractTaskId(payload: unknown): string | undefined {
  const data = (payload as { data?: unknown })?.data;
  if (!data) return undefined;
  if (typeof data === "string") return data;

  const outer = data as Record<string, unknown>;
  const layers = [outer, outer.data].filter(
    (v): v is Record<string, unknown> => Boolean(v) && typeof v === "object",
  );

  for (const layer of layers) {
    for (const key of ["taskId", "task_id", "id"]) {
      const v = layer[key];
      if (typeof v === "string" && v) return v;
    }

    for (const key of ["task_ids", "taskIds", "tasks", "list", "items"]) {
      const list = layer[key];
      if (!Array.isArray(list) || list.length === 0) continue;
      const first: unknown = list[0];
      if (typeof first === "string" && first) return first;
      if (first && typeof first === "object") {
        for (const k of ["taskId", "task_id", "id"]) {
          const v = (first as Record<string, unknown>)[k];
          if (typeof v === "string" && v) return v;
        }
      }
    }

    // 内容去重命中时 task_ids 为 null，已有任务号藏在 duplicate_files 里。
    // 对用户来说那就是他要的结果，直接复用——不让他卡在「文件已上传过」这条死路上。
    const duplicates = layer.duplicate_files;
    if (Array.isArray(duplicates) && duplicates.length > 0) {
      const first = duplicates[0] as Record<string, unknown>;
      const v = first.existing_task_id;
      if (typeof v === "string" && v) return v;
    }
  }
  return undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function pickMessage(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const p = payload as Record<string, unknown>;
  for (const key of ["message", "msg", "error", "detail"]) {
    const v = p[key];
    if (typeof v === "string" && v) return redactSecrets(v);
  }
  return undefined;
}

function describe(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err));
}

/**
 * 把文本里形如 API Key 的片段抹掉。
 *
 * 为什么需要它：Key 只该出现在 Authorization 头里。但错误信息是从服务端原样透传的，
 * 一旦后端（或网关/代理）把请求头回显进 message，这条 Key 就会跟着 Notice 显示在界面上、
 * 被用户截图发进群里、被粘贴进 issue——那就是一次「Key 上报」。
 * 插件这一侧能做的最稳的事：凡是往外抛的文案，先过一遍脱敏。
 */
const SECRET_RE = /sk-[A-Za-z0-9_-]{8,}/g;

export function redactSecrets(text: string): string {
  return text.replace(SECRET_RE, "sk-***");
}

/**
 * 轮询间隔用的延时。
 *
 * 实现搬到 timer.ts：那边只用 window.setTimeout（弹窗安全），
 * 也不再为了兼容 Node 去碰全局对象（目录扫描会报）。
 * Node 侧（单测 / 冒烟）由 tests/node-window.ts 装 window 垫片。
 */
export function sleep(ms: number): Promise<void> {
  return delay(ms);
}
