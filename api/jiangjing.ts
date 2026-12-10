/**
 * 完成率看板 API（Vercel Serverless Function，Node.js 风格 handler）
 * 从 ai-next/src/app/api/jiangjing/route.ts 移植：
 * - 使用经典 (req, res) 签名，避免 Web 标准 Request/Response 在部分运行时的兼容性问题
 * - 全部逻辑包进兜底 try/catch，出错时返回可读 JSON（而不是 Vercel 的 "A server error has occurred"）
 * - 支持 ?ping=1 诊断模式：只检查函数运行时，不访问 CMS
 *
 * 路由：GET /api/jiangjing?date=2026-05-06 ~ 2026-05-06&shenku=50881 52661
 */
import { createHash } from "crypto";
import type { IncomingMessage, ServerResponse } from "http";

export const maxDuration = 60;

const CMS_API_URL = "http://c-cms.eifini.com:9923/index.aspx/GetInfo";

// 神裤：A14A 单品销售接口，channelid 过滤品类=裤子（URL 编码后）
const SHENKU_CHANNELID = "|%E8%A3%A4%E5%AD%90|||||";
const SHENKU_TYPE = "@A038";
const SHENKU_USERNO = "1928154";
const SHENKU_SYBCODE = "FQ01";

interface ShenkuItem {
  GOODSNO: string;
  QUANTITY: string;
}

export interface ShenkuData {
  keyword: string;
  matched: Array<{
    goodsno: string;
    dayQuantity: number;
    weekQuantity: number;
  }>;
  daySales: number;
  weekTotal: number;
}

function md5(message: string): string {
  return createHash("md5").update(message).digest("hex");
}

interface CategoryItem {
  PRODCATEGORY: string;
  QUANTITY: string;
  DISAMOUNT: string;
  SYEZB: string;
  ZKL: string;
}

interface SeasonItem {
  QUARTER: string;
  QUANTITY: string;
  DISAMOUNT: string;
  SYEZB: string;
  ZKL: string;
}

interface StoreItem {
  NAME: string;
  PLAN_AMOUNT: string;
  POS_AMOUNT: string;
  WSC_AMOUNT: string;
  WCL: string;
}

interface A019Data {
  A019_4?: CategoryItem[];
  A019_2?: SeasonItem[];
}

interface DataList {
  code: number;
  A007?: { AMOUNT: string };
  A008?: { POS_AMOUNT: string; WSC_AMOUNT: string };
  A019?: A019Data;
  A019_4?: CategoryItem[];
  A019_2?: SeasonItem[];
  A016?: Array<Record<string, string>>;
  other?: number;
  // 备用字段：某些响应直接返回这些字段
  AMOUNT?: string;
  POS_AMOUNT?: string;
  WSC_AMOUNT?: string;
}

function calculateCompletionRate(posAmount: string, wscAmount: string, targetAmount: string): string {
  const totalSales = parseFloat(posAmount || "0") + parseFloat(wscAmount || "0");
  const target = parseFloat(targetAmount || "0");
  if (target === 0) return "0.0%";
  return ((totalSales / target) * 100).toFixed(1) + "%";
}

function getTodayDateRange(): string {
  const today = new Date();
  const year = today.getFullYear();
  const month = String(today.getMonth() + 1).padStart(2, "0");
  const day = String(today.getDate()).padStart(2, "0");
  const dateStr = `${year}-${month}-${day}`;
  return `${dateStr} ~ ${dateStr}`;
}

// 获取某日期所在周的周一（YYYY-MM-DD）
function getWeekMonday(dateStr: string): string {
  const d = new Date(`${dateStr}T00:00:00`);
  const offset = (d.getDay() + 6) % 7; // 周一=0 ... 周日=6
  d.setDate(d.getDate() - offset);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// 查询某天裤子品类单品销售列表（A038）
async function fetchShenkuDay(areaGuid: string, date: string): Promise<ShenkuItem[]> {
  const md5Input =
    SHENKU_USERNO +
    SHENKU_USERNO +
    SHENKU_CHANNELID +
    date +
    SHENKU_TYPE +
    areaGuid +
    SHENKU_SYBCODE +
    "0";
  const response = await fetch(CMS_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Cookie: `outusertime=${encodeURIComponent(date)}; outxai=1`,
    },
    body: JSON.stringify({
      userno: SHENKU_USERNO,
      userdq: SHENKU_USERNO,
      useryz: SHENKU_USERNO,
      usernamedq: "蒋静",
      channelid: SHENKU_CHANNELID,
      date,
      type: SHENKU_TYPE,
      area_guid: areaGuid,
      sybcode: SHENKU_SYBCODE,
      isuser: "0",
      dppx: "",
      md5: md5(md5Input),
    }),
  });
  const json = await response.json();
  const parsed = typeof json.d === "string" ? JSON.parse(json.d) : json.d;
  const arr = parsed?.A038;
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((x: Record<string, unknown>) => x && typeof x.GOODSNO === "string")
    .map((x: Record<string, string>) => ({
      GOODSNO: x.GOODSNO,
      QUANTITY: x.QUANTITY || "0",
    }));
}

