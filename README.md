# balana 提示词广场

本仓库是提示词聚合脚本和 GitHub Pages 发布流程的唯一维护位置。Android 应用只负责读取静态文件、展示词条和管理本地缓存。

## 在手机上同步

应用已配置[默认地址](https://feilx999.github.io/feilx-prompt-plaza)。打开 **提示词 → 提示词广场**，点 **立即同步**。如需更换镜像，在 **更多 → 提示词广场接口** 填写包含 `manifest.json` 的目录地址。

广场页的普通同步会比较内容版本。接口设置页的「立即同步」会强制重拉分页。词条保存在本地，预览图按需加载。清除广场缓存会保留个人快捷提示词和收藏。

## 维护数据

[采集脚本](scripts/syncPromptPlaza.mjs) 读取以下来源，整理分类并去重。

| 来源 | 上游仓库 | 读取位置 |
| --- | --- | --- |
| YouMind | [awesome-gpt-image-2](https://github.com/YouMind-OpenLab/awesome-gpt-image-2) | `README_zh.md` |
| EvoLink | [awesome-gpt-image-2-API-Prompts](https://github.com/EvoLink-AI/awesome-gpt-image-2-API-Prompts) | `cases/*_zh-CN.md` |
| ImgEdify | [awesome-nano-banana-pro-prompts](https://github.com/ImgEdify/awesome-nano-banana-pro-prompts) | `data/prompts.json` |

[GitHub Actions 工作流](.github/workflows/sync-prompt-plaza.yml) 配置为每天北京时间 11 点、推送到 main 时或手动触发。它生成清单 `manifest.json`、分页 `pages/p-*.json`、数据站首页和可用的 WebP 缩略图，作为静态站点上传至 GitHub Pages。未能转换的图片保留原地址。

脚本按词条内容、排序、分类、缩略图模式和最终预览图地址及宽高比计算版本，忽略每次采集产生的时间戳。缩略图转换失败并回退到原图时，手机可以检测到这次变化。

采集脚本只向 `https://api.github.com` 和 `https://raw.githubusercontent.com` 发送工作流的 GitHub 令牌。其他自定义数据源需要支持匿名读取。

所有来源都失败或词条 ID 冲突时，任务将报错并停止发布。发布使用干净的输出目录，本地指定的输出目录只覆盖同名产物，可能留有旧文件。

使用 Node.js 24 运行离线样例，无需访问上游或发布站点。

```powershell
node --test scripts/syncPromptPlaza.test.mjs
node scripts/syncPromptPlaza.mjs --dry-run --out dist-prompt-plaza
Get-Content -LiteralPath dist-prompt-plaza/manifest.json -Encoding utf8
```

样例只验证文件格式。真实采集和线上发布时间以该仓库的 Actions 记录为准。
