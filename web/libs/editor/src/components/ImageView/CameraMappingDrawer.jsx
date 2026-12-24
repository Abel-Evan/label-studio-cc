/**
 * Right-side drawer for the "机位映射" fork feature.
 *
 * Opened from the green-region context menu (ImageView.handleCameraMapping).
 * Occupies one third of the viewport width, slides in from the right, and
 * closes on overlay click / Escape.
 *
 * Content flow:
 * 1. fetch every project (`/api/projects/`) and keep those whose
 *    `camera_mapping_key` equals the current project's non-empty key; the
 *    current project is pinned first and badged (标识). An empty key disables
 *    camera mapping entirely for that project (the context-menu entry is hidden
 *    and the drawer refuses to load);
 * 2. resolve the current frame's `data.frame` value, then for each kept project
 *    show the image of the task whose `data.frame` equals it (cross-camera match);
 * 3. register all kept projects as cameras on a TrackPlayer instance
 *    (机位号 = 项目 id，标定内容 = 项目 description) for the mapping logic to use;
 * 4. each frame image is zoomable/draggable (ZoomableFrame); the mapped point
 *    marker lives inside the transformed layer so it stays on the right pixel.
 * 5. a number editor (editable + submit) shows next to the project title ONLY
 *    when the mapped point lands inside a person box whose result we can read —
 *    in-area with no matched box shows neither the editor nor the box.
 *
 *    Read/write symmetry is the core contract: a number is always written back to
 *    THE VERY OBJECT IT WAS READ FROM, never to a look-alike resolved server-side.
 *    For the CURRENT project (the task the editor is annotating) the authority is the
 *    in-memory region ImageView handed over — `region.number` (display value),
 *    `region.annotationId` (pk of the annotation being rendered), `region.id`
 *    (= cleanId, the id actually stored in result[]) and `region.numberInfo`
 *    (from_name/type/key of the exact result item holding the number). The write
 *    always targets an annotation's result[] — PATCH /api/annotations/<id>/ for the
 *    annotation being rendered (or the one whose box the mapped point hits on other
 *    cameras), POST /api/tasks/<id>/annotations when no annotation holds that region
 *    yet (including when the editor renders an unsaved prediction copy with no pk).
 *    Numbers may still be READ from predictions as a fallback (this fork's legacy
 *    carrier), but they are never WRITTEN there: predictions are untouched by
 *    submit. Out-of-area projects show neither the box nor the editor.
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MAP_H, MAP_W, RET, TrackPlayer } from "../../lbk_track_player";

const API_BASE = window.APP_SETTINGS?.hostname ?? "";

/**
 * seat_map 配置：
 *   true （默认）= 保持原有标定映射逻辑（映射红点 + 命中人物绿框）；
 *   false = 每个机位不显示红点，改为按「类型（区域标签）+ 号码（球衣号）」
 *           在各机位寻找同一球员并绘制绿框。
 * 值由后端注入 window.APP_SETTINGS.seat_map（环境变量 SEAT_MAP，默认 true），
 * 不在页面上提供配置入口。这里容错字符串/数字形态，缺省一律按 true 处理。
 */
const readSeatMapConfig = () => {
  const raw = typeof window !== "undefined" ? window.APP_SETTINGS?.seat_map : undefined;

  if (raw === false || raw === "false" || raw === 0 || raw === "0") return false;
  return true;
};

/**
 * DRF 的 SessionAuthentication 对 POST/PATCH 等 unsafe 方法强制校验 CSRF。
 * 编辑器自身的写接口（ml-interactive 等）都从 cookie 取 csrftoken 并放到
 * X-CSRFToken 头，这里保持一致，否则写请求会 403（读 GET 不需 token 故能成功，
 * 表现为“能显示但提交不保存”）。
 */
const getCsrfToken = () => {
  const match = document.cookie.split(";").find((c) => c.trim().startsWith("csrftoken="));

  return match ? match.trim().split("=")[1] : "";
};