// 神裤目标数据：按关键字模糊匹配货号，计算当日销售与本周一累计
async function getShenkuData(
  keyword: string,
  singleDate: string,
): Promise<ShenkuData | null> {
  try {
    const areaGuid = await getAreaGUID();
    const monday = getWeekMonday(singleDate);
    const days: string[] = [];
    const cursor = new Date(`${monday}T00:00:00`);
    const end = new Date(`${singleDate}T00:00:00`);
    while (cursor <= end) {
      const y = cursor.getFullYear();
      const m = String(cursor.getMonth() + 1).padStart(2, "0");
      const d = String(cursor.getDate()).padStart(2, "0");
      days.push(`${y}-${m}-${d}`);
      cursor.setDate(cursor.getDate() + 1);
    }

    // 支持多个关键字，用空格分隔（任一命中即计入）
    const keywords = keyword
      .split(/\s+/)
      .map((k) => k.trim().toUpperCase())
      .filter(Boolean);
    if (keywords.length === 0) return null;

    const dayLists = await Promise.all(
      days.map((d) =>
        fetchShenkuDay(areaGuid, d).catch(() => [] as ShenkuItem[]),
      ),
    );
    const match = (list: ShenkuItem[]) =>
      list.filter((x) => {
        const goodsno = x.GOODSNO.toUpperCase();
        return keywords.some((k) => goodsno.includes(k));
      });

    // 按货号汇总整周各天数据（含当日无销售但周内有销售的货号）
    const matchedMap = new Map<string, { day: number; week: number }>();
    dayLists.forEach((list, idx) => {
      const isLast = idx === dayLists.length - 1;
      for (const x of match(list)) {
        const qty = parseFloat(x.QUANTITY) || 0;
        const entry = matchedMap.get(x.GOODSNO) || { day: 0, week: 0 };
        entry.week += qty;
        if (isLast) entry.day += qty;
        matchedMap.set(x.GOODSNO, entry);
      }
    });

    const matched = Array.from(matchedMap.entries())
      .map(([goodsno, v]) => ({
        goodsno,
        dayQuantity: v.day,
        weekQuantity: v.week,
      }))
      .sort(
        (a, b) =>
          b.weekQuantity - a.weekQuantity || b.dayQuantity - a.dayQuantity,
      );

    return {
      keyword,
      matched,
      daySales: matched.reduce((s, m) => s + m.dayQuantity, 0),
      weekTotal: matched.reduce((s, m) => s + m.weekQuantity, 0),
    };
  } catch (error) {
    console.error("[API] getShenkuData error:", error);
    return null;
  }
}

// 动态获取 area_guid（带 5 分钟缓存，避免每次请求都多一次往返）
let cachedAreaGuid: { value: string; at: number } | null = null;

async function getAreaGUID(): Promise<string> {
  if (cachedAreaGuid && Date.now() - cachedAreaGuid.at < 5 * 60 * 1000) {
    return cachedAreaGuid.value;
  }
  try {
    const response = await fetch("http://c-cms.eifini.com:9923/index.aspx?eid=52846&sybcode=FQ01", {
      signal: AbortSignal.timeout(15000),
    });
    const body = await response.text();
    const match = body.match(/area_guid\s*=\s*"([^"]+)"/);
    if (match && match[1]) {
      cachedAreaGuid = { value: match[1], at: Date.now() };
      return match[1];
    }
  } catch (error) {
    console.error('[API] Failed to fetch area_guid:', error);
  }
  return process.env.AREA_GUID || "4fe1414d75434e67bb1a7d188a1ada48";
}

