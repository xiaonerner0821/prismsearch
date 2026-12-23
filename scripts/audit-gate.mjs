// 生产依赖审计 gate（发布流水线用）：`npm audit --omit=dev` 里出现 high / critical 告警就让发布失败。
//
// ALLOW 只收下“上游还没有发布兼容修复”的已知告警，每条都写明为什么现在不能升级、何时可以删掉。
// 其余任何高危 / 严重告警、以及所有新出现的告警都会照常拦截；放行项会以 GitHub Actions 警告的形式打印出来。
// 用法：node scripts/audit-gate.mjs [项目目录]（默认当前目录；必须在 npm ci 之后的项目上运行）
import { spawnSync } from 'node:child_process';

const ALLOW = new Map([
  // cheerio 1.2.0 依赖的 cheerio-select 2.1.0 只能用 css-select 5 + domutils 3 + parse5 7；
  // 修复只在 domutils 4.1.2 / parse5 8.1.1 里，与 cheerio-select 2.1.0 不兼容（css-select 5 要 domutils 的 isTag，
  // parse5 8 的 htmlparser2 adapter 去掉了 css-select 5 要的方法）。cheerio 与 cheerio-select 的上游 main 已改用
  // 新版本，但都还没发到 npm；等它们发布、把 cheerio 升到带修复的版本后，删掉下面 7 条即可。
  ['GHSA-42h4-gpjh-8xhf', 'domutils：深层嵌套/超宽文档让 removeSubsets() 过度耗 CPU；修复仅在 domutils 4.1.2'],
  ['GHSA-qx47-vpjg-465w', 'domutils：深层嵌套文档让 find()/findAll() 退化为二次方；修复仅在 domutils 4.1.2'],
  ['GHSA-f3vc-4w2g-4762', 'domutils：深层嵌套文档让取文本时栈溢出；修复仅在 domutils 4.1.2'],
  ['GHSA-5pwf-qwq7-cwxj', 'domutils：深层嵌套文档让 findOne()/existsOne()/getElementById() 栈溢出；修复仅在 domutils 4.1.2'],
  ['GHSA-pvqx-4ghw-x6gp', 'domutils：比较深层嵌套节点位置时耗时退化为二次方；修复仅在 domutils 4.1.2'],
  ['GHSA-67qx-9g9r-35qr', 'domutils：嵌套 feed 条目让 getFeed() 重复复制媒体对象；修复仅在 domutils 4.1.2'],
  ['GHSA-wp8c-jm64-5g84', 'parse5：错误的低位代理对导致拒绝服务；修复仅在 parse5 8.1.1'],
]);

const cwd = process.argv[2] || process.cwd();
const win = process.platform === 'win32';
const res = spawnSync(win ? 'npm.cmd' : 'npm', ['audit', '--omit=dev', '--json'], {
  cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: win,
});
let report;
try {
  report = JSON.parse(res.stdout);
} catch {
  console.error('npm audit 的输出无法解析，按失败处理：');
  console.error(res.stdout || '');
  console.error(res.stderr || '');
  process.exit(1);
}
if (!report.vulnerabilities && report.error) {
  console.error('npm audit 执行失败：', report.error.summary || report.error);
  process.exit(1);
}

const RANK = { low: 1, moderate: 2, high: 3, critical: 4 };
const advisories = new Map();
for (const [pkg, v] of Object.entries(report.vulnerabilities || {})) {
  for (const via of v.via || []) {
    if (typeof via !== 'object' || !via.url) continue;
    const id = (via.url.match(/GHSA-[0-9a-z-]+/i) || [via.url])[0];
    const prev = advisories.get(id);
    if (!prev || (RANK[via.severity] || 0) > (RANK[prev.severity] || 0)) {
      advisories.set(id, { id, pkg: via.name || pkg, title: via.title || '', severity: via.severity || 'unknown', url: via.url });
    }
  }
}
const blocking = [...advisories.values()].filter((a) => a.severity === 'high' || a.severity === 'critical');
const allowed = blocking.filter((a) => ALLOW.has(a.id));
const unallowed = blocking.filter((a) => !ALLOW.has(a.id));

for (const a of allowed) {
  console.warn(`::warning title=暂缓处理的依赖告警 (${a.pkg} ${a.id})::${ALLOW.get(a.id)} · ${a.title} · ${a.url}`);
}
if (unallowed.length) {
  console.error(`生产依赖审计 gate 失败：${unallowed.length} 个未放行的高危/严重告警（${cwd}）`);
  for (const a of unallowed) console.error(` - [${a.severity}] ${a.pkg} ${a.id}：${a.title} · ${a.url}`);
  process.exit(1);
}
console.log(`生产依赖审计 gate 通过（${cwd}）：没有未放行的高危/严重告警` + (allowed.length ? `；暂缓 ${allowed.length} 个上游待修复项：${allowed.map((a) => a.id).join(', ')}` : ''));