const apiGet = async (path) => {
  const res = await fetch(`${API_BASE}${path}`, { credentials: "same-origin" });

  if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`);
  return res.json();
};

const apiPatch = async (path, body) => {
  const res = await fetch(`${API_BASE}${path}`, {
    method: "PATCH",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-CSRFToken": getCsrfToken() },
    body: JSON.stringify(body),
  });
  const text = await res.text();

  console.log("[camera-mapping] PATCH", { path, status: res.status, csrf: getCsrfToken() ? "present" : "MISSING", response: text.slice(0, 500) });
  if (!res.ok) throw new Error(`PATCH ${path} failed: ${res.status} ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const apiPost = async (path, body) => {
  const res = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-CSRFToken": getCsrfToken() },
    body: JSON.stringify(body),
  });
  const text = await res.text();

  console.log("[camera-mapping] POST", { path, status: res.status, csrf: getCsrfToken() ? "present" : "MISSING", response: text.slice(0, 500) });
  if (!res.ok) throw new Error(`POST ${path} failed: ${res.status} ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * Pick an image URL out of a task's data payload: the conventional `image`
 * key first, otherwise the first string value that looks like an image.
 * Relative LS media URLs (/data/upload/...) are resolved against the host.
 */
const extractImageUrl = (data) => {
  if (!data || typeof data !== "object") return null;

  const raw = data.image ?? Object.values(data).flat().find(
    (v) => typeof v === "string" && /\.(png|jpe?g|gif|webp|bmp|svg|tiff?)(\?.*)?$/i.test(v),
  );

  if (typeof raw !== "string" || !raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  return `${API_BASE}/${raw.replace(/^\//, "")}`;
};

/**
 * Cross-camera correspondence in this fork keys off task.data.frame:
 * one project = one camera, and the same physical frame carries the SAME `frame`
 * value across every camera's project. LS task ids are globally unique (a task
 * belongs to exactly one project), so an id can NEVER match across projects —
 * that's why we read the shared frame value from the current task, then ask each
 * project for the task whose data.frame equals it.
 */
const pickFrameValue = (taskData) => {
  if (!taskData || typeof taskData !== "object") return null;
  const value = taskData.frame;

  return value == null || value === "" ? null : value;
};

// the frame value of the task currently open in the editor
const fetchFrameValue = async (taskId) => {
  const task = await apiGet(`/api/tasks/${taskId}/`);

  return pickFrameValue(task?.data);
};

// the task in `projectId` whose data.frame === frameValue (Data Manager filter on data.frame).
// `fields=all` embeds each annotation's (and prediction's) full `result`, so the caller can
// locate the person box the mapped point falls into and read/edit its number — annotations
// first (they're the ONLY write target), with predictions as a read-only fallback.
const fetchFrameTask = async (projectId, frameValue) => {
  if (frameValue == null) return null;

  const query = encodeURIComponent(
    JSON.stringify({
      filters: {
        conjunction: "and",
        items: [
          {
            filter: "filter:tasks:data.frame",
            operator: "equal",
            type: typeof frameValue === "number" ? "Number" : "String",
            value: String(frameValue),
          },
        ],
      },
    }),
  );

  const page = await apiGet(`/api/tasks/?project=${projectId}&fields=all&page_size=1&query=${query}`);
  const task = Array.isArray(page?.tasks) ? page.tasks[0] : undefined;

  return task ?? null;
};

/**
 * 按 task id 精确取回当前项目正在标注的那个 task（同样用 fields=all 嵌入完整 result）。
 * 不能用 fetchFrameTask 解析当前项目：data.frame 在同一项目里可能不唯一，
 * 而它只取 page_size=1 的第一条，很容易拿到“另一个同帧 task”，
 * 表现为“提交成功但刷新后原值不变”（写到了别的 task 上）。
 */
const fetchTaskById = async (projectId, taskId) => {
  if (taskId == null) return null;

  const query = encodeURIComponent(
    JSON.stringify({
      filters: {
        conjunction: "and",
        items: [
          {
            filter: "filter:tasks:id",
            operator: "equal",
            type: "Number",
            value: String(taskId),
          },
        ],
      },
    }),
  );

  const page = await apiGet(`/api/tasks/?project=${projectId}&fields=all&page_size=1&query=${query}`);
  const task = Array.isArray(page?.tasks) ? page.tasks[0] : undefined;

  return task ?? null;
};

/**
 * 从一批（同一 region id 的）result 项里挑出矩形几何项：value 含有限的
 * x/y/width/height（百分比 0..100）。关键点只有 x/y，多边形有 points，均不匹配。
 */
// 坐标在本 fork 的结果里既可能是 number 也可能是字符串形态，用 typeof 严格判定
// 会把矩形项漏掉（→ 定位不到区域 → 写入退到别的对象上），故统一强制转数值再判。
const rectItemFromResults = (items) =>
  items.find((it) => {
    const v = it?.value;

    return (
      v &&
      Number.isFinite(Number(v.x)) &&
      Number.isFinite(Number(v.y)) &&
      Number.isFinite(Number(v.width)) &&
      Number.isFinite(Number(v.height))
    );
  }) ?? null;

/**
 * result 里存储的是基础 id（如 player_1），运行时 id 会拼上 "#<注解内部 id>"；
 * 任何与持久化 result[].id 做相等匹配前都要先去后缀。
 */
const baseRegionId = (id) => String(id ?? "").replace(/#.*/, "");

/**
 * 某个 result 项是否为号码项、号码存在哪个键上。
 * 与 ImageView 的 regionNumberInfo 保持同一判据：只正向看键名（有 number/text 就是号码项），
 * 绝不靠“有没有坐标”排除——本 fork 把人物框几何与号码存在同一个对象里
 * （value 同时有 x/y/width/height 与 number/text），排除坐标会把真正的号码项漏掉，
 * 导致定位不到 → 往 result 里另 push 一个新对象。
 */
const numberKeyOf = (it) => {
  const v = it?.value;

  if (!v) return null;
  if ("number" in v) return "number";
  if ("text" in v) return "text";
  return null;
};

/**
 * 在 result 里找指定区域的那个号码项。
 * 关键：不用对象引用相等定位（跨内存/API 两份数据时必失效），而是用
 * “区域 id + 控件名”定位；控件名来自读取时命中的项（hint），保证读写同一个项。
 */
const findNumberIdx = (result, regionId, hint) => {
  const list = result ?? [];
  const rid = baseRegionId(regionId);

  if (hint?.fromName != null) {
    const i = list.findIndex(
      (it) => baseRegionId(it?.id) === rid && it?.from_name === hint.fromName && numberKeyOf(it),
    );

    if (i >= 0) return i;
  }
  return list.findIndex((it) => baseRegionId(it?.id) === rid && numberKeyOf(it));
};

/**
 * 号码项：本 fork 把 per-region Number 以 textarea 形态存 value.text，也可能是标准
 * value.number。取第一个含这两个键之一、且非几何项的结果项，返回 {number, item, key}。
 * 传入 hint（ImageView 从内存区域带过来的控件名/键）时，优先命中同一个项。
 */
const numberFromResults = (items, hint) => {
  const list = items ?? [];
  const pick = (it) => {
    const k = numberKeyOf(it);

    if (!k) return null;
    const raw = Array.isArray(it.value[k]) ? it.value[k][0] : it.value[k];

    if (raw == null || raw === "") return null;
    return { number: String(raw), item: it, key: k };
  };

  // 1) 与读取时同一个控件项（fromName 一致，键也一致）
  if (hint?.fromName != null) {
    for (const it of list) {
      if (it?.from_name !== hint.fromName) continue;
      if (hint.key && numberKeyOf(it) !== hint.key) continue;
      const p = pick(it);

      if (p) return p;
    }
  }
  // 2) 退而求其次：任意一个有值的号码项
  for (const it of list) {
    const p = pick(it);

    if (p) return p;
  }
  return { number: "", item: null, key: null };
};

/**
 * 在一批 result 项（annotation 或 prediction 的 result）里找「包含映射点」的人物框：
 * 点 (px,py) 为图片百分比坐标。命中多个时取面积最小（最贴合）的框。
 * 返回 {itemId, regionId, rect, number, numItem, geoItem, result} 或 null
 * （result 为该批完整结果，提交时用于回写）。号码优先 value.number、回退 value.text。
 */
const matchItemAtPoint = (items, itemId, px, py) => {
  let best = null;
  const groups = new Map();

  for (const it of items ?? []) {
    const id = it?.id;

    if (!id) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(it);
  }
  for (const [id, group] of groups) {
    const geo = rectItemFromResults(group);

    if (!geo) continue;
    const { x, y, width, height } = geo.value;
    const inside = x <= px && px <= x + width && y <= py && py <= y + height;

    if (!inside) continue;
    const area = width * height;

    if (best && area >= best.area) continue;
    const { number, item } = numberFromResults(group);

    best = {
      itemId,
      regionId: id,
      rect: { x, y, width, height },
      number,
      numItem: item,
      geoItem: geo,
      result: items,
      area,
    };
  }
  return best;
};

/**
 * 在所有标注里找包含映射点的人物框（注解是 Update/Submit 按钮的落库形态，优先）。
 * 返回含 annotationId 的匹配项或 null。
 */
const matchAnnotationRegionAtPoint = (annotations, px, py) => {
  let best = null;

  for (const ann of annotations ?? []) {
    const m = matchItemAtPoint(ann?.result, ann?.id, px, py);

    if (m && (!best || m.area < best.area)) best = m;
  }
  return best;
};

/**
 * 在所有预测里找包含映射点的人物框（回退来源：本 fork 的历史号码存在 ML 预测上）。
 */
const matchRegionAtPoint = (predictions, px, py) => {
  let best = null;

  for (const pred of predictions ?? []) {
    const result = pred?.result;

    if (!Array.isArray(result) || !result.length) continue;
    const m = matchItemAtPoint(result, pred.id, px, py);

    if (m && (!best || m.area < best.area)) best = m;
  }
  return best;
};

/**
 * seat_map = false 时使用：在该机位的标注/预测里，按「类型（区域标签）+ 号码（球衣号）」
 * 寻找与源球员一致的区域，返回其矩形几何用于画绿框。
 *   - 类型 = 标签结果项里的标签值，与编辑器 region.labelName 同源（labeling.mainValue[0]）；
 *     本 fork 把标签存在几何项的 value 里（如 rectanglelabels），故按结果类型取值。
 *   - 号码 = 区域的 number/text 值，与 numberFromResults 同源。
 * 标注优先于预测；同一区域 id 同时出现在标注与预测时去重（以先扫描到的为准），避免重叠绿框。
 */
const LABEL_RESULT_TYPES = new Set([
  "labels",
  "rectanglelabels",
  "polygonlabels",
  "ellipselabels",
  "keypointlabels",
  "brushlabels",
  "timeserieslabels",
  "videovectorlabels",
]);

const labelFromResults = (items) => {
  for (const it of items ?? []) {
    const t = it?.type;
    const v = it?.value;

    if (!t || !v || !LABEL_RESULT_TYPES.has(t)) continue;
    const arr = v[t];

    if (Array.isArray(arr) && arr.length) return String(arr[0]);
  }
  return "";
};

const findMatchingRegions = (entry, srcLabel, srcNumber) => {
  const out = [];

  if (!srcLabel || !srcNumber) return out;
  const seen = new Set();
  // 返回与 matchItemAtPoint 同形状的匹配项（itemId/result/numItem/geoItem），
  // 使号码编辑器的提交路径（PATCH 命中注解 / 回写号码项）在 false 模式下同样可用
  const scan = (holders, source) => {
    for (const holder of holders ?? []) {
      const groups = new Map();

      for (const it of holder?.result ?? []) {
        const id = baseRegionId(it?.id);

        if (!id) continue;
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(it);
      }
      for (const [regionId, group] of groups) {
        if (seen.has(regionId)) continue;
        const geo = rectItemFromResults(group);

        if (!geo) continue;
        const label = labelFromResults(group);

        if (!label) continue;
        const { number, item } = numberFromResults(group);

        if (!number) continue;
        if (label.trim() !== srcLabel || number.trim() !== srcNumber) continue;
        seen.add(regionId);
        out.push({
          source,
          itemId: holder.id,
          regionId,
          rect: geo.value,
          number,
          numItem: item,
          geoItem: geo,
          result: holder.result,
          area: geo.value.width * geo.value.height,
          label,
        });
      }
    }
  };

  scan(entry.annotations, "annotation");
  scan(entry.predictions, "prediction");
  return out;
};

/**
 * 把 newStr 写进 result：命中已有号码项时改其值（text/number 一并写以兼容两种存储），
 * 区域无号码项时按本 fork 约定（name="number"）追加一个 textarea 项。
 */
const upsertNumberInResult = (result, matched, newStr, hint) => {
  // 按“区域 id + 控件名”定位，不用对象引用相等（那份 result 来自 API，与内存不同实例）
  const idx = findNumberIdx(result, matched.regionId, hint ?? { fromName: matched.numItem?.from_name });

  if (idx < 0) {
    // 确实还没有号码项：按读取命中项的控件名/类型追加一个，number 与 text 一并写入
    const asNum = Number(newStr);

    return [
      ...result,
      {
        id: baseRegionId(matched.regionId),
        from_name: hint?.fromName ?? matched.geoItem?.from_name ?? "number",
        to_name: hint?.toName ?? matched.geoItem?.to_name ?? "image",
        type: hint?.type ?? "textarea",
        value: { text: [newStr], number: Number.isNaN(asNum) ? newStr : asNum },
      },
    ];
  }
  const it = result[idx];
  const v = it.value ?? {};
  const asNum = Number(newStr);
  // 修改原来的号码对象：number 与 text 一并写入（本 fork 用 text 回显、number 存值），
  // 不再按已存在的键条件性地只写其一
  const nv = { ...v, text: [newStr], number: Number.isNaN(asNum) ? newStr : asNum };
  const next = result.slice();

  next[idx] = { ...it, value: nv };
  return next;
};

// 新建区域用的临时 id（与 LSF 同形式，避免与已有 id 碰撞）
const newRegionId = () => `cam_${Math.random().toString(36).slice(2, 10)}`;

const isRectValue = (v) =>
  !!v && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.width) && Number.isFinite(v.height);

/**
 * 从该机位已有结果列表（annotations 或 predictions，取项级 result）里取一个矩形模板
 * 和一个号码模板（用于手动新建区域时复用 to_name / from_name / 类型 / 标签值，
 * 使回写的区域能通过注解结果校验）。
 */
const findRegionTemplate = (sourceList) => {
  let geo = null;
  let num = null;

  for (const holder of sourceList ?? []) {
    for (const it of holder?.result ?? []) {
      const v = it?.value;

      if (!v) continue;
      if (!geo && isRectValue(v)) geo = it;
      else if (!num && ("number" in v || "text" in v)) num = it;
    }
  }
  return { geo, num };
};

/**
 * 在映射点周围构造一个手动人物区域（矩形 + 号码），几何参数尽量沿用模板项，
 * 仅替换坐标与号码值。默认框尺寸 8×12（百分比），按点位置钙制到画面内。
 */
const buildManualRegionItems = (pointPct, newStr, template) => {
  const W = 8;
  const H = 12;
  const x = Math.max(0, Math.min(100 - W, pointPct.x - W / 2));
  const y = Math.max(0, Math.min(100 - H, pointPct.y - H / 2));
  const id = newRegionId();
  const { geo, num } = template;
  const to_name = geo?.to_name ?? num?.to_name ?? "image";
  // 拷贝模板几何项里的标签字段（除坐标/旋转外），保证 rectanglelabels 等不丢
  const labelFields = geo
    ? Object.fromEntries(
        Object.entries(geo.value).filter(([k]) => !["x", "y", "width", "height", "rotation"].includes(k)),
      )
    : {};
  const rect = {
    id,
    from_name: geo?.from_name ?? "label",
    to_name,
    type: geo?.type ?? "rectanglelabels",
    value: { x, y, width: W, height: H, rotation: 0, ...labelFields },
  };
  const asNum = Number(newStr);
  const number = {
    id,
    from_name: num?.from_name ?? "number",
    to_name,
    type: num?.type ?? "textarea",
    // 与本 fork 一致：同时写 text（回显）与 number（主值），兼容两种读取
    value: { text: [newStr], number: Number.isNaN(asNum) ? newStr : asNum },
  };

  return { items: [rect, number], rect: { x, y, width: W, height: H }, id };
};

/**
 * 从机位任务里选出可回写的注解（与 Update 按钮 PATCH 的对象一致）：
 * 取首个非 skipped 注解；没有可用注解时返回 null → 提交走 Submit 语义新建。
 */
const pickAnnotation = (annotations) =>
  (annotations ?? []).find((a) => a?.id != null && a.was_cancelled !== true) ?? null;

/**
 * 按 pk 直接取回编辑器正在渲染的那条注解。
 * 任务列表接口（fields=all）返回的 annotations 可能不含这条（分页、被过滤、
 * 或刚由预测副本提交生成）；此时必须以 pk 为准，不能退回去猜“另一条同区域 id 的注解”。
 */
const fetchAnnotationById = async (annotationId) => {
  if (annotationId == null) return null;

  try {
    return await apiGet(`/api/annotations/${annotationId}/`);
  } catch (e) {
    console.warn("[camera-mapping] 按 pk 拉取注解失败", { annotationId, error: e });
    return null;
  }
};

/**
 * 按 region id 定位原有的号码项并直接修改它（同时写 number 和 text）；
 * 仅当该区域确实没有号码项时才追加一个（沿用读取命中项的 from_name / type）。
 */
const setNumberOnRegion = (result, rawRegionId, newStr, hint) => {
  const regionId = baseRegionId(rawRegionId);
  const idx = findNumberIdx(result, regionId, hint);

  if (idx >= 0) {
    // 修改原来的号码对象：number 与 text 一并写入，不新增对象
    const it = result[idx];
    const v = it.value ?? {};
    const asNum = Number(newStr);
    const nv = { ...v, text: [newStr], number: Number.isNaN(asNum) ? newStr : asNum };
    const next = result.slice();

    next[idx] = { ...it, value: nv };
    return next;
  }
  const geo = result.find((it) => baseRegionId(it?.id) === regionId && rectItemFromResults([it]));
  const asNum = Number(newStr);

  return [
    ...result,
    {
      id: regionId,
      from_name: hint?.fromName ?? geo?.from_name ?? "number",
      to_name: hint?.toName ?? geo?.to_name ?? "image",
      type: hint?.type ?? "textarea",
      value: { text: [newStr], number: Number.isNaN(asNum) ? newStr : asNum },
    },
  ];
};

/**
 * 按区域 id 在注解里定位人物框（当前项目专用）。
 * 抽屉是从某个区域右键打开的，那个区域属于编辑器渲染的那条注解；同一任务上往往
 * 还有别的注解（不同标注员 / 其他预测副本），按“映射点命中哪个框”或“首条注解”
 * 去写会落到别人的注解上，表现为“提交成功但原数据（编辑器里）不变”。
 * 因此这里是严格匹配：定位不到就返回 null，绝不回退到其它注解。
 */
const matchAnnotationRegionById = (annotations, rawRegionId, point, annotationId, hint) => {
  // result 里存的是基础 id（如 player_1），运行时 id 会拼上 "#<注解内部 id>"，故先去后缀
  const regionId = baseRegionId(rawRegionId);

  if (!regionId) return null;

  const collect = (list) => {
    const out = [];

    for (const ann of list ?? []) {
      const items = (ann?.result ?? []).filter((it) => baseRegionId(it?.id) === regionId);

      if (!items.length) continue;
      const geo = rectItemFromResults(items);

      if (!geo) continue;
      const { number, item } = numberFromResults(items, hint);

      out.push({
        itemId: ann.id,
        regionId,
        rect: geo.value,
        number,
        numItem: item,
        geoItem: geo,
        result: ann.result,
        area: geo.value.width * geo.value.height,
      });
    }
    return out;
  };

  // 严格：没有 pk（编辑器渲染的是未落库的预测副本）或该 pk 的注解里没有这个区域
  // → 注解侧压根不存在“读到的那个位置”，返回 null 由调用方只写预测。
  if (annotationId == null) return null;
  const pool = collect((annotations ?? []).filter((a) => Number(a?.id) === Number(annotationId)));

  if (!pool.length) return null;
  // 同一条注解里可能有多份同基础 id 的项：优先映射点落在框内的那个
  if (point) {
    const hit = pool.find((c) => {
      const { x, y, width, height } = c.rect;

      return x <= point.x && point.x <= x + width && y <= point.y && point.y <= y + height;
    });

    if (hit) return hit;
  }
  return pool[0];
};

/** 机位映射分组键：项目 camera_mapping_key 去空白；空字符串表示该项目未开启机位映射 */
const normalizeMappingKey = (value) => String(value ?? "").trim();

const overlayStyle = {
  position: "fixed",
  inset: 0,
  zIndex: 2147483646, // one below the context menu's ceiling, above every in-app layer
  background: "rgba(0, 0, 0, 0.1)",
};

const drawerStyle = (visible) => ({
  position: "fixed",
  top: 0,
  right: 0,
  height: "100vh",
  // one third of the screen, as required
  width: "33.333vw",
  minWidth: 320, // keep the content usable on narrow windows
  zIndex: 2147483646,
  background: "#fff",
  boxShadow: "-4px 0 16px rgba(0, 0, 0, 0.15)",
  display: "flex",
  flexDirection: "column",
  transform: visible ? "translateX(0)" : "translateX(100%)",
  transition: "transform 0.25s ease",
});

const headerStyle = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  padding: "12px 16px",
  borderBottom: "1px solid rgba(0, 0, 0, 0.1)",
  flexShrink: 0,
};

const titleStyle = { fontSize: 15, fontWeight: 600, color: "rgba(0, 0, 0, 0.88)" };

const closeBtnStyle = {
  border: "none",
  background: "transparent",
  fontSize: 18,
  lineHeight: 1,
  cursor: "pointer",
  color: "rgba(0, 0, 0, 0.45)",
  padding: 4,
};

const bodyStyle = { padding: 16, overflowY: "auto", flex: 1 };

const cardStyle = {
  marginBottom: 12,
  border: "1px solid rgba(0, 0, 0, 0.1)",
  borderRadius: 6,
  background: "#fff",
  overflow: "hidden", // 图片直接贴到卡片边缘，裁切圆角
};

const cardHeaderStyle = { display: "flex", alignItems: "center", gap: 8, padding: "10px 12px 2px" };

const cardTitleStyle = { fontSize: 14, fontWeight: 600, color: "rgba(0, 0, 0, 0.88)", flex: 1, minWidth: 0 };

// 号码编辑区：位于项目名右侧。紧凑一行：输入框 + 提交按钮 + 状态。
const numberEditorStyle = { display: "flex", alignItems: "center", gap: 4, flexShrink: 0 };

const numberInputStyle = {
  width: 56,
  fontSize: 13,
  padding: "2px 6px",
  border: "1px solid rgba(0, 0, 0, 0.15)",
  borderRadius: 4,
  color: "rgba(0, 0, 0, 0.88)",
  textAlign: "center",
};

const numberSubmitBtnStyle = {
  border: "1px solid #52c41a",
  background: "#f6ffed",
  color: "#389e0d",
  borderRadius: 4,
  fontSize: 12,
  lineHeight: "20px",
  padding: "0 8px",
  cursor: "pointer",
};

const numberStatusStyle = (kind) => ({
  fontSize: 11,
  // 预留宽度避免提交状态切换时布局抖动
  minWidth: 34,
  color: kind === "error" ? "#cf1322" : kind === "ok" ? "#389e0d" : "rgba(0, 0, 0, 0.45)",
});

const currentProjectBadgeStyle = {
  flexShrink: 0,
  fontSize: 12,
  fontWeight: 500,
  color: "#d46b08",
  background: "#fff7e6",
  border: "1px solid #ffd591",
  borderRadius: 4,
  padding: "0 6px",
  lineHeight: "20px",
};

// 样式同「当前项目」徽标，仅配色改为红色以表达警告：映射点不存在或算出但超出该机位画面区域
const outOfAreaBadgeStyle = {
  ...currentProjectBadgeStyle,
  color: "#cf1322",
  background: "#fff1f0",
  border: "1px solid #ffa39e",
};

const metaTextStyle = { fontSize: 12, color: "rgba(0, 0, 0, 0.45)", marginBottom: 8, padding: "0 12px" };

const imageStyle = {
  display: "block",
  width: "100%", // 撑满卡片宽度，高度按原比例自动缩放（不再用 maxHeight+contain 收窄）
  background: "rgba(0, 0, 0, 0.02)",
};

const placeholderStyle = {
  margin: "0 12px 12px",
  padding: "24px 8px",
  textAlign: "center",
  fontSize: 12,
  color: "rgba(0, 0, 0, 0.35)",
  background: "rgba(0, 0, 0, 0.02)",
  border: "1px dashed rgba(0, 0, 0, 0.12)",
  borderRadius: 4,
};

const statusTextStyle = { padding: "24px 8px", textAlign: "center", fontSize: 13, color: "rgba(0, 0, 0, 0.45)" };

// 映射落点红点。不在被缩放的图层内部，而是放在裁剪层（stage）里用 JS 算出屏幕坐标：
// 图片盒 = stage 尺寸，点 (fx, fy) → stage 坐标 = offset + fx * stageSize * zoom。
// 这样红点永远按原生 1:1 光栅化（尺寸/边框均为整数），放大后不会变形、不会发虚。
const dotStyle = (x, y, zoom, offset, stage) => ({
  position: "absolute",
  left: offset.x + (x / MAP_W) * stage.w * zoom,
  top: offset.y + (y / MAP_H) * stage.h * zoom,
  width: 12,
  height: 12,
  marginLeft: -6,
  marginTop: -6,
  borderRadius: "50%",
  background: "red",
  border: "2px solid #fff",
  boxShadow: "0 0 4px rgba(0, 0, 0, 0.5)",
  pointerEvents: "none",
  zIndex: 1,
});

// 命中映射点的人物框（绿色矩形）。与红点同在裁剪层（stage）内用屏幕坐标绘制：
// 框的百分比几何 (x,y,w,h) → stage 坐标 = offset + (pct/100) * stageSize * zoom，
// 随缩放/平移贴住图片上的同一个物理框。
const boxStyle = (rect, zoom, offset, stage) => ({
  position: "absolute",
  left: offset.x + (rect.x / 100) * stage.w * zoom,
  top: offset.y + (rect.y / 100) * stage.h * zoom,
  width: (rect.width / 100) * stage.w * zoom,
  height: (rect.height / 100) * stage.h * zoom,
  boxSizing: "border-box",
  border: "2px solid #52c41a",
  background: "rgba(82, 196, 26, 0.12)",
  pointerEvents: "none",
  zIndex: 1,
});

/**
 * TrackPlayer 算出的映射点是否真正落在该机位画面内：
 * ret === OK 且像素坐标在地图坐标系 [0,MAP_W]×[0,MAP_H] 之内。
 * 注意：ret === OK 但坐标越界（落在画面外）同样算「不在区域内」。
 */
const mappingInArea = (mapping) =>
  !!mapping &&
  mapping.ret === RET.OK &&
  Number.isFinite(mapping.x) &&
  Number.isFinite(mapping.y) &&
  mapping.x >= 0 &&
  mapping.x <= MAP_W &&
  mapping.y >= 0 &&
  mapping.y <= MAP_H;

const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
// false = 图片上直接滚轮即放大；true = 按住 Ctrl/⌘ 才放大，普通滚轮留给抽屉上下滚动
const ZOOM_REQUIRES_MODIFIER = false;

const frameStageStyle = (dragging) => ({
  position: "relative",
  overflow: "hidden",
  cursor: dragging ? "grabbing" : "grab",
  touchAction: "none", // 让 pointer 拖拽在触控板/触摸屏上不被浏览器手势抢走
  userSelect: "none", // 拖动时不选中卡片文字
  background: "rgba(0, 0, 0, 0.02)",
});

// 被缩放/平移的那一层：只包图片。willChange 仅在交互期间开启，
// 静止时让浏览器按最终缩放比例重新光栅化，图片不会停留在低清纹理上
const frameLayerStyle = (zoom, offset, active) => ({
  position: "relative",
  transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
  transformOrigin: "0 0",
  willChange: active ? "transform" : "auto",
});

const zoomControlsStyle = {
  position: "absolute",
  right: 8,
  top: 8,
  display: "flex",
  alignItems: "center",
  gap: 4,
  zIndex: 1, // 处于被缩放层之外，不随图片放大
};

const zoomBtnStyle = {
  border: "1px solid rgba(0, 0, 0, 0.15)",
  background: "rgba(255, 255, 255, 0.92)",
  borderRadius: 4,
  width: 24,
  height: 24,
  lineHeight: "22px",
  fontSize: 14,
  cursor: "pointer",
  color: "rgba(0, 0, 0, 0.65)",
  padding: 0,
};

const zoomBadgeStyle = {
  fontSize: 11,
  color: "rgba(0, 0, 0, 0.6)",
  background: "rgba(255, 255, 255, 0.92)",
  border: "1px solid rgba(0, 0, 0, 0.08)",
  borderRadius: 4,
  padding: "0 6px",
  lineHeight: "22px",
};

const zoomHintStyle = {
  position: "absolute",
  left: 8,
  bottom: 8,
  zIndex: 1,
  fontSize: 11,
  color: "rgba(255, 255, 255, 0.9)",
  background: "rgba(0, 0, 0, 0.45)",
  borderRadius: 4,
  padding: "2px 6px",
  pointerEvents: "none",
};

/**
 * 可局部放大/拖动的图片容器。renderOverlay( zoom, offset, stageSize ) 产出的覆盖层
 * （映射红点）作为 stage 的直接子元素，用当前变换自行算出屏幕坐标：既保证贴住图片
 * 上同一个物理点，又不受图片纹理放大影响（始终 1:1 光栅化）。
 */
const ZoomableFrame = ({ src, alt, renderOverlay }) => {
  const stageRef = useRef(null);
  const [zoom, setZoom] = useState(MIN_ZOOM);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  // stage 尺寸（= 图片盒尺寸）：红点百分比坐标换算屏幕像素需要它
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 });
  // 原生 wheel 监听与指针拖拽需要读到最新值，用 ref 镜像一份避开闭包陈状态
  const zoomRef = useRef(MIN_ZOOM);
  const offsetRef = useRef({ x: 0, y: 0 });
  const dragRef = useRef(null);

  // 平移量上限：放大后图片边缘不能离开视口（留出空白）
  const clampOffset = (nextZoom, nextOffset) => {
    const stage = stageRef.current;

    if (!stage) return nextOffset;
    return {
      x: Math.min(0, Math.max(stage.clientWidth * (1 - nextZoom), nextOffset.x)),
      y: Math.min(0, Math.max(stage.clientHeight * (1 - nextZoom), nextOffset.y)),
    };
  };

  const commit = (nextZoom, nextOffset) => {
    zoomRef.current = nextZoom;
    offsetRef.current = nextOffset;
    setZoom(nextZoom);
    setOffset(nextOffset);
  };

  // 以 pivot（client 坐标）为不动点缩放：缩放前后鼠标下的图像点保持不动
  const applyZoom = (nextZoom, pivot) => {
    const stage = stageRef.current;
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, nextZoom));

    if (!stage) {
      commit(z, { x: 0, y: 0 });
      return;
    }
    const rect = stage.getBoundingClientRect();
    const px = pivot ? pivot.x - rect.left : rect.width / 2;
    const py = pivot ? pivot.y - rect.top : rect.height / 2;
    const ratio = z / zoomRef.current;
    const raw = { x: px - (px - offsetRef.current.x) * ratio, y: py - (py - offsetRef.current.y) * ratio };

    commit(z, clampOffset(z, raw));
  };

  const resetZoom = () => commit(MIN_ZOOM, { x: 0, y: 0 });

  useEffect(() => {
    const stage = stageRef.current;

    if (!stage) return undefined;
    const onWheel = (e) => {
      if (ZOOM_REQUIRES_MODIFIER && !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault(); // React 的 onWheel 是 passive 监听，必须用原生监听才能阻止抽屉滚动
      applyZoom(zoomRef.current * Math.exp(-e.deltaY * 0.0015), { x: e.clientX, y: e.clientY });
    };

    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, []);

  // 跟踪 stage 尺寸：图片加载完成、抽屉宽度变化时重新测量，红点落位才不会偏
  useEffect(() => {
    const stage = stageRef.current;

    if (!stage || typeof ResizeObserver === "undefined") return undefined;
    const measure = () => setStageSize({ w: stage.clientWidth, h: stage.clientHeight });
    const observer = new ResizeObserver(measure);

    observer.observe(stage);
    measure();
    return () => observer.disconnect();
  }, []);

  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    dragRef.current = { startX: e.clientX, startY: e.clientY, origin: offsetRef.current };
    setDragging(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e) => {
    const drag = dragRef.current;

    if (!drag) return;
    const raw = {
      x: drag.origin.x + (e.clientX - drag.startX),
      y: drag.origin.y + (e.clientY - drag.startY),
    };

    commit(zoomRef.current, clampOffset(zoomRef.current, raw));
  };

  const endDrag = () => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
  };

  // 图片尺寸变化（首次加载完成）后重新测量 + 限幅，避免红点/画面落在可视区外
  const handleImageLoad = () => {
    const stage = stageRef.current;

    if (stage) setStageSize({ w: stage.clientWidth, h: stage.clientHeight });
    commit(zoomRef.current, clampOffset(zoomRef.current, offsetRef.current));
  };

  return (
    <div
      ref={stageRef}
      style={frameStageStyle(dragging)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={resetZoom}
    >
      <div style={frameLayerStyle(zoom, offset, dragging)}>
        <img src={src} alt={alt} style={imageStyle} onLoad={handleImageLoad} draggable={false} />
      </div>
      {renderOverlay ? renderOverlay(zoom, offset, stageSize) : null}
      <div
        style={zoomControlsStyle}
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <button type="button" style={zoomBtnStyle} title="缩小" onClick={() => applyZoom(zoomRef.current / 1.4)}>
          −
        </button>
        <span style={zoomBadgeStyle}>{Math.round(zoom * 100)}%</span>
        <button type="button" style={zoomBtnStyle} title="放大" onClick={() => applyZoom(zoomRef.current * 1.4)}>
          +
        </button>
        <button type="button" style={zoomBtnStyle} title="复位" onClick={resetZoom}>
          ⟲
        </button>
      </div>
      {zoom > MIN_ZOOM ? null : <div style={zoomHintStyle}>滚轮放大 · 拖动平移 · 双击复位</div>}
    </div>
  );
};

/**
 * 项目名旁的号码编辑器：可修改的号码输入框 + 提交按钮 + 行内状态。
 * 本地 state 保存输入值（避免整列重渲染）；提交成功后回写 entries 中的号码。
 * onsubmit 由外层提供，返回 Promise；失败时抛错。
 */
const NumberEditor = ({ initial, projectId, onSubmit }) => {
  const [value, setValue] = useState(initial ?? "");
  const [status, setStatus] = useState({ kind: "idle", text: "" });
  const [busy, setBusy] = useState(false);

  const handleSubmit = async () => {
    const next = value.trim();

    if (!next) {
      setStatus({ kind: "error", text: "为空" });
      return;
    }
    if (next === String(initial ?? "")) return;
    setBusy(true);
    setStatus({ kind: "pending", text: "提交中" });
    try {
      await onSubmit(next);
      setStatus({ kind: "ok", text: "已保存" });
    } catch (e) {
      setStatus({ kind: "error", text: "失败" });
      console.error("[camera-mapping] submit number failed", { projectId, error: e });
    } finally {
      setBusy(false);
    }
  };

  return (
    <span style={numberEditorStyle} data-testid={`camera-mapping-number-editor-${projectId}`}>
      <input
        type="text"
        inputMode="numeric"
        style={numberInputStyle}
        value={value}
        aria-label="号码"
        onChange={(e) => {
          setValue(e.target.value);
          if (status.kind !== "idle") setStatus({ kind: "idle", text: "" });
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            handleSubmit();
          }
        }}
        onPointerDown={(e) => e.stopPropagation()}
      />
      <button
        type="button"
        style={numberSubmitBtnStyle}
        disabled={busy}
        title="提交修改后的号码"
        onClick={handleSubmit}
        onPointerDown={(e) => e.stopPropagation()}
        data-testid={`camera-mapping-number-submit-${projectId}`}
      >
        提交
      </button>
      {status.text ? <span style={numberStatusStyle(status.kind)}>{status.text}</span> : null}
    </span>
  );
};

