/**
 * OwO 静态站点的 SW 分片清单生成器。
 *
 * 先写子清单 `_hash.<n>`（每行 `<path> <md5 前 8 位>[,pragma[,pragma...]]`，每片最多
 * MAX_ENTRIES_PER_MANIFEST 条），再写索引清单 `_hash`：只登记各子清单的
 * `/<mount>/_hash.<n> <hash>,manifest=<scope>` 条目，由主站 SW 通过 manifest pragma
 * 动态注册并合并（scope 限定在挂载路径下，不影响主站其它路径的 manifestOnly 判定）。
 *
 * 设计要点：
 * - 所有路径统一带 `/OwO/` 前缀（本仓库部署在主站的 `/OwO/` 下），
 *   相对主站根解析，与 SW 收到的请求 URL 对齐。
 * - `image/<category>/…`、`Classification/<category>/…` 下的文件标记
 *   `noprefetch,group=<category>`：install 阶段不预下载整套表情。
 * - `Class_oss/<category>/…` 下的文件只标 `noprefetch`，不参与 group 分组
 *   （不带 group / grouptrigger）。
 * - 每个分类的 JSON（`<category>/<file>.json`，即分类 manifest）额外标记
 *   `grouptrigger`：只有请求分类 manifest 时才触发整组后台补齐，单张图片等
 *   未带标志的成员不会触发整组预取（SW 的 grouptrigger 语义）。
 * - 根目录 `*.json`（owo.json 等主数据源）不加 pragma，保持正常预取。
 * - `.md` 文件不进清单（部署时已排除）；清单自身与点文件同样跳过。
 *
 * 用法：
 *   node scripts/generate-hash.mjs --out dist
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

/** 清单索引文件名 */
const MANIFEST_FILE = '_hash';
/** 本仓库产物在主站的挂载路径（所有清单条目统一带此前缀） */
const URL_BASE = '/OwO';
/** 子清单的 scope（manifest pragma 参数） */
const MANIFEST_SCOPE = `${URL_BASE}/`;
/** 单个子清单的最大条目数；超过后切分到 _hash.<n> */
const MAX_ENTRIES_PER_MANIFEST = 500;

/**
 * 解析命令行参数。
 * @returns {{ out: string }} 参数
 */
function parseArgs() {
  const argv = process.argv.slice(2);
  const options = { out: 'dist' };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--out' && value) {
      options.out = path.resolve(value);
      i++;
    } else if (key === '--help' || key === '-h') {
      console.log('用法: node scripts/generate-hash.mjs [--out dist]');
      process.exit(0);
    }
  }
  return options;
}

/** 清单本体 / SW 自身 / Markdown 不进清单 */
function isExcluded(name) {
  const base = name.split(/[\\/]/).pop() || '';
  return (
    base === MANIFEST_FILE ||
    /^_hash[-.][\w-]+$/.test(base) || // 多清单模式：_hash-posts / _hash.foo
    base === 'sw.js' ||
    /\.md$/i.test(base)
  );
}

/**
 * 递归收集文件相对路径（POSIX 风格、稳定排序），跳过点文件与排除项。
 * @param {string} dir 目录
 * @param {string} prefix 相对前缀
 * @returns {Promise<string[]>} 相对路径列表
 */
async function collectFiles(dir, prefix = '') {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(abs, rel)));
    } else if (entry.isFile() && !isExcluded(rel)) {
      files.push(rel.split(path.sep).join('/'));
    }
  }
  return files.sort();
}

/**
 * 生成分片清单（索引 `_hash` + 子清单 `_hash.<n>`）。
 * @param {string} outDir 产物目录（默认 dist）
 * @returns {Promise<{ count: number, grouped: number, manifests: number }>} 统计
 */
export async function generateHash(outDir = 'dist') {
  const files = await collectFiles(outDir);
  let grouped = 0;

  const lines = await Promise.all(
    files.map(async (rel) => {
      const buf = await fs.readFile(path.join(outDir, rel));
      const hash = createHash('md5').update(buf).digest('hex').slice(0, 8);
      // <顶层>/<category>/… → 同分类一组；根目录文件（如 owo.json）无 pragma
      const segments = rel.split('/');
      let pragma = '';
      if (segments.length > 2) {
        if (segments[0] === 'Class_oss') {
          // oss 镜像文件不参与 group 分组，只保持不预下载
          pragma = ',noprefetch';
        } else {
          const group = segments[1].replace(/[,\s]+/g, '-');
          // 分类 manifest 文件（<category>/<name>.json）作为整组预取的唯一触发入口
          const isCategoryManifest =
            segments.length === 3 && /\.json$/i.test(segments[2]);
          grouped++;
          pragma = `,noprefetch,group=${group}${isCategoryManifest ? ',grouptrigger' : ''}`;
        }
      }
      return `${URL_BASE}/${rel} ${hash}${pragma}`;
    }),
  );

  // 清理上一次生成遗留的子清单（_hash.<n>）
  for (const name of await fs.readdir(outDir)) {
    if (/^_hash\.\d+$/.test(name)) {
      await fs.rm(path.join(outDir, name), { force: true });
    }
  }

  // 先写子清单，再写索引清单（_hash 只登记子清单的 hash + manifest pragma）
  const chunks = [];
  for (let i = 0; i < lines.length; i += MAX_ENTRIES_PER_MANIFEST) {
    chunks.push(lines.slice(i, i + MAX_ENTRIES_PER_MANIFEST));
  }
  if (!chunks.length) chunks.push([]);

  const indexLines = [];
  for (let i = 0; i < chunks.length; i++) {
    const name = `${MANIFEST_FILE}.${i}`;
    const content = chunks[i].join('\n');
    await fs.writeFile(path.join(outDir, name), content, 'utf8');
    const hash = createHash('md5').update(content).digest('hex').slice(0, 8);
    indexLines.push(`${URL_BASE}/${name} ${hash},manifest=${MANIFEST_SCOPE}`);
  }
  await fs.writeFile(path.join(outDir, MANIFEST_FILE), indexLines.join('\n'), 'utf8');
  return { count: files.length, grouped, manifests: chunks.length };
}

async function main() {
  const options = parseArgs();
  const { count, grouped, manifests } = await generateHash(options.out);
  console.log(
    `完成：${URL_BASE}/_hash 索引（${manifests} 个子清单），${count} 个条目（${grouped} 个按分类分组）→ ${options.out}`,
  );
}

// 作为模块被导入时不执行 CLI；直接运行时才解析参数。
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
