#!/usr/bin/env node
/**
 * Aggregates open-source AI image prompt repositories into a static GitHub Pages dataset:
 *   - manifest.json
 *   - pages/p-{n}.json (100 items/page)
 *   - thumbs/*.webp (WebP thumbnails compressed via `sharp`)
 *   - index.html & .nojekyll
 *
 * Sources:
 *   1. YouMind-OpenLab/awesome-gpt-image-2 (README_zh.md)
 *   2. EvoLink-AI/awesome-gpt-image-2-API-Prompts (cases/*_zh-CN.md + README_zh-CN.md fallback)
 *   3. ImgEdify/awesome-nano-banana-pro-prompts (data/prompts.json)
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PAGE_SIZE = 100;
const FETCH_TIMEOUT_MS = 25_000;
const THUMB_CONCURRENCY = 8;
const THUMB_MAX_WIDTH = 480;

const DEFAULT_SOURCES = [
  {
    id: 'youmind',
    name: 'YouMind',
    repo: 'YouMind-OpenLab/awesome-gpt-image-2',
    modelHint: 'GPT Image 2',
    candidatePaths: ['README_zh.md', 'README.md'],
  },
  {
    id: 'evolink',
    name: 'EvoLink',
    repo: 'EvoLink-AI/awesome-gpt-image-2-API-Prompts',
    modelHint: 'GPT Image 2',
    multiFiles: [
      { path: 'cases/portrait_zh-CN.md', category: 'portrait' },
      { path: 'cases/poster_zh-CN.md', category: 'poster' },
      { path: 'cases/ecommerce_zh-CN.md', category: 'product' },
      { path: 'cases/ad-creative_zh-CN.md', category: 'product' },
      { path: 'cases/character_zh-CN.md', category: 'illustration' },
      { path: 'cases/ui_zh-CN.md', category: 'ui' },
      { path: 'cases/comparison_zh-CN.md', category: 'creative' },
    ],
    candidatePaths: ['README_zh-CN.md', 'README.md'],
  },
  {
    id: 'imgedify',
    name: 'ImgEdify',
    repo: process.env.PROMPT_PLAZA_IMGEDIFY_REPO || 'ImgEdify/awesome-nano-banana-pro-prompts',
    directUrl: process.env.PROMPT_PLAZA_IMGEDIFY_URL || '',
    modelHint: 'Nano Banana Pro',
    candidatePaths: ['data/prompts.json', 'prompts.json'],
  },
];

const CATEGORIES = [
  { id: 'portrait', label: '人像摄影' },
  { id: 'poster', label: '海报排版' },
  { id: 'product', label: '电商产品' },
  { id: 'illustration', label: '插画动漫' },
  { id: 'ui', label: 'UI 与设计' },
  { id: 'creative', label: '创意视觉' },
];

const CATEGORY_KEYWORDS = [
  ['portrait', ['portrait', 'fashion', 'selfie', 'headshot', 'editorial', 'model', 'street photography', '人像', '写真', '摄影', '人物', '模特']],
  ['poster', ['poster', 'typography', 'magazine', 'cover', 'flyer', 'banner', 'invitation', 'editorial layout', '海报', '排版', '封面', '杂志', '文字']],
  ['product', ['product', 'ecommerce', 'e-commerce', 'packaging', 'bottle', 'cosmetic', 'perfume', 'coffee', 'food', 'commercial', 'ad-creative', '电商', '产品', '商品', '包装', '主图', '美食']],
  ['illustration', ['illustration', 'anime', 'manga', 'cartoon', 'chibi', 'sticker', 'comic', 'cute', 'pixar', 'watercolor', 'sketch', 'ghibli', 'character', '插画', '动漫', '二次元', '手绘', '贴纸', '卡通', '角色']],
  ['ui', ['ui', 'ux', 'logo', 'icon', 'app', 'website', 'dashboard', 'infographic', 'diagram', 'isometric icon', 'mockup', 'brand', '图标', '界面', '徽标', '信息图']],
  ['creative', ['surreal', '3d', 'fantasy', 'cyberpunk', 'architecture', 'landscape', 'space', 'cinematic', 'miniature', 'diorama', '创意', '建筑', '风景', '赛博', '微缩']],
];

function parseCliArgs(argv) {
  const opts = {
    outDir: 'dist-prompt-plaza',
    maxPerSource: 250,
    skipThumbs: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--max-per-source' && argv[i + 1]) opts.maxPerSource = Number(argv[++i]) || 250;
    else if (arg === '--skip-thumbs') opts.skipThumbs = true;
    else if (arg === '--dry-run') opts.dryRun = true;
  }
  return opts;
}

export function classifyCategory(rawCategory, title, prompt) {
  const direct = String(rawCategory || '').trim().toLowerCase();
  if (CATEGORIES.some((c) => c.id === direct)) return direct;
  // Prioritize explicit category + title keywords before scanning verbose prompt bodies
  const titleHaystack = `${rawCategory || ''} ${title || ''}`.toLowerCase();
  for (const [categoryId, keywords] of CATEGORY_KEYWORDS) {
    if (keywords.some((kw) => titleHaystack.includes(kw))) {
      return categoryId;
    }
  }
  const promptHaystack = String(prompt || '').toLowerCase();
  for (const [categoryId, keywords] of CATEGORY_KEYWORDS) {
    if (keywords.some((kw) => promptHaystack.includes(kw))) {
      return categoryId;
    }
  }
  return 'creative';
}

export function normalizePromptHash(prompt) {
  const normalized = prompt.trim().toLowerCase().replace(/\s+/g, ' ');
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

function expandRaycastArguments(text) {
  return text
    .replace(/\{argument\s+name="[^"]*"\s+default="([^"]*)"\}/g, '$1')
    .replace(/\{argument\s+name=\\"[^"]*\\"\s+default=\\"([^"]*)\\"\}/g, '$1');
}

function cleanTitle(rawTitle, fallbackPrompt, tags = []) {
  const cleaned = String(rawTitle || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^(?:No\.\s*\d+|Case\s*\d+)\s*[:：]\s*/i, '')
    .replace(/\s*\(by\s+@?[^)]+\)\s*$/i, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s*prompt\s*[:：].*$/i, '')
    .replace(/\b(?:nano banana pro|made with gemini nano banana)\b/gi, '')
    .replace(/\bvia\s*$/i, '')
    .replace(/[*`#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length >= 4) return cleaned.slice(0, 80);
  if (Array.isArray(tags) && tags.length > 0) {
    return tags.slice(0, 3).join(' · ').slice(0, 80);
  }
  const firstLine = String(fallbackPrompt || '')
    .replace(/\s+/g, ' ')
    .trim();
  return firstLine.length > 36 ? `${firstLine.slice(0, 36)}…` : firstLine || 'Untitled Prompt';
}

function resolveRawGitHubUrl(repo, branch, assetPath) {
  if (!assetPath) return null;
  const trimmed = String(assetPath).trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const cleaned = trimmed.replace(/^\.?\//, '');
  return `https://raw.githubusercontent.com/${repo}/${branch}/${cleaned}`;
}

function isBadgeOrIconUrl(url) {
  return /img\.shields\.io|shields\.io\/badge|badgen\.net|star-history\.com|visitor-badge|komarev\.com/i.test(
    url,
  );
}

function extractFirstPreviewImage(section, repo, branch) {
  const candidates = [];
  for (const match of section.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) {
    candidates.push(match[1]);
  }
  for (const match of section.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    candidates.push(match[1]);
  }
  for (const raw of candidates) {
    if (!raw || isBadgeOrIconUrl(raw)) continue;
    const resolved = resolveRawGitHubUrl(repo, branch, raw);
    if (resolved) return resolved;
  }
  return null;
}

export function extractItemsFromJsonPayload(payload, sourceMeta, branch = 'main') {
  const rawList = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object'
      ? (payload.prompts ?? payload.items ?? payload.data ?? payload.cases ?? [])
      : [];
  if (!Array.isArray(rawList)) return [];

  const nowIso = new Date().toISOString();
  const items = [];
  for (let idx = 0; idx < rawList.length; idx++) {
    const entry = rawList[idx];
    if (!entry || typeof entry !== 'object') continue;
    const rawPrompt = String(
      entry.prompt ?? entry.prompt_zh ?? entry.prompt_en ?? entry.content ?? entry.text ?? '',
    ).trim();
    const prompt = expandRaycastArguments(rawPrompt).trim();
    if (prompt.length < 15) continue;

    const rawTags = Array.isArray(entry.tags)
      ? entry.tags
      : typeof entry.tags === 'string'
        ? entry.tags.split(/[,，]+/)
        : [];
    const tags = [...new Set(rawTags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 8);
    const title = cleanTitle(
      entry.title ?? entry.title_zh ?? entry.name ?? entry.case_name ?? '',
      prompt,
      tags,
    );

    const rawPreview =
      entry.previewUrl ??
      entry.preview_url ??
      entry.image ??
      entry.image_url ??
      entry.cover ??
      entry.thumbnail ??
      (Array.isArray(entry.images) ? entry.images[0] : null);

    const previewUrl =
      typeof rawPreview === 'string' && !isBadgeOrIconUrl(rawPreview)
        ? resolveRawGitHubUrl(sourceMeta.repo, branch, rawPreview)
        : rawPreview && typeof rawPreview === 'object' && typeof rawPreview.url === 'string'
          ? resolveRawGitHubUrl(sourceMeta.repo, branch, rawPreview.url)
          : null;

    const category = classifyCategory(entry.category ?? entry.type, title, prompt);

    items.push({
      id: `${sourceMeta.id}:${String(entry.id ?? idx + 1).replace(/[^a-zA-Z0-9_-]/g, '') || idx + 1}`,
      source: sourceMeta.id,
      title,
      prompt,
      category,
      tags,
      previewUrl,
      aspectRatio: typeof entry.aspectRatio === 'number' ? entry.aspectRatio : 0.75,
      modelHint: String(entry.modelHint ?? entry.model ?? sourceMeta.modelHint ?? '').trim() || null,
      updatedAt: String(entry.updatedAt ?? entry.updated_at ?? entry.created_at ?? nowIso),
    });
  }
  return items;
}

export function extractItemsFromMarkdown(markdown, sourceMeta, branch = 'main', forcedCategory = '') {
  const sections = markdown.split(/\n(?=###\s+)/);
  const nowIso = new Date().toISOString();
  const items = [];

  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    const headingMatch = section.match(/^###\s+(.+)$/m);
    if (!headingMatch) continue;
    const rawHeading = headingMatch[1].trim();
    if (
      !rawHeading ||
      /^(table of contents|license|contributing|acknowledg|star history|how to use|raycast|目录|简介|快速开始|许可证)/i.test(
        rawHeading,
      )
    ) {
      continue;
    }

    const codeMatch = section.match(/```(?:text|txt|markdown|md|prompt|json)?\s*\n([\s\S]*?)```/i);
    let prompt = codeMatch ? codeMatch[1].trim() : '';
    if (!prompt) {
      const quoteLines = section
        .split('\n')
        .filter((line) => line.trim().startsWith('>'))
        .map((line) => line.replace(/^\s*>\s?/, ''))
        .join('\n')
        .trim();
      if (quoteLines.length >= 25) prompt = quoteLines;
    }
    if (!prompt) {
      const labeledMatch = section.match(
        /\*\*(?:Prompt|提示词)[:：]?\*\*\s*([\s\S]{20,1600}?)(?:\n\n|\n!\[|\n<img|$)/i,
      );
      if (labeledMatch) prompt = labeledMatch[1].trim();
    }
    prompt = expandRaycastArguments(prompt).replace(/^prompt\s*[:：]\s*\n+/i, '').trim();
    if (prompt.length < 20) continue;
    if (/^(npm |pnpm |curl |import |const |\{[\s\S]*"dependencies")/i.test(prompt)) continue;

    const previewUrl = extractFirstPreviewImage(section, sourceMeta.repo, branch);
    const title = cleanTitle(rawHeading, prompt);
    const category = classifyCategory(forcedCategory, title, prompt);
    const idHash = normalizePromptHash(prompt).slice(0, 10);

    items.push({
      id: `${sourceMeta.id}:${idHash}`,
      source: sourceMeta.id,
      title,
      prompt,
      category,
      tags: [sourceMeta.name, category],
      previewUrl,
      aspectRatio: 0.75,
      modelHint: sourceMeta.modelHint ?? null,
      updatedAt: nowIso,
    });
  }
  return items;
}

async function fetchWithTimeout(url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { headers, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function sourceHeaders(url, token = process.env.GITHUB_TOKEN) {
  const headers = { 'User-Agent': 'balana-plaza-sync/1.0' };
  const { origin } = new URL(url);
  if (origin !== 'https://api.github.com' && origin !== 'https://raw.githubusercontent.com') return headers;
  headers.Accept = 'application/vnd.github+json';
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function fetchSource(url) {
  return fetchWithTimeout(url, sourceHeaders(url));
}

async function resolveDefaultBranch(repo) {
  try {
    const res = await fetchSource(`https://api.github.com/repos/${repo}`);
    if (res.ok) {
      const data = await res.json();
      if (data?.default_branch) return String(data.default_branch);
    }
  } catch {
    // Fall back to main
  }
  return 'main';
}

async function fetchSourceItems(sourceMeta, maxItems) {
  if (sourceMeta.directUrl) {
    try {
      const res = await fetchSource(sourceMeta.directUrl);
      if (res.ok) {
        const text = await res.text();
        const items = sourceMeta.directUrl.endsWith('.json')
          ? extractItemsFromJsonPayload(JSON.parse(text), sourceMeta)
          : extractItemsFromMarkdown(text, sourceMeta);
        if (items.length > 0) return items.slice(0, maxItems);
      }
    } catch (error) {
      console.warn(`[${sourceMeta.id}] Direct URL failed: ${error.message}`);
    }
  }

  const branch = await resolveDefaultBranch(sourceMeta.repo);

  if (Array.isArray(sourceMeta.multiFiles) && sourceMeta.multiFiles.length > 0) {
    const buckets = [];
    for (const fileSpec of sourceMeta.multiFiles) {
      const rawUrl = `https://raw.githubusercontent.com/${sourceMeta.repo}/${branch}/${fileSpec.path}`;
      try {
        const res = await fetchSource(rawUrl);
        if (!res.ok) continue;
        const text = await res.text();
        const parsed = extractItemsFromMarkdown(text, sourceMeta, branch, fileSpec.category);
        if (parsed.length > 0) buckets.push(parsed);
      } catch (error) {
        console.warn(`[${sourceMeta.id}] Failed ${fileSpec.path}: ${error.message}`);
      }
    }
    if (buckets.length > 0) {
      // Round-robin across category buckets so every category stays evenly balanced
      const balanced = [];
      let round = 0;
      while (balanced.length < maxItems) {
        let addedInRound = false;
        for (const bucket of buckets) {
          if (round < bucket.length && balanced.length < maxItems) {
            balanced.push(bucket[round]);
            addedInRound = true;
          }
        }
        if (!addedInRound) break;
        round += 1;
      }
      const totalAvailable = buckets.reduce((sum, b) => sum + b.length, 0);
      console.log(
        `[${sourceMeta.id}] Loaded ${balanced.length}/${totalAvailable} balanced items across ${buckets.length} category files (${branch})`,
      );
      return balanced;
    }
  }

  for (const candidatePath of sourceMeta.candidatePaths) {
    const rawUrl = `https://raw.githubusercontent.com/${sourceMeta.repo}/${branch}/${candidatePath}`;
    try {
      const res = await fetchSource(rawUrl);
      if (!res.ok) continue;
      const text = await res.text();
      const items = candidatePath.endsWith('.json')
        ? extractItemsFromJsonPayload(JSON.parse(text), sourceMeta, branch)
        : extractItemsFromMarkdown(text, sourceMeta, branch);
      if (items.length > 0) {
        console.log(`[${sourceMeta.id}] Loaded ${items.length} items from ${candidatePath} (${branch})`);
        return items.slice(0, maxItems);
      }
    } catch (error) {
      console.warn(`[${sourceMeta.id}] Failed ${candidatePath}: ${error.message}`);
    }
  }

  console.warn(`[${sourceMeta.id}] No usable prompt file found in ${sourceMeta.repo}`);
  return [];
}

async function loadOptionalSharp() {
  try {
    const require = createRequire(import.meta.url);
    return require('sharp');
  } catch {
    try {
      const mod = await import('sharp');
      return mod.default ?? mod;
    } catch {
      return null;
    }
  }
}

async function processThumbnails(items, thumbsDir, skipThumbs) {
  if (skipThumbs) return;
  const sharp = await loadOptionalSharp();
  if (!sharp) {
    console.log('[thumbs] `sharp` is not installed; keeping original remote preview URLs.');
    return;
  }
  await fs.mkdir(thumbsDir, { recursive: true });
  let converted = 0;

  for (let i = 0; i < items.length; i += THUMB_CONCURRENCY) {
    const batch = items.slice(i, i + THUMB_CONCURRENCY);
    await Promise.all(
      batch.map(async (item) => {
        if (!item.previewUrl || !/^https?:\/\//i.test(item.previewUrl)) return;
        try {
          const res = await fetchWithTimeout(item.previewUrl, {
            'User-Agent': 'balana-plaza-sync/1.0',
          });
          if (!res.ok) return;
          const arrayBuffer = await res.arrayBuffer();
          const inputBuffer = Buffer.from(arrayBuffer);
          if (inputBuffer.length === 0 || inputBuffer.length > 15 * 1024 * 1024) return;

          const filename = `${item.id.replace(/[^a-zA-Z0-9_-]/g, '-')}.webp`;
          const outputPath = path.join(thumbsDir, filename);
          const info = await sharp(inputBuffer)
            .rotate()
            .resize({ width: THUMB_MAX_WIDTH, withoutEnlargement: true })
            .webp({ quality: 76 })
            .toFile(outputPath);

          if (info.width > 0 && info.height > 0) {
            item.aspectRatio = Math.max(
              0.45,
              Math.min(2.2, Number((info.width / info.height).toFixed(3))),
            );
          }
          item.previewUrl = `thumbs/${filename}`;
          converted += 1;
        } catch {
          // Keep original previewUrl as fallback
        }
      }),
    );
  }
  console.log(`[thumbs] Compressed ${converted}/${items.length} thumbnails to WebP.`);
}

function renderStatusHtml(manifest, sourceCounts) {
  const sourceList = manifest.sources
    .map((s) => `<li><strong>${s.name}</strong> (<code>${s.id}</code>): ${sourceCounts[s.id] ?? 0} 条</li>`)
    .join('\n');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>balana · 提示词广场数据站</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 720px; margin: 40px auto; padding: 0 20px; line-height: 1.6; color: #1f2937; }
    code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; }
    .card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 20px; margin-top: 20px; }
  </style>
</head>
<body>
  <h1>balana · 提示词广场静态数据站</h1>
  <p>在 App 的 <strong>更多 → 提示词广场接口</strong> 中填入本站根地址，保存后点「立即同步」。</p>
  <div class="card">
    <p><strong>数据版本：</strong><code>${manifest.dataVersion}</code></p>
    <p><strong>词条总数：</strong>${manifest.totalCount} 条（共 ${manifest.totalPages} 页）</p>
    <p><strong>清单接口：</strong><a href="./manifest.json"><code>manifest.json</code></a></p>
    <ul>${sourceList}</ul>
  </div>
</body>
</html>
`;
}

// Source fallback timestamps are generated on each run. They do not indicate a content change.
export function computeDataVersion(items, skipThumbs = false) {
  if (items.length === 0) throw new Error('No usable prompts. Keeping the previously published dataset.');
  if (new Set(items.map((item) => item.id)).size !== items.length) throw new Error('Duplicate prompt IDs. Check the upstream sources.');
  const content = JSON.stringify([PAGE_SIZE, CATEGORIES, skipThumbs, items], (key, value) => key === 'updatedAt' ? undefined : value);
  return createHash('sha256').update(content).digest('hex');
}

export async function prepareForPublication(items, thumbsDir, skipThumbs, convert = processThumbnails) {
  // Validate before writing thumbnails and retain changes to upstream URLs even for stable WebP paths.
  const sourceVersion = computeDataVersion(items, skipThumbs);
  await convert(items, thumbsDir, skipThumbs);
  const previews = items.map(({ previewUrl, aspectRatio }) => [previewUrl, aspectRatio]);
  return createHash('sha256').update(JSON.stringify([sourceVersion, previews])).digest('hex');
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  let extraSources = [];
  if (process.env.PROMPT_PLAZA_EXTRA_SOURCES) {
    try {
      extraSources = JSON.parse(process.env.PROMPT_PLAZA_EXTRA_SOURCES);
    } catch {
      console.warn('Invalid PROMPT_PLAZA_EXTRA_SOURCES JSON; ignoring.');
    }
  }

  const sources = [...DEFAULT_SOURCES, ...extraSources];
  const collected = [];

  if (opts.dryRun) {
    collected.push({
      id: 'youmind:dryrun-1',
      source: 'youmind',
      title: '极简咖啡器具电商主图',
      prompt: 'A minimalist commercial studio photo of a matte ceramic pour-over coffee dripper on warm travertine stone.',
      category: 'product',
      tags: ['电商', '产品摄影'],
      previewUrl: null,
      aspectRatio: 0.75,
      modelHint: 'GPT Image 2',
      updatedAt: new Date().toISOString(),
    });
  } else {
    for (const source of sources) {
      const items = await fetchSourceItems(source, opts.maxPerSource);
      collected.push(...items);
    }
  }

  const dedupedMap = new Map();
  for (const item of collected) {
    const hash = normalizePromptHash(item.prompt);
    const existing = dedupedMap.get(hash);
    if (!existing || (!existing.previewUrl && item.previewUrl)) {
      dedupedMap.set(hash, item);
    }
  }

  // Prefer prompts with preview images at the top for rich waterfall UX
  const finalItems = [...dedupedMap.values()].sort(
    (a, b) => Number(Boolean(b.previewUrl)) - Number(Boolean(a.previewUrl)),
  );
  const outDir = path.resolve(opts.outDir);
  const pagesDir = path.join(outDir, 'pages');
  const thumbsDir = path.join(outDir, 'thumbs');
  const dataVersion = await prepareForPublication(finalItems, thumbsDir, opts.skipThumbs || opts.dryRun);

  // Pages builds run in a clean checkout. Never erase arbitrary files in a supplied --out path.
  await fs.mkdir(pagesDir, { recursive: true });

  const pageFiles = [];
  for (let i = 0; i < finalItems.length; i += PAGE_SIZE) {
    const pageIndex = Math.floor(i / PAGE_SIZE) + 1;
    const relPath = `pages/p-${pageIndex}.json`;
    pageFiles.push(relPath);
    const slice = finalItems.slice(i, i + PAGE_SIZE);
    await fs.writeFile(path.join(outDir, relPath), `${JSON.stringify(slice)}\n`, 'utf8');
  }

  const sourceCounts = {};
  for (const item of finalItems) {
    sourceCounts[item.source] = (sourceCounts[item.source] ?? 0) + 1;
  }

  const manifest = {
    schemaVersion: 1,
    dataVersion,
    totalCount: finalItems.length,
    pageSize: PAGE_SIZE,
    totalPages: pageFiles.length,
    sources: sources
      .filter((s) => (sourceCounts[s.id] ?? 0) > 0 || opts.dryRun)
      .map((s) => ({ id: s.id, name: s.name })),
    categories: CATEGORIES,
    pages: pageFiles,
  };

  await Promise.all([
    fs.writeFile(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
    fs.writeFile(path.join(outDir, 'index.html'), renderStatusHtml(manifest, sourceCounts), 'utf8'),
    fs.writeFile(path.join(outDir, '.nojekyll'), '', 'utf8'),
  ]);

  console.log(
    `Built Prompt Plaza dataset: ${finalItems.length} prompts across ${pageFiles.length} pages -> ${outDir}`,
  );
  console.log('Per-source counts:', sourceCounts);
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