/**
 * @param data {{
 *   projectId: string|null,
 *   taskId: number|string|null,
 *   region: { id: string, labelName: string|null, bbox: number[]|null, bboxCoords: object|null },
 * }} context resolved at right-click time; see ImageView.handleCameraMapping
 */
export const CameraMappingDrawer = ({ data, onClose }) => {
  // flip on the next frame so the first paint is still off-screen -> CSS transition slides in
  const [visible, setVisible] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  // [{ project, image, annotations, predictions, mapping, matched, predictionMatched }] —
  // projects with frame image, mapped green-box point, and (when the point lands inside a
  // person box) the matched annotation region + number; predictionMatched is the fallback read-only source
  const [entries, setEntries] = useState([]);
  // 当前项目的机位映射分组键（camera_mapping_key）；null = 未开启机位映射
  const [mappingKey, setMappingKey] = useState(null);
  // 当前正在标注 task 的帧号（data.frame），头部概览展示用
  const [frameValue, setFrameValue] = useState(null);
  // TrackPlayer instance: cameras are registered from the filtered project list
  // (cam id = project id, calibration text = project description)
  const playerRef = useRef(null);
  const [cameraCount, setCameraCount] = useState(null);

  useEffect(() => {
    const raf = requestAnimationFrame(() => setVisible(true));

    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === "Escape") onClose();
    };

    window.addEventListener("keydown", handleKeyDown);

    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const { projectId, taskId, region } = data ?? {};
  const seatMap = readSeatMapConfig();

  useEffect(() => {
    let cancelled = false;

    (async () => {
      setLoading(true);
      setError(null);
      try {
        const listData = await apiGet("/api/projects/?page_size=30");
        const all = listData.results ?? [];
        const currentId = Number(projectId);
        const currentProject = all.find((p) => p.id === currentId);
        const currentKey = normalizeMappingKey(currentProject?.camera_mapping_key);

        // 当前项目未配置机位映射分组键：禁止使用机位映射
        if (!currentKey) {
          if (cancelled) return;
          setEntries([]);
          setFrameValue(null);
          setMappingKey(null);
          setCameraCount(null);
          setError("当前项目未开启机位映射（camera_mapping_key 为空）");
          setLoading(false);
          return;
        }

        // 只保留 camera_mapping_key 与当前项目相同的其他项目（同场景的其他机位）。
        // 当前项目始终保留并置顶，方便与源机位对照
        const others = all.filter(
          (p) => p.id !== currentId && normalizeMappingKey(p.camera_mapping_key) === currentKey,
        );
        const projects = currentProject ? [currentProject, ...others] : others;

        // shared frame key read from the task currently open; every project is matched on it
        const frameValue = taskId == null ? null : await fetchFrameValue(taskId).catch(() => null);

        const resolved = await Promise.all(
          projects.map(async (p) => {
            // 当前项目：直接用编辑器正在标注的 task，不走帧匹配（帧值同项目内可能不唯一）；
            // 拿不到时才回退到帧匹配
            const task =
              p.id === currentId && taskId != null
                ? await fetchTaskById(p.id, taskId)
                    .catch(() => null)
                    .then((t) => t ?? fetchFrameTask(p.id, frameValue).catch(() => null))
                : frameValue == null
                  ? null
                  : await fetchFrameTask(p.id, frameValue).catch(() => null);

            return {
              project: p,
              taskId: task?.id ?? null,
              // 帧号从 task data.frame 读取（跨机位同帧同值）；拿不到时为空
              frame: pickFrameValue(task?.data),
              image: task ? extractImageUrl(task.data) : null,
              annotations: Array.isArray(task?.annotations) ? task.annotations : [],
              predictions: Array.isArray(task?.predictions) ? task.predictions : [],
            };
          }),
        );

        // 当前项目解析出的 task 必须就是编辑器正在标注的那个，否则写入会落到别的 task 上
        const currentEntry = resolved.find((r) => r.project.id === currentId);

        if (currentEntry && taskId != null && Number(currentEntry.taskId) !== Number(taskId)) {
          console.warn("[camera-mapping] 当前项目的 task 解析不一致，写入会落到错误的 task", {
            editorTaskId: taskId,
            resolvedTaskId: currentEntry.taskId,
          });
        }
        // 遍历出的项目全部注册为机位：loadCameras 内部逐个调用 addCamera。
        // 当前项目已在列表里（= 源机位），缺了它 cams.get 找不到源相机，映射全部 ret=-1。
        // 两种模式都注册机位，以便用机位参数计算映射位置并在图上展示。
        if (!playerRef.current) playerRef.current = new TrackPlayer();
        const registered = await playerRef.current.loadCameras(projects);

        // 源像素：绿框底部中心点（bboxCoords 是 0..100 百分比，换算到 3840x2160 地图坐标系）
        const bbox = region?.bboxCoords;

        const srcCamId = currentId;
        const srcX = bbox ? ((bbox.left + bbox.right) / 2 / 100) * MAP_W : null;
        const srcY = bbox ? (bbox.bottom / 100) * MAP_H : null;
        const pct = { x: srcX == null ? null : srcX / MAP_W, y: srcY == null ? null : srcY / MAP_H };
        const mapToCamera = (targetCamId) => {
          if (srcX == null || !Number.isFinite(srcCamId)) return { ret: RET.NO_CAMERA, x: null, y: null };

          return playerRef.current.mapPixelBetweenCams(srcCamId, srcX, srcY, Number(targetCamId));
        };
        let mapped;
        if (seatMap) {
          // 遍历每个项目（目标机位号 = 项目 id）做像素映射，结果挂到对应卡片上
          // 日志里的坐标统一换算成百分比小数（0..1，像素 / 地图尺寸），便于直接落库/回显
          mapped = resolved.map((entry) => {
          if (srcX == null || !Number.isFinite(srcCamId)) return { ...entry, mapping: null, matched: null };
          const mapping = playerRef.current.mapPixelBetweenCams(srcCamId, srcX, srcY, Number(entry.project.id));
          const ok = mapping.ret === RET.OK;

          console.log("[camera-mapping] mapPixelBetweenCams", {
            srcCamId,
            src: pct,
            dstCamId: entry.project.id,
            ret: mapping.ret,
            x: ok ? mapping.x / MAP_W : null,
            y: ok ? mapping.y / MAP_H : null,
          });
          // 映射点落在该机位画面内时：annotations 与 predictions 各自独立命中一次。
          // - matched（标注）：作为 Update/Submit 的写入目标；
          // - predictionMatched（预测）：本 fork 的历史号码来源，供读数。
          // 两者都算，避免“标注有框但号码为空”时不再读取预测号码。
          let matched = null;
          let predictionMatched = null;
          const isCurrentTask = Number(entry.taskId) === Number(taskId);
          // 读回来的那个号码项的“身份”（控件名/类型/键），写回时销定同一个项
          const numberHint = isCurrentTask ? region?.numberInfo ?? null : null;

          if (mappingInArea(mapping)) {
            const pointX = (mapping.x / MAP_W) * 100;
            const pointY = (mapping.y / MAP_H) * 100;

            predictionMatched = matchRegionAtPoint(entry.predictions, pointX, pointY);
            if (isCurrentTask) {
              // 当前项目：只在编辑器渲染的那条注解（region.annotationId）里按区域 id 定位，
              // 定位不到就是 null（不回退到“按点命中别人的注解”）
              matched = matchAnnotationRegionById(
                entry.annotations,
                region?.id,
                { x: pointX, y: pointY },
                region?.annotationId,
                numberHint,
              );
            } else {
              matched = matchAnnotationRegionAtPoint(entry.annotations, pointX, pointY);
            }
          }
          // 当前项目这张卡的号码：直接取右键区域在内存里的实时值，
          // 保证抽屉默认值 == 画布标签 == 左下角 Number 框；服务端另一条注解
          // 或预测里的旧值不能盖掉用户眼前看到的值
          const numberOverride = isCurrentTask ? region?.number || null : null;
          // 号码读取：标注里有就用标注的，否则回退预测的（命中计算兼容 annotations + predictions）
          const resolvedNumber = numberOverride || matched?.number || predictionMatched?.number || "";
          const hit = matched ?? predictionMatched;

          console.log("[camera-mapping] matched result", {
            camId: entry.project.id,
            inArea: mappingInArea(mapping),
            // 写入目标所在的 task：当前项目必须与编辑器 taskId 一致
            editorTaskId: taskId ?? null,
            entryTaskId: entry.taskId ?? null,
            // 右键区域在内存里的实时号码与编辑器渲染的注解 pk（权威基准）
            liveRegionNumber: region?.number || null,
            liveAnnotationId: region?.annotationId ?? null,
            annotationNumber: matched?.number ?? null,
            predictionNumber: predictionMatched?.number ?? null,
            number: resolvedNumber || null,
            source: numberOverride
              ? "live-region"
              : matched?.number
                ? "annotation"
                : predictionMatched?.number
                  ? "prediction"
                  : hit
                    ? "box-only(no-number)"
                    : null,
            regionId: hit?.regionId ?? null,
            // 写入目标：注解 id + 定位方式（by-annotation-pk = 精确命中编辑器渲染的那条）
            annotationId: matched?.itemId ?? null,
            regionMatch:
              isCurrentTask
                ? matched
                  ? "by-annotation-pk"
                  : region?.annotationId
                    ? "pk-annotation-without-region"
                    : "live-prediction-copy(no-annotation-pk)"
                : "by-point",
            rect: hit?.rect ?? null,
            result: hit?.result ?? null,
          });

          return { ...entry, mapping, matched, predictionMatched, numberOverride, numberHint };
        });
        } else {
          // seat_map = false：不走标定映射、不显示红点；按「类型 + 号码」在各机位
          // 寻找同一球员并画绿框（类型 = 区域标签 labelName，号码 = 球衣号 number）。
          const srcLabel = (region?.labelName ?? "").trim();
          const srcNumber = (region?.number ?? "").trim();

          mapped = resolved.map((entry) => {
            const crossMatches = findMatchingRegions(entry, srcLabel, srcNumber);
            const isCurrentTask = Number(entry.taskId) === Number(taskId);
            const numberHint = isCurrentTask ? region?.numberInfo ?? null : null;
            // 当前项目仍以编辑器渲染的那条注解为权威写入目标（与 true 模式同契约）；
            // 其余机位取标注侧匹配作为写入目标，预测侧匹配仅供读数回退
            const matched = isCurrentTask
              ? matchAnnotationRegionById(entry.annotations, region?.id, null, region?.annotationId, numberHint)
              : crossMatches.find((m) => m.source === "annotation") ?? null;
            const predictionMatched = crossMatches.find((m) => m.source === "prediction") ?? null;
            // 该模式仍用机位参数计算映射位置，用于在图片上显示位置点并与绿框连线
            const mapping = mapToCamera(entry.project.id);

            return {
              ...entry,
              mapping,
              matched,
              predictionMatched,
              crossMatches,
              numberOverride: isCurrentTask ? region?.number || null : null,
              numberHint,
            };
          });
        }

        if (cancelled) return;
        if (seatMap) {
          console.log("[camera-mapping] done", {
          srcCamId,
          srcPercent: pct,
          cameraMappingKey: currentKey,
          projectCount: projects.length,
          registeredCameras: registered,
          targets: mapped.map((m) => ({
            camId: m.project.id,
            ret: m.mapping?.ret ?? "skipped",
            x: m.mapping?.ret === RET.OK ? m.mapping.x / MAP_W : null,
            y: m.mapping?.ret === RET.OK ? m.mapping.y / MAP_H : null,
          })),
          });
        }
        setEntries(mapped);
        setFrameValue(frameValue);
        setMappingKey(currentKey);
        setCameraCount(registered);
        setLoading(false);
      } catch (e) {
        if (cancelled) return;
        setError(String(e?.message ?? e));
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [projectId, taskId, region]);

  // 提交修改后的号码：只写 annotations，预测不再回写（号码写进 annotations 里对应
  // 区域的 result 项）：
  // 1) 当前项目（= 右键打开抽屉的那个 task）走“权威路径”：卡片里的值读自内存中那个
  //    区域，写回目标由该区域自身决定（region.annotationId + region.id +
  //    region.numberInfo），只 PATCH 那条注解，在其 result 里按区域 id + 控件名定位
  //    号码项；没有 pk（编辑器渲染的是未落库的预测副本）或按 pk 取不到注解时，
  //    POST 新建一条包含该区域的注解。
  // 2) 其他机位：映射点命中注解框 → PATCH 该注解；无命中框但有注解 → 在首条注解里
  //    追加「矩形 + 号码」区域；完全没有注解 → POST 新建。
  //    号码读自预测（matched 为空而 predictionMatched 有值）时同样写进注解侧，
  //    命中框时更新那个框所在注解的号码项，否则落在首条注解上。
  const submitNumber = async (entry, newStr) => {
    const { project, matched, predictionMatched, mapping, annotations, taskId } = entry;
    // 当前项目必须用编辑器自己的 taskId 判定（entry.taskId 是抽屉解析出的写入目标）
    const editorTaskId = data?.taskId ?? null;
    const isCurrentTask = editorTaskId != null && Number(taskId) === Number(editorTaskId);
    // 权威基准：读自哪个区域、哪一条注解、哪一个控件项，写回就销定到同一个
    const liveRegionId = isCurrentTask ? baseRegionId(region?.id) : null;
    const liveAnnotationId = isCurrentTask ? region?.annotationId ?? null : null;
    const hint = isCurrentTask ? entry.numberHint ?? region?.numberInfo ?? null : null;
    // seat_map = false 时无映射点：新建区域的落点改用命中框底部中心（该机位画面坐标）；
    // 当前项目没有命中框时用源绿框（源机位即当前机位，坐标同空间）
    const bboxCoords = region?.bboxCoords;
    const pointRect =
      matched?.rect ??
      predictionMatched?.rect ??
      (isCurrentTask && bboxCoords
        ? {
            x: bboxCoords.left,
            y: bboxCoords.top,
            width: bboxCoords.right - bboxCoords.left,
            height: bboxCoords.bottom - bboxCoords.top,
          }
        : null);
    const pointPct = mapping
      ? { x: (mapping.x / MAP_W) * 100, y: (mapping.y / MAP_H) * 100 }
      : { x: pointRect.x + pointRect.width / 2, y: pointRect.y + pointRect.height };
    const annotation = pickAnnotation(annotations);
    // 手动新建区域时的模板（to_name/from_name/类型/标签值）：优先来自主来源（标注），
    // 无标注时沿用预测模板形状，预测也没有则用 buildManualRegionItems 的默认值
    const template = findRegionTemplate(matched ? annotations : predictionMatched ? entry.predictions : annotations);
    let target = matched ?? null;
    let nextResult;
    let annotationId = target?.itemId ?? null;

    if (isCurrentTask) {
      if (liveAnnotationId != null) {
        // 已落库注解：以服务端最新的那条 result 为准，在其内部按区域 id + 控件名写回
        const ann =
          (annotations ?? []).find((a) => Number(a?.id) === Number(liveAnnotationId)) ??
          (await fetchAnnotationById(liveAnnotationId));
        const base = Array.isArray(ann?.result) ? ann.result : null;

        if (base) {
          // 区域在那条注解里 → 改它自己的号码项；不在（用户刚画、未提交）→ 同一条注解里追加
          const hasRegion = base.some((it) => baseRegionId(it?.id) === liveRegionId);
          const { items, rect, id } = buildManualRegionItems(pointPct, newStr, findRegionTemplate(annotations));

          nextResult = hasRegion ? setNumberOnRegion(base, liveRegionId, newStr, hint) : [...base, ...items];
          annotationId = liveAnnotationId;
          target = {
            itemId: liveAnnotationId,
            regionId: hasRegion ? liveRegionId : id,
            rect: hasRegion ? target?.rect ?? rect : rect,
            number: newStr,
            result: nextResult,
          };
        } else {
          // 按 pk 拿不到注解 → 新建一条注解，不碰别人的
          const { items, rect, id } = buildManualRegionItems(pointPct, newStr, findRegionTemplate(annotations));

          nextResult = items;
          target = { itemId: null, regionId: id, rect, number: newStr, result: items, isNew: true };
        }
      } else {
        // 编辑器渲染的是未落库的预测副本：注解侧没有这个区域 → POST 新建一条注解，
        // 把号码落到 annotations 里（刷新后编辑器会优先渲染已落库注解）
        const { items, rect, id } = buildManualRegionItems(pointPct, newStr, findRegionTemplate(annotations));

        nextResult = items;
        target = { itemId: null, regionId: id, rect, number: newStr, result: items, isNew: true };
        console.log("[camera-mapping] submit", {
          camId: project.id,
          taskId,
          branch: "POST(new annotation)（编辑器渲染未落库的预测副本，新建注解承载号码）",
          regionId: liveRegionId,
          newNumber: newStr,
        });
      }
    } else if (!target && annotation) {
      // 无命中框（含“号码读自预测”的场景）→ 写进首条注解：
      // 预测里命中框的 region id 若存在于该注解，优先改它的号码项；
      // 否则在注解里追加一个「矩形 + 号码」区域
      const predRegion = predictionMatched
        ? matchAnnotationRegionById(annotations, predictionMatched.regionId, pointPct, annotation.id, null)
        : null;

      if (predRegion) {
        nextResult = upsertNumberInResult(predRegion.result ?? [], predRegion, newStr, undefined);
        target = { ...predRegion, number: newStr };
      } else {
        const { items, rect, id } = buildManualRegionItems(pointPct, newStr, template);

        nextResult = [...(annotation.result ?? []), ...items];
        target = {
          itemId: annotation.id,
          regionId: id,
          rect,
          number: newStr,
          numItem: items[1],
          geoItem: items[0],
          result: nextResult,
        };
      }
    } else if (!target) {
      // 无任何可回写的标注且无命中框 → Submit 语义：新建包含矩形+号码的注解
      const { items, rect, id } = buildManualRegionItems(pointPct, newStr, template);

      nextResult = items;
      target = {
        itemId: null, // 提交后由响应补充
        regionId: id,
        rect,
        number: newStr,
        numItem: items[1],
        geoItem: items[0],
        result: items,
        isNew: true,
      };
    } else {
      nextResult = upsertNumberInResult(target.result ?? [], target, newStr, hint ?? undefined);
    }

    annotationId = target?.itemId ?? annotationId;

    console.log("[camera-mapping] submit", {
      camId: project.id,
      taskId,
      branch: target.isNew ? "POST(new annotation)" : "PATCH(update annotation)",
      annotationId: target.itemId,
      regionId: target.regionId,
      newNumber: newStr,
      result: nextResult,
    });

    if (target.isNew) {
      const created = await apiPost(`/api/tasks/${taskId}/annotations`, { result: nextResult });

      annotationId = created?.id ?? null;
    } else {
      await apiPatch(`/api/annotations/${annotationId}/`, { result: nextResult });
    }
    // 当前项目：提交成功后无感刷新 ImageView 里展示的数据，
    // 只更新被选中的那个活体区域（不整页重载）。
    if (isCurrentTask) {
      data?.region?.applyLiveNumber?.(newStr);
    }
    // 回写后同步卡片显示：号码已落在注解里，matched 指向刚写入的那个区域，
    // 卡片继续显示刚写入的值（当前项目以刚写入的值为最高优先）
    setEntries((prev) =>
      prev.map((e) =>
        e.project.id === project.id
          ? {
              ...e,
              matched: { ...target, itemId: annotationId, isNew: undefined },
              // 提交后卡片继续显示刚写入的值（当前项目以刚写入的值为最高优先）
              numberOverride: isCurrentTask || e.numberOverride ? newStr : e.numberOverride,
            }
          : e,
      ),
    );
  };

  return createPortal(
    <>
      <div style={overlayStyle} onClick={onClose} />
      <div style={drawerStyle(visible)} data-testid="camera-mapping-drawer">
        <div style={headerStyle}>
          <span style={titleStyle}>机位映射</span>
          <button type="button" style={closeBtnStyle} onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div style={bodyStyle}>
          <div style={metaTextStyle}>
            项目 {projectId ?? "-"} · 帧号 {frameValue ?? "-"} · task {taskId ?? "-"} · 绿框 {data?.region?.id ?? "-"}
            {data?.region?.bboxCoords
              ? `（left ${data.region.bboxCoords.left.toFixed(2)}, top ${data.region.bboxCoords.top.toFixed(2)}, right ${data.region.bboxCoords.right.toFixed(2)}, bottom ${data.region.bboxCoords.bottom.toFixed(2)}）`
              : ""}
          </div>

          {!loading && !error ? (
            <div style={metaTextStyle} data-testid="camera-mapping-key">
              {mappingKey ? `机位映射键：${mappingKey}` : "机位映射：未开启"}
            </div>
          ) : null}

          {cameraCount != null ? (
            <div style={metaTextStyle} data-testid="camera-mapping-registered">
              已注册机位 {cameraCount} / {entries.length}（机位号 = 项目 ID，标定内容取自项目描述）
            </div>
          ) : null}

          {loading ? <div style={statusTextStyle}>加载中…</div> : null}
          {error ? <div style={statusTextStyle}>加载失败：{error}</div> : null}
          {!loading && !error && !entries.length ? <div style={statusTextStyle}>没有可展示的项目</div> : null}

          {entries.map((entry) => {
            const { project, image, mapping, matched, predictionMatched, numberOverride, frame, crossMatches } = entry;
            // 命中任一 result（标注或预测）才展示号码输入框与提交按钮；
            // 当前项目优先用右键区域的内存实时值，其余优先标注、无则回退预测；
            // 绿框几何优先标注、无则用预测
            const hit = matched ?? predictionMatched;
            const number = numberOverride || matched?.number || predictionMatched?.number || "";
            const isCurrentProject = Number(projectId) === project.id;
            // 越界红色提示：true 模式看映射点是否落在画面内；false 模式无映射点，
            // 改为「该机位没匹配到当前球员」即提示（当前项目本身必有源球员，不提示）
            const outOfArea = seatMap
              ? !!mapping && !mappingInArea(mapping)
              : !isCurrentProject && !(crossMatches ?? []).length;

            return (
            <div key={project.id} style={cardStyle} data-testid={`camera-mapping-project-${project.id}`}>
              <div style={cardHeaderStyle}>
                <span style={cardTitleStyle}>{project.title || `项目 ${project.id}`}</span>
                {hit ? (
                  <NumberEditor
                    key={project.id}
                    initial={number}
                    projectId={project.id}
                    onSubmit={(newStr) => submitNumber(entry, newStr)}
                  />
                ) : null}
                {outOfArea ? (
                  <span style={outOfAreaBadgeStyle} data-testid={`camera-mapping-out-of-area-${project.id}`}>
                    不在此区域内
                  </span>
                ) : null}
                {isCurrentProject ? <span style={currentProjectBadgeStyle}>当前项目</span> : null}
              </div>
              <div style={metaTextStyle}>
                ID {project.id} · {project.title || "未命名项目"} · 帧号 {frame ?? "-"}
                {project.description
                  ? ` · ${project.description.replace(/\s+/g, " ").slice(0, 80)}${project.description.length > 80 ? "…" : ""}`
                  : ""}
              </div>
              {image ? (
                <ZoomableFrame
                  src={image}
                  alt={`${project.title || project.id} · 帧号 ${frame ?? "-"}`}
                  renderOverlay={(zoom, offset, size) => {
                    if (!size.w) return null;
                    if (seatMap) {
                      if (!mappingInArea(mapping)) return null;
                      const dotX = offset.x + (mapping.x / MAP_W) * size.w * zoom;
                      const dotY = offset.y + (mapping.y / MAP_H) * size.h * zoom;
                      let personAnchor = null;

                      if (hit?.rect) {
                        const left = offset.x + (hit.rect.x / 100) * size.w * zoom;
                        const top = offset.y + (hit.rect.y / 100) * size.h * zoom;
                        const width = (hit.rect.width / 100) * size.w * zoom;
                        const height = (hit.rect.height / 100) * size.h * zoom;

                        // 绿框底部中心（人物站立位置）作为连线终点
                        personAnchor = { x: left + width / 2, y: top + height };
                      }
                      return (
                        <>
                          {hit ? (
                            <span
                              style={boxStyle(hit.rect, zoom, offset, size)}
                              data-testid={`camera-mapping-box-${project.id}`}
                            />
                          ) : null}
                          {personAnchor ? (
                            <svg
                              style={{
                                position: "absolute",
                                left: 0,
                                top: 0,
                                width: size.w,
                                height: size.h,
                                pointerEvents: "none",
                                zIndex: 1,
                              }}
                              data-testid={`camera-mapping-link-${project.id}`}
                            >
                              <line
                                x1={dotX}
                                y1={dotY}
                                x2={personAnchor.x}
                                y2={personAnchor.y}
                                stroke="#52c41a"
                                strokeWidth={2}
                              />
                            </svg>
                          ) : null}
                          <span
                            style={dotStyle(mapping.x, mapping.y, zoom, offset, size)}
                            data-testid={`camera-mapping-dot-${project.id}`}
                          />
                        </>
                      );
                    }
                    // seat_map = false：绘制「类型 + 号码」匹配的绿框，并用机位参数算出位置点，
                    // 把位置点与最近的绿框（底部中心）连接起来
                    const hasMappingPoint = mappingInArea(mapping);
                    const dotPos = hasMappingPoint
                      ? {
                          x: offset.x + (mapping.x / MAP_W) * size.w * zoom,
                          y: offset.y + (mapping.y / MAP_H) * size.h * zoom,
                        }
                      : null;
                    let nearestAnchor = null;

                    if (dotPos) {
                      let bestDist = Infinity;

                      for (const m of crossMatches ?? []) {
                        const left = offset.x + (m.rect.x / 100) * size.w * zoom;
                        const top = offset.y + (m.rect.y / 100) * size.h * zoom;
                        const width = (m.rect.width / 100) * size.w * zoom;
                        const height = (m.rect.height / 100) * size.h * zoom;
                        const anchor = { x: left + width / 2, y: top + height };
                        const dist = (anchor.x - dotPos.x) ** 2 + (anchor.y - dotPos.y) ** 2;

                        if (dist < bestDist) {
                          bestDist = dist;
                          nearestAnchor = anchor;
                        }
                      }
                    }

                    return (
                      <>
                        {(crossMatches ?? []).map((m, i) => (
                          <span
                            key={`${project.id}-${i}`}
                            style={boxStyle(m.rect, zoom, offset, size)}
                            data-testid={`camera-mapping-box-${project.id}-${i}`}
                          />
                        ))}
                        {dotPos && nearestAnchor ? (
                          <svg
                            style={{
                              position: "absolute",
                              left: 0,
                              top: 0,
                              width: size.w,
                              height: size.h,
                              pointerEvents: "none",
                              zIndex: 1,
                            }}
                            data-testid={`camera-mapping-link-${project.id}`}
                          >
                            <line
                              x1={dotPos.x}
                              y1={dotPos.y}
                              x2={nearestAnchor.x}
                              y2={nearestAnchor.y}
                              stroke="#52c41a"
                              strokeWidth={2}
                            />
                          </svg>
                        ) : null}
                        {hasMappingPoint ? (
                          <span
                            style={dotStyle(mapping.x, mapping.y, zoom, offset, size)}
                            data-testid={`camera-mapping-dot-${project.id}`}
                          />
                        ) : null}
                      </>
                    );
                  }}
                />
              ) : (
                <div style={placeholderStyle}>该项目中未找到对应帧图片</div>
              )}
            </div>
            );
          })}
          {/* TODO: 机位映射的具体业务操作（选定目标机位帧等）在此接入 */}
        </div>
      </div>
    </>,
    document.body,
  );
};
