// 每日汇率调度器：Cloudflare Worker cron 精确触发 GitHub workflow_dispatch
// 复制自合同助手 contract-reminder-scheduler 的成熟模式（精确到分，避免 GitHub schedule 漂移）
//
// 设计要点：
// 1. Worker 每小时醒来（cron "0 * * * *"），但只在「香港时间 >= 08:30 且今天的截图尚未发布」时才派发。
// 2. 「今天的截图是否已发布」以 gh-pages 上的 shots/YYYY-MM-DD.png 是否存在为准（与 workflow guard 同源）。
//    这样若 08:30 首发失败，下一小时会因「截图仍不存在」而自动重试，直到当天成功。
// 3. 香港时间 < 08:30 一律不派发（凌晨不打扰），等 08:30 正班。
const GITHUB_API_VERSION = "2026-03-10";
const SHANGHAI_OFFSET_HOURS = 8;
const SCHEDULE_HOUR = 8;
const SCHEDULE_MINUTE = 30;

function requiredEnvironment(environment, name) {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`Missing Worker secret or variable: ${name}`);
  return value;
}

// 香港时间的「今天日期」（YYYY-MM-DD）
function shanghaiToday(now) {
  const shanghai = new Date(
    now.getTime() + SHANGHAI_OFFSET_HOURS * 60 * 60 * 1_000,
  );
  const y = shanghai.getUTCFullYear();
  const m = String(shanghai.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shanghai.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// 香港时间是否已到达当天 08:30
function isPastStartTime(now) {
  const shanghai = new Date(
    now.getTime() + SHANGHAI_OFFSET_HOURS * 60 * 60 * 1_000,
  );
  const hour = shanghai.getUTCHours();
  const minute = shanghai.getUTCMinutes();
  return hour > SCHEDULE_HOUR || (hour === SCHEDULE_HOUR && minute >= SCHEDULE_MINUTE);
}

function githubHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "User-Agent": "daily-rates-cloudflare-scheduler",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
  };
}

// 检查今天的截图是否已发布到 gh-pages（HTTP 200 视为已发布）
async function todayShotPublished(fetchImpl, pagesBaseUrl, date) {
  const url = `${pagesBaseUrl}/shots/${date}.png`;
  const resp = await fetchImpl(url, { method: "HEAD" });
  return resp.status === 200;
}

export async function runScheduledDispatch(
  environment,
  fetchImpl = fetch,
  now = new Date(),
) {
  const token = requiredEnvironment(environment, "GITHUB_TOKEN");
  const owner = requiredEnvironment(environment, "GITHUB_OWNER");
  const repository = requiredEnvironment(environment, "GITHUB_REPO");
  const workflow = requiredEnvironment(environment, "GITHUB_WORKFLOW");
  const reference = requiredEnvironment(environment, "GITHUB_REF");

  const today = shanghaiToday(now);

  // 1. 时间窗口：香港 < 08:30 不派发
  if (!isPastStartTime(now)) {
    return { dispatched: false, reason: "before_start_time", hkDate: today };
  }

  // 2. 幂等：今天截图已发布则不派发
  const pagesBaseUrl = `https://${owner}.github.io/${repository}`;
  const published = await todayShotPublished(fetchImpl, pagesBaseUrl, today);
  if (published) {
    return { dispatched: false, reason: "already_published", hkDate: today };
  }

  // 3. 派发 workflow
  const workflowUrl =
    `https://api.github.com/repos/${encodeURIComponent(owner)}/` +
    `${encodeURIComponent(repository)}/actions/workflows/` +
    `${encodeURIComponent(workflow)}`;
  const headers = githubHeaders(token);
  const dispatchResponse = await fetchImpl(`${workflowUrl}/dispatches`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ref: reference }),
  });
  if (!dispatchResponse.ok) {
    throw new Error(
      `GitHub workflow dispatch failed (HTTP ${dispatchResponse.status})`,
    );
  }

  return {
    dispatched: true,
    hkDate: today,
    status: dispatchResponse.status,
  };
}

const worker = {
  async scheduled(_controller, environment, context) {
    context.waitUntil(
      runScheduledDispatch(environment).then((result) => {
        console.log(JSON.stringify(result));
      }),
    );
  },
};

export default worker;