// 转换 CMS/代理响应为前端需要的 JSON 结构
function buildResponseData(
  data: Record<string, unknown>,
  shenku: ShenkuData | null = null,
): Record<string, unknown> {
  // 代理返回的格式: { A007: { d: "..." }, A008: { d: "..." }, ... }
  // 需要解析 JSON 字符串
  const parseA007 = typeof data.A007 === 'string' ? JSON.parse(data.A007) : data.A007;
  const parseA008 = typeof data.A008 === 'string' ? JSON.parse(data.A008) : data.A008;
  const parseA019 = typeof data.A019 === 'string' ? JSON.parse(data.A019) : data.A019;
  const parseA016 = typeof data.A016 === 'string' ? JSON.parse(data.A016) : data.A016;

  const listA007: DataList = typeof parseA007 === 'string' ? JSON.parse(parseA007) : parseA007;
  const listA008: DataList = typeof parseA008 === 'string' ? JSON.parse(parseA008) : parseA008;
  const listA019: DataList = typeof parseA019 === 'string' ? JSON.parse(parseA019) : parseA019;
  const listA016: DataList = typeof parseA016 === 'string' ? JSON.parse(parseA016) : parseA016;

  const targetAmount = listA007?.A007?.AMOUNT || listA007?.AMOUNT || "0";
  const posAmount = listA008?.A008?.POS_AMOUNT || listA008?.POS_AMOUNT || "0";
  const wscAmount = listA008?.A008?.WSC_AMOUNT || listA008?.WSC_AMOUNT || "0";

  const completionRate = calculateCompletionRate(posAmount, wscAmount, targetAmount);

  let categorySales: CategoryItem[] = [];
  if (listA019?.A019_4 && listA019.A019_4.length > 0) {
    categorySales = listA019.A019_4;
  } else if (listA019?.A019?.A019_4 && listA019.A019.A019_4.length > 0) {
    categorySales = listA019.A019.A019_4;
  }

  let seasonSales: SeasonItem[] = [];
  if (listA019?.A019_2 && listA019.A019_2.length > 0) {
    seasonSales = listA019.A019_2;
  } else if (listA019?.A019?.A019_2 && listA019.A019.A019_2.length > 0) {
    seasonSales = listA019.A019.A019_2;
  }

  let esRatio = 0;
  const a016Data = listA016?.A016 as Array<Record<string, string>> | undefined;
  if (a016Data && a016Data.length >= 4) {
    const headerRow = a016Data[0];
    let targetCol = "T4";
    for (const [key, value] of Object.entries(headerRow)) {
      if (value === "S/E") {
        targetCol = key;
        break;
      }
    }
    const compareValue = parseFloat(a016Data[2][targetCol]) || 0;
    const eValue = parseFloat(a016Data[3][targetCol]) || 0;
    if (compareValue > 0) {
      esRatio = (eValue / compareValue) * 100;
    }
  }

  // 解析 A024 店铺排名
  const parseA024 = typeof data.A024 === 'string' ? JSON.parse(data.A024) : data.A024;
  let storeList: StoreItem[] = [];
  if (parseA024) {
    const parsed = typeof parseA024 === 'string' ? JSON.parse(parseA024) : parseA024;
    storeList = parsed?.A024 || [];
  }

  // 按完成率分组店铺
  const passedStores: string[] = [];
  const failedStores: string[] = [];
  for (const s of storeList) {
    if (s.NAME.includes("特卖")) continue;
    const wcl = parseFloat(s.WCL) || 0;
    if (wcl >= 100) {
      passedStores.push(s.NAME);
    } else {
      failedStores.push(s.NAME);
    }
  }

  const cleanName = (name: string) =>
    name.replace(/四川成都/g, "").replace(/购物广场/g, "").replace(/广场/g, "");

  const passedClean = passedStores.map(cleanName);
  const failedClean = failedStores.map(cleanName);
  const storeAnalysis = passedClean.join("/") + "✅\n" + failedClean.join("/") + "❌";

  return {
    success: true,
    data: {
      completionRate,
      targetAmount,
      totalSales: (parseFloat(posAmount) + parseFloat(wscAmount)).toFixed(1),
      esRatio: esRatio.toFixed(0),
      categorySales,
      seasonSales,
      fetchedAt: new Date().toISOString(),
      storeAnalysis,
      shenku,
    },
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

// 提取 undici fetch 网络错误的底层错误码（如 ETIMEDOUT / ECONNRESET / ECONNREFUSED）
function causeCode(error: unknown): string {
  const cause = (error as { cause?: { code?: string } })?.cause;
  return cause?.code ? ` [${cause.code}]` : "";
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const proto = (req.headers["x-forwarded-proto"] as string) || "https";
    const host = (req.headers.host as string) || "localhost";
    const url = new URL(req.url || "/", `${proto}://${host}`);

    // 诊断模式：?ping=1 只检查函数运行时；?ping=net 额外测试 CMS 连通性
    if (url.searchParams.get("ping")) {
      let md5ok = false;
      try {
        md5ok = md5("ping").length === 32;
      } catch { md5ok = false; }

      let cms: Record<string, unknown> | null = null;
      if (url.searchParams.get("ping") === "net") {
        const t0 = Date.now();
        try {
          const r = await fetch("http://c-cms.eifini.com:9923/index.aspx?eid=52846&sybcode=FQ01", {
            signal: AbortSignal.timeout(10000),
          });
          cms = { ok: true, status: r.status, ms: Date.now() - t0 };
        } catch (e) {
          cms = {
            ok: false,
            code: (e as { cause?: { code?: string } })?.cause?.code || null,
            err: e instanceof Error ? e.message : String(e),
            ms: Date.now() - t0,
          };
        }
      }

      sendJson(res, 200, {
        success: true,
        data: {
          node: process.version,
          fetch: typeof fetch === "function",
          md5: md5ok,
          region: process.env.VERCEL_REGION || null,
          cms,
        },
      });
      return;
    }

    if (typeof fetch !== "function") {
      sendJson(res, 500, {
        error: "Node 运行时缺少 fetch",
        message: `Node ${process.version} 没有全局 fetch，请在 Vercel 项目 Settings → Node.js Version 调到 20 或 22 后重新部署`,
      });
      return;
    }

    const dateParam = url.searchParams.get("date");
    const date = dateParam || getTodayDateRange();

    const singleDate = date.includes(" ~ ") ? date.split(" ~ ")[0] : date;

    // 神裤目标：货号模糊关键字（可选参数 shenku）
    const shenkuKeyword = (url.searchParams.get("shenku") || "").trim();
    const shenkuData = shenkuKeyword
      ? await getShenkuData(shenkuKeyword, singleDate)
      : null;
    if (shenkuKeyword) {
      console.log('[API] shenku keyword:', shenkuKeyword, '->', JSON.stringify(shenkuData));
    }

    // 检查是否使用代理
    const proxyUrl = process.env.PROXY_URL;
    const useProxy = process.env.USE_PROXY === "true" || !!proxyUrl;

    if (useProxy && proxyUrl) {
      console.log('[API] Using proxy');
      const response = await fetch(proxyUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date }),
      });
      const data = await response.json();
      sendJson(res, 200, buildResponseData(data, shenkuData));
      return;
    }

    // 直接调用外部 API
    const area_guid = await getAreaGUID();
    const cookies = `outusertime=${encodeURIComponent(date)}; outxai=1`;

    const userno = "1928154";
    const userdq = "1928154";
    const usernamedq = "蒋静";
    const sybcode = "FQ01";
    const isuser = "0";

    const dppx = "0";
    const createMd5 = (type: string) =>
      md5(userno + userdq + "" + singleDate + type + area_guid + sybcode + isuser + dppx);

    const md5A007 = createMd5("A007");
    const md5A008 = createMd5("A008");
    const md5A019 = createMd5("A019");
    const md5A016 = createMd5("A016");
    const md5A024 = createMd5("A024");

    const [responseA007, responseA008, responseA019, responseA016, responseA024] = await Promise.all([
      fetch(CMS_API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8", "Cookie": cookies },
        body: JSON.stringify({ userno, userdq, useryz: "", usernamedq, channelid: "", date: singleDate, type: "A007", area_guid, sybcode, isuser, dppx, md5: md5A007 }),
      }),
      fetch(CMS_API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8", "Cookie": cookies },
        body: JSON.stringify({ userno, userdq, useryz: "", usernamedq, channelid: "", date: singleDate, type: "A008", area_guid, sybcode, isuser, dppx, md5: md5A008 }),
      }),
      fetch(CMS_API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8", "Cookie": cookies },
        body: JSON.stringify({ userno, userdq, useryz: "", usernamedq, channelid: "", date: singleDate, type: "A019", area_guid, sybcode, isuser, dppx, md5: md5A019 }),
      }),
      fetch(CMS_API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8", "Cookie": cookies },
        body: JSON.stringify({ userno, userdq, useryz: "", usernamedq, channelid: "", date: singleDate, type: "A016", area_guid, sybcode, isuser, dppx, md5: md5A016 }),
      }),
      fetch(CMS_API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8", "Cookie": cookies },
        body: JSON.stringify({ userno, userdq, useryz: "", usernamedq, channelid: "", date: singleDate, type: "A024", area_guid, sybcode, isuser, dppx, md5: md5A024 }),
      }).catch(() => null),
    ]);

    const [dataA007, dataA008, dataA019, dataA016] = await Promise.all([
      responseA007.json(),
      responseA008.json(),
      responseA019.json(),
      responseA016.json(),
    ]);
    const dataA024 = responseA024 ? await responseA024.json().catch(() => null) : null;

    sendJson(res, 200, buildResponseData(
      {
        A007: dataA007.d,
        A008: dataA008.d,
        A019: dataA019.d,
        A016: dataA016.d,
        A024: dataA024 ? dataA024.d : null,
      },
      shenkuData,
    ));
  } catch (error) {
    console.error('[API] handler error:', error);
    const msg = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? (error.stack || "").split("\n").slice(0, 3).join(" | ") : "";
    sendJson(res, 500, {
      error: "服务器内部错误",
      message: msg + causeCode(error) + (stack ? ` @ ${stack}` : ""),
    });
  }
}
